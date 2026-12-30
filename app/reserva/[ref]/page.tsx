import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { verifyBookingToken } from '@/lib/reports/link';
import { bookingView, feeForBooking, textForBooking } from '@/lib/bookings/actions';
import { freeUntilLabel } from '@/lib/bookings/policy';
import { signingEnabled } from '@/lib/bookings/signing';
import { stripeEnabled } from '@/lib/stripe';
import { MyBooking, type MyBookingData } from '@/components/booking/MyBooking';

/**
 * /reserva/<ref>?t=… — the customer's own booking, from the link in their
 * confirmation email: what they signed, the card for the fee, and changing
 * the date or cancelling, each with what it costs said before it is done.
 *
 * The link is the only way in; anything else is a 404, like the report and
 * feedback links (lib/reports/link.ts). Not indexed, no referrer.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: { absolute: 'Your booking · Tu reserva' },
  description: 'Change the date, cancel, or see what you signed.',
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
  alternates: { canonical: null },
};

export default async function ReservaPage({
  params,
  searchParams,
}: {
  params: Promise<{ ref: string }>;
  searchParams: Promise<{ t?: string | string[]; card?: string | string[]; lang?: string | string[] }>;
}) {
  const { ref } = await params;
  const query = await searchParams;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const token = first(query.t);
  if (!token || !verifyBookingToken(ref, token)) notFound();

  const view = await bookingView(ref);
  if (!view) notFound();
  const { booking, signature } = view;

  const asked = first(query.lang);
  const accept = (await headers()).get('accept-language') ?? '';
  const lang =
    asked === 'es' || asked === 'en' ? asked : (signature?.lang ?? (accept.toLowerCase().startsWith('es') ? 'es' : 'en'));

  // Unsigned (a booking from before the policy): the texts to sign, with the
  // amount the booking's price gives today. Nothing to sign while it is off.
  const toSign = !signature && signingEnabled();
  const unsignedFee = toSign ? feeForBooking(booking) : null;
  const card = first(query.card);

  const data: MyBookingData = {
    ref,
    token,
    serviceName: booking.serviceName,
    date: booking.date,
    time: booking.time,
    city: booking.city,
    address: booking.address,
    quoteLow: booking.quoteLow,
    quoteHigh: booking.quoteHigh,
    status: booking.status,
    signed: signature
      ? { name: signature.signedName, at: signature.createdAt, text: signature.text, lang: signature.lang, feeCents: signature.feeCents }
      : null,
    toSign: toSign
      ? {
          feeCents: unsignedFee,
          es: textForBooking(booking, 'es', unsignedFee),
          en: textForBooking(booking, 'en', unsignedFee),
        }
      : null,
    cancel: view.cancel,
    move: view.move,
    card: view.card ? { label: view.card.label ?? null } : null,
    cardAvailable: stripeEnabled(),
    cardReturn: card === 'saved' || card === 'failed' ? card : null,
    fee: view.fee
      ? {
          state: view.fee.state,
          cents: view.fee.change.feeCents ?? null,
          invoiceUrl: view.fee.state === 'invoiced' ? (view.fee.change.detail ?? null) : null,
        }
      : null,
    freeUntil: { es: freeUntilLabel(booking, 'es'), en: freeUntilLabel(booking, 'en') },
  };

  return (
    <main className="mx-auto max-w-lg px-4 py-10">
      <MyBooking data={data} initialLang={lang} />
    </main>
  );
}
