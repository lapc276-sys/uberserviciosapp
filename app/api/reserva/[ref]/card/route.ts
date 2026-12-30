import { NextResponse } from 'next/server';
import { getBookingByRef } from '@/lib/data';
import { finishCardSetup, startCardSetup } from '@/lib/bookings/actions';
import { requestOrigin } from '@/lib/http-origin';
import { bookingPath } from '@/lib/reports/link';
import { gate, langFrom, notFound, readJson } from '@/lib/bookings/request';

export const runtime = 'nodejs';

/**
 * POST: Stripe's page to save the card for the cancellation policy (nothing
 * is charged there). GET: where Stripe sends the customer back; the card is
 * read from Stripe and kept, and the customer lands on their booking.
 */
export async function POST(req: Request, { params }: { params: Promise<{ ref: string }> }) {
  const { ref } = await params;
  const body = await readJson(req);
  const denied = gate(req, ref, body.t);
  if (denied) return denied;

  const booking = await getBookingByRef(ref);
  if (!booking) return notFound();
  if (booking.status !== 'PENDING' && booking.status !== 'SCHEDULED') {
    return NextResponse.json({ error: 'closed' }, { status: 409 });
  }
  const url = await startCardSetup(booking, langFrom(body.lang), requestOrigin(req)).catch((err) => {
    console.error('[reserva] card setup failed', ref, err);
    return null;
  });
  // No Stripe here, or Stripe said no: the page says the card cannot be saved
  // now. The booking stands either way.
  if (!url) return NextResponse.json({ error: 'unavailable' }, { status: 503 });
  return NextResponse.json({ url });
}

export async function GET(req: Request, { params }: { params: Promise<{ ref: string }> }) {
  const { ref } = await params;
  const url = new URL(req.url);
  const token = url.searchParams.get('t');
  const denied = gate(req, ref, token);
  if (denied) return denied;

  const sessionId = url.searchParams.get('session_id') ?? '';
  const saved = await finishCardSetup(ref, sessionId).catch((err) => {
    console.error('[reserva] card finish failed', ref, err);
    return false;
  });
  const back = new URL(bookingPath(ref, token!), requestOrigin(req));
  back.searchParams.set('card', saved ? 'saved' : 'failed');
  return NextResponse.redirect(back, 303);
}
