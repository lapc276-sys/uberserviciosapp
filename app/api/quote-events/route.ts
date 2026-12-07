import { NextResponse } from 'next/server';
import { z } from 'zod';
import { addQuoteEvent, CUSTOMER_KINDS, recentIntent } from '@/lib/outcomes/events';
import { visionAnalysisExists } from '@/lib/data';
import { verifyFeedbackToken } from '@/lib/reports/link';
import { clientIp, rateLimit } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * What the customer says about a quote — the public half of the quote →
 * outcome dashboard (lib/outcomes/quote.ts).
 *
 *   booking_intent             tapped the button to book under the price
 *                              ("Agendar por WhatsApp", "Book this clean").
 *                              No token: the page that showed the price only
 *                              has the quote's id. Worth little alone, so it
 *                              is rate-limited, counted once, and shown as
 *                              "quiso agendar", never as "aceptó".
 *   satisfied / unsatisfied    the answer to "¿te gustó?", only with
 *                              the link the owner sent (feedback-link token).
 *
 * Nothing here can mark a quote accepted: that is the owner's to say
 * (app/api/admin/quotes/[id]/outcome).
 */

const schema = z.object({
  analysisId: z.string().min(1).max(64),
  kind: z.enum(CUSTOMER_KINDS as [string, ...string[]]),
  t: z.string().max(100).optional(),
  note: z.string().max(2000).optional(),
});

/** A customer taps once; a second tap within this is the same wish. */
const INTENT_DEDUPE_MS = 30 * 60 * 1000;
const PER_IP_PER_HOUR = 30;

export async function POST(req: Request) {
  const limit = rateLimit(`quote-events:${clientIp(req)}`, PER_IP_PER_HOUR, 60 * 60 * 1000);
  if (!limit.allowed) return NextResponse.json({ error: 'busy' }, { status: 429 });

  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid_request' }, { status: 422 });
  const { analysisId, kind, t, note } = parsed.data;

  if (kind === 'booking_intent') {
    // Quietly nothing for an unknown quote: this answers a beacon, and a
    // beacon reads no reply.
    if ((await visionAnalysisExists(analysisId)) && !(await recentIntent(analysisId, INTENT_DEDUPE_MS))) {
      await addQuoteEvent({ analysisId, kind: 'booking_intent', by: 'customer' });
    }
    return new NextResponse(null, { status: 204 });
  }

  // An answer without the link that asked for it does not exist — the same
  // 404 a wrong report link gets.
  if (!verifyFeedbackToken(analysisId, t)) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  await addQuoteEvent({ analysisId, kind: kind === 'satisfied' ? 'satisfied' : 'unsatisfied', by: 'customer', note });
  return NextResponse.json({ ok: true });
}
