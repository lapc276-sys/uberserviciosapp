import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE, can, verifySessionToken } from '@/lib/auth';
import { markNoShow } from '@/lib/bookings/actions';

export const runtime = 'nodejs';
// The fee may take several tries before its answer is certain (lib/stripe.ts).
export const maxDuration = 60;

/**
 * "No pudimos entrar": the cleaner arrived on time and could not get in. Closes
 * the booking and takes the fee the customer signed for — only a signed
 * booking, and only from an hour before its start (lib/bookings/actions.ts).
 */
export async function POST(_req: Request, { params }: { params: Promise<{ ref: string }> }) {
  const jar = await cookies();
  const session = await verifySessionToken(jar.get(SESSION_COOKIE)?.value);
  if (!session || !can(session.role, 'bookings:manage')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const { ref } = await params;
  const result = await markNoShow(ref);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.error === 'not-found' ? 404 : 409 });
  }
  return NextResponse.json(result);
}
