import { NextResponse } from 'next/server';
import { moveBooking } from '@/lib/bookings/actions';
import { gate, notFound, readJson } from '@/lib/bookings/request';

export const runtime = 'nodejs';

/** The customer changes the date of their booking. The policy decides whether it can (lib/bookings/policy.ts). */
export async function POST(req: Request, { params }: { params: Promise<{ ref: string }> }) {
  const { ref } = await params;
  const body = await readJson(req);
  const denied = gate(req, ref, body.t);
  if (denied) return denied;

  const result = await moveBooking(ref, 'customer', { date: body.date, time: body.time });
  if (!result.ok) {
    if (result.error === 'not-found') return notFound();
    return NextResponse.json({ error: result.error }, { status: result.error === 'slot' || result.error === 'same' ? 422 : 409 });
  }
  return NextResponse.json(result);
}
