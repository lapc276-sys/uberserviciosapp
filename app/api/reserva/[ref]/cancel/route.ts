import { NextResponse } from 'next/server';
import { cancelBooking } from '@/lib/bookings/actions';
import { gate, notFound, readJson } from '@/lib/bookings/request';

export const runtime = 'nodejs';
// The fee may take several tries before its answer is certain (lib/stripe.ts).
export const maxDuration = 60;

/**
 * The customer cancels their booking. Inside the 24 hours it costs the signed
 * fee, and only if the page showed that amount (`fee`): otherwise nothing is
 * cancelled and the page shows what it costs.
 */
export async function POST(req: Request, { params }: { params: Promise<{ ref: string }> }) {
  const { ref } = await params;
  const body = await readJson(req);
  const denied = gate(req, ref, body.t);
  if (denied) return denied;

  const result = await cancelBooking(ref, { feeShown: body.fee });
  if (!result.ok) {
    if (result.error === 'not-found') return notFound();
    return NextResponse.json({ error: result.error, fee: result.feeCents ?? null }, { status: 409 });
  }
  return NextResponse.json(result);
}
