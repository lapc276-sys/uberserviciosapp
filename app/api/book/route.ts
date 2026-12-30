import { NextResponse } from 'next/server';
import { z } from 'zod';
import { calculateQuote } from '@/lib/quote';
import { getService } from '@/lib/config/services';
import { cleanSignedName, lateFeeCents } from '@/lib/bookings/policy';
import { signingEnabled } from '@/lib/bookings/signing';
import { requestOrigin } from '@/lib/http-origin';
import { clientIp } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const schema = z.object({
  serviceSlug: z.string().min(1),
  bedrooms: z.coerce.number().min(0).max(10),
  bathrooms: z.coerce.number().min(0).max(10),
  sqft: z.coerce.number().min(0).max(20000).optional(),
  frequency: z.enum(['one_time', 'weekly', 'biweekly', 'monthly']).default('one_time'),
  date: z.string().min(1),
  time: z.string().min(1),
  name: z.string().min(2).max(120),
  email: z.string().email(),
  phone: z.string().min(7).max(30),
  address: z.string().min(4).max(240),
  city: z.string().min(2).max(120),
  notes: z.string().max(1000).optional(),
  promoCode: z.string().max(40).optional(),
  /**
   * The cancellation policy, signed in the form (owner's decision, 22 dec
   * 2026; lib/bookings/policy.ts): the typed name, the tick, the language the
   * text was shown in, and the fee in cents the text said. Required while the
   * signature is on (lib/bookings/signing.ts), ignored while it is off.
   */
  signature: z
    .object({
      name: z.string().max(200),
      accepted: z.literal(true),
      lang: z.enum(['es', 'en']),
      fee: z.number().int().nonnegative().nullable(),
    })
    .optional(),
});

/**
 * Booking intake. Validates, prices, and returns a confirmation.
 * In production this persists to the DB and fires the automation pipeline
 * (email + SMS + calendar + pro dispatch + invoice). Those side
 * effects are stubbed behind env-gated integrations — see lib/automations.
 */
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid input', issues: parsed.error.flatten() }, { status: 422 });
  }

  const data = parsed.data;
  const service = getService(data.serviceSlug);
  if (!service) {
    return NextResponse.json({ error: 'Unknown service' }, { status: 404 });
  }

  const quote = calculateQuote(data);
  const bookingId = `HMG-${Date.now().toString(36).toUpperCase()}`;

  // Promo codes are re-validated server-side — the discount a form claims is
  // never trusted.
  let discount = 0;
  let appliedPromo: string | undefined;
  if (data.promoCode && quote) {
    const { evaluatePromo } = await import('@/lib/marketing/promos');
    const { getCityByName } = await import('@/lib/config/cities');
    const evaluation = evaluatePromo(data.promoCode, {
      subtotal: Math.round((quote.low + quote.high) / 2),
      serviceSlug: data.serviceSlug,
      citySlug: getCityByName(data.city)?.slug,
    });
    if (evaluation.ok) {
      discount = evaluation.discount;
      appliedPromo = evaluation.promo!.code;
    }
  }

  // The signature is checked before anything is saved: a booking is not made
  // on terms the customer did not see. A fee that differs from the one the
  // form showed (a promo that applied here and not on the screen) is sent back
  // to be signed again with the right amount.
  let signature: { name: string; lang: 'es' | 'en'; fee: number | null } | null = null;
  if (signingEnabled()) {
    if (!data.signature) {
      // A page from before it was switched on.
      return NextResponse.json(
        { error: 'signature_required', message: 'Our cancellation policy has to be signed to book. Reload the page to see it.' },
        { status: 422 },
      );
    }
    const name = cleanSignedName(data.signature.name);
    if (!name) {
      return NextResponse.json({ error: 'signature_name', message: 'Type your full name to sign.' }, { status: 422 });
    }
    const fee = lateFeeCents(quote?.low ?? null, discount);
    if (data.signature.fee !== fee) {
      return NextResponse.json(
        { error: 'fee_changed', fee, message: 'The cancellation fee changed. Review it and sign again.' },
        { status: 409 },
      );
    }
    signature = { name, lang: data.signature.lang, fee };
  }

  // First-touch attribution rides along on a cookie set by middleware.
  const { decodeAttribution, ATTRIBUTION_COOKIE } = await import('@/lib/marketing/attribution');
  const cookieHeader = req.headers.get('cookie') ?? '';
  const attrValue = cookieHeader
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${ATTRIBUTION_COOKIE}=`))
    ?.split('=')[1];
  const attribution = decodeAttribution(attrValue);

  // Persist the booking (Prisma when DATABASE_URL is set, else in-memory).
  const { createBooking, createLead } = await import('@/lib/data');
  let booking: Awaited<ReturnType<typeof createBooking>>;
  try {
    booking = await createBooking({
      ref: bookingId,
      serviceSlug: data.serviceSlug,
      serviceName: service.name,
      bedrooms: data.bedrooms,
      bathrooms: data.bathrooms,
      sqft: data.sqft,
      frequency: data.frequency,
      date: data.date,
      time: data.time,
      quoteLow: quote?.low ?? null,
      quoteHigh: quote?.high ?? null,
      estimatedMinutes: quote?.estimatedMinutes ?? null,
      notes: data.notes,
      name: data.name,
      email: data.email,
      phone: data.phone,
      address: data.address,
      city: data.city,
      promoCode: appliedPromo,
      discount: discount || undefined,
      utmSource: attribution?.source,
      utmMedium: attribution?.medium,
      utmCampaign: attribution?.campaign,
    });
    await createLead({
      name: data.name,
      email: data.email,
      phone: data.phone,
      source: attribution?.source ? `booking:${attribution.source}` : 'booking',
    });
  } catch (err) {
    console.error('[book] persistence error', err);
    return NextResponse.json({ error: 'Could not save booking. Please try again.' }, { status: 500 });
  }

  // The signature, word for word as the form showed it, and its copy by email.
  // The booking is already saved: if this fails it stands, unsigned, and an
  // unsigned booking never costs a fee. An error here would tell the customer
  // to try again, and leave two bookings.
  const { signPolicy, startCardSetup } = await import('@/lib/bookings/actions');
  if (signature) {
    try {
      const signed = await signPolicy(booking, {
        name: signature.name,
        accepted: true,
        lang: signature.lang,
        feeShown: signature.fee,
        ip: clientIp(req),
        userAgent: req.headers.get('user-agent'),
      });
      if (!signed.ok) console.error('[book] signature not recorded', bookingId, signed.error);
    } catch (err) {
      console.error('[book] signature not recorded', bookingId, err);
    }
  }

  // Automation pipeline (no-op unless integration keys are configured).
  const { runBookingAutomations } = await import('@/lib/automations');
  await runBookingAutomations({ bookingId, ...data, quote });

  // The card for the fee, on Stripe's own page. Best effort: without Stripe,
  // or if Stripe fails, the booking stands and the fee would be invoiced.
  const cardUrl = signature
    ? await startCardSetup(booking, signature.lang, requestOrigin(req)).catch((err) => {
        console.error('[book] card setup failed', bookingId, err);
        return null;
      })
    : null;
  const { bookingPath, bookingToken } = await import('@/lib/reports/link');
  const token = bookingToken(bookingId);

  return NextResponse.json({
    ok: true,
    bookingId,
    service: service.name,
    quote,
    promo: appliedPromo ? { code: appliedPromo, discount } : undefined,
    message: `Booking confirmed. A confirmation was sent to ${data.email}.`,
    manageUrl: token ? bookingPath(bookingId, token) : null,
    cardUrl,
  });
}
