import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getAnalyzer } from '@/lib/vision/analyzer';
import { buildAnalysis } from '@/lib/vision/estimate';
import { priceFromAnalysis } from '@/lib/vision/pricing';
import { services } from '@/lib/config/services';
import { saveVisionAnalysis, createLead } from '@/lib/data';
import { framesAreSafe, validateCaptions, FRAME_ERROR, MAX_FRAMES } from '@/lib/vision/input';
import { archiveFrames } from '@/lib/vision/archive';
import { PRODUCT_PREFERENCES } from '@/lib/vision/types';
import { coerceBrief } from '@/lib/reports/brief';

export const runtime = 'nodejs';
export const maxDuration = 60;

const schema = z.object({
  frames: z
    .array(z.string().min(32))
    .min(1, 'Add at least one frame')
    .max(MAX_FRAMES, `Up to ${MAX_FRAMES} frames`),
  captions: z.array(z.string().max(200)).max(MAX_FRAMES).optional(),
  /**
   * What the customer asked us to pay attention to, in their own words.
   *
   * Passed to the model as context, never as instruction: it says where to
   * look carefully, not what to conclude. "La cocina está impecable" must not
   * talk the analyzer out of the grease in front of it.
   */
  focus: z.string().max(400).optional(),
  /**
   * What the customer answered in each room, keyed "<roomType>:<object>".
   *
   * Bounded because it comes from a browser: a map with ten thousand keys is
   * not a walkthrough, and every key is checked against the object catalogue
   * downstream anyway — an unknown one prices at zero rather than throwing.
   */
  depthChoices: z.record(z.string().max(60), z.enum(['surface', 'deep'])).optional(),
  /** What the customer asked the crew to clean with. Shapes the crew plan, never the price. */
  products: z.enum(PRODUCT_PREFERENCES).optional(),
  /**
   * "pilot": the team filming at /pilot, not a customer being quoted. Kept
   * with the row so the quote → outcome dashboard leaves it out. Never read
   * by the analysis or the price.
   */
  purpose: z.literal('pilot').optional(),
  /**
   * Small copies of the frames, for the training archive. Sent separately from
   * `frames` so that what is analysed and what is retained are two decisions,
   * not one — the analyser wants the biggest image that fits, the archive
   * wants the smallest one still worth learning from.
   */
  archiveFrames: z.array(z.string().max(40_000)).max(MAX_FRAMES).optional(),
  /** The customer agreed their footage may be used to improve the model. */
  consentTraining: z.boolean().optional(),
  serviceSlug: z.string().refine((s) => services.some((x) => x.slug === s), 'Unknown service'),
  city: z.string().max(120).optional(),
  /**
   * What the customer told the walkthrough — name, what they typed, the
   * closing chat, repairs — for the job report. Checked field by field in
   * coerceBrief, where a bad field is dropped rather than failing the quote.
   * It is stored and nothing else: never shown to the analyzer, never read by
   * the price.
   */
  brief: z.unknown().optional(),
  contact: z
    .object({
      name: z.string().max(120).optional(),
      email: z.string().email().optional(),
      phone: z.string().max(30).optional(),
    })
    .optional(),
});

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid input' },
      { status: 422 },
    );
  }

  const { frames, captions, serviceSlug, city, contact } = parsed.data;
  if (!framesAreSafe(frames)) {
    return NextResponse.json({ error: FRAME_ERROR }, { status: 422 });
  }

  const captionError = validateCaptions(frames, captions);
  if (captionError) {
    return NextResponse.json({ error: captionError }, { status: 422 });
  }

  /**
   * One line per analysis, in the deployment log.
   *
   * When a request dies between the browser and here — a proxy body limit, a
   * request timeout, a container running out of memory — the browser is handed
   * an empty response that names none of those. The only way to tell them
   * apart afterwards is whether this route was reached at all, and how long it
   * had been running when it stopped. Both lines below answer that.
   */
  const started = Date.now();
  const payloadMb = frames.reduce((sum, f) => sum + f.length, 0) / 1_000_000;
  const analyzer = getAnalyzer();
  console.log(
    `[vision] start frames=${frames.length} captioned=${captions?.length ?? 0} payload=${payloadMb.toFixed(2)}MB engine=${analyzer.name}`,
  );

  const { rooms, warnings, notAHome = 0, provenance } = await analyzer.analyze({
    frames,
    captions,
    focus: parsed.data.focus,
    serviceSlug,
  });
  console.log(
    `[vision] done in ${Date.now() - started}ms rooms=${rooms.length} model=${provenance?.version ?? provenance?.model ?? '-'} engine=${provenance?.engineVersion ?? '-'}`,
  );

  const analysis = buildAnalysis(rooms, {
    serviceSlug,
    source: analyzer.name,
    warnings,
    depthChoices: parsed.data.depthChoices,
    products: parsed.data.products,
    provenance,
  });
  if (analysis.rooms.length === 0) {
    return NextResponse.json(
      {
        // "no_home": the frames showed something that is not a home — the
        // inside of a car, an office with no kitchen. Said plainly instead of
        // priced: a quote for a kitchen nobody filmed is the demo that ends a
        // pitch. The page words it in the customer's language.
        reason: notAHome > 0 ? 'no_home' : 'no_rooms',
        error:
          notAHome > 0
            ? 'That footage doesn’t show the inside of a home, so there is nothing to price.'
            : 'We couldn’t identify any rooms in that footage. Try a slower walkthrough with better lighting, or book with our quick questionnaire.',
        warnings: analysis.warnings,
      },
      { status: 422 },
    );
  }

  const quote = priceFromAnalysis(analysis, { serviceSlug, city });

  /**
   * Recording the quote must never cost the quote.
   *
   * This used to be awaited unguarded, so a database that was briefly
   * unreachable turned a price that had already been computed into a 500 —
   * and the person receiving it had just spent three minutes walking around
   * their own apartment. Losing the row costs a training sample and an admin
   * record; losing the customer costs the job.
   *
   * The same reasoning the archive below already runs on, applied one line
   * earlier where it matters more.
   */
  let id: string | null = null;
  try {
    id = await saveVisionAnalysis({
      serviceSlug,
      city,
      frameCount: frames.length,
      analysis,
      quote,
      contactEmail: contact?.email,
      brief: coerceBrief(parsed.data.brief),
      purpose: parsed.data.purpose,
    });
  } catch (err) {
    console.error('[vision] could not store the analysis; returning the quote anyway', err);
  }

  // Stored after the estimate is computed, and awaited only for its result —
  // archiveFrames never throws, so a failure here costs a training sample and
  // nothing else. The customer asked for a price, not to donate data.
  const archived = id
    ? await archiveFrames({
        analysisId: id,
        analysed: frames,
        thumbnails: parsed.data.archiveFrames ?? [],
        captions,
        consentTraining: parsed.data.consentTraining === true,
      })
    : { stored: 0, mode: 'off' as const };
  if (archived.stored > 0) console.log(`[archive] kept ${archived.stored} ${archived.mode} frames for ${id}`);

  // A video walkthrough is high purchase intent — capture it even if they
  // abandon before booking.
  if (contact?.email || contact?.phone) {
    try {
      await createLead({
        name: contact.name,
        email: contact.email,
        phone: contact.phone,
        source: 'vision_quote',
        message: `Video quote · ${analysis.rooms.length} rooms · ${analysis.totalMinutes} min · $${quote.low}-$${quote.high}`,
      });
    } catch (err) {
      console.error('[vision] could not store the lead; returning the quote anyway', err);
    }
  }

  // The stored row keeps the model's raw output and what produced it; the
  // browser does not need either, and the model behind the engine is not
  // something to hand every visitor in a network tab. The pilot reads them
  // back by id, on the server.
  const { provenance: _provenance, observations: _observations, ...forBrowser } = analysis;
  return NextResponse.json({ id, analysis: forBrowser, quote });
}
