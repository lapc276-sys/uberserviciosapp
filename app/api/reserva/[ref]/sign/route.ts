import { NextResponse } from 'next/server';
import { getBookingByRef } from '@/lib/data';
import { signPolicy } from '@/lib/bookings/actions';
import { signingEnabled } from '@/lib/bookings/signing';
import { clientIp } from '@/lib/rate-limit';
import { gate, langFrom, notFound, readJson } from '@/lib/bookings/request';

export const runtime = 'nodejs';

/**
 * The customer signs the cancellation policy from their booking page — a
 * booking made before the policy existed, or one whose form did not ask.
 * Bookings from /book are signed in the form itself (app/api/book).
 */
export async function POST(req: Request, { params }: { params: Promise<{ ref: string }> }) {
  const { ref } = await params;
  const body = await readJson(req);
  const denied = gate(req, ref, body.t);
  if (denied) return denied;
  // Only a page from before it was switched off can still ask.
  if (!signingEnabled()) return NextResponse.json({ error: 'signing-off' }, { status: 409 });

  const booking = await getBookingByRef(ref);
  if (!booking) return notFound();

  const result = await signPolicy(booking, {
    name: body.name,
    accepted: body.accepted,
    lang: langFrom(body.lang),
    feeShown: body.fee,
    ip: clientIp(req),
    userAgent: req.headers.get('user-agent'),
  });
  if (!result.ok) {
    const status = result.error === 'fee-changed' ? 409 : result.error === 'closed' ? 409 : 422;
    return NextResponse.json({ error: result.error, fee: result.feeCents ?? null }, { status });
  }
  return NextResponse.json({ ok: true, signedAt: result.signature.createdAt });
}
