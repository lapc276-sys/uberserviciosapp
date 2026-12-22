import { NextResponse } from 'next/server';
import { clientIp, rateLimit } from '../rate-limit';
import { verifyBookingToken } from '../reports/link';

/**
 * What every customer route under /api/reserva/<ref> checks first: the signed
 * link for that booking, and a sane pace. A wrong or missing link is a 404,
 * like the report and the feedback links: "this booking exists" is already
 * something a stranger should not learn.
 */

/** Per address, per minute: a person changing a booking clicks a few times, not a hundred. */
export const RESERVA_RATE = { limit: 20, windowMs: 60_000 };

export function notFound(): NextResponse {
  return NextResponse.json({ error: 'not_found' }, { status: 404 });
}

export function gate(req: Request, ref: string, token: unknown): NextResponse | null {
  const limited = rateLimit(`reserva:${clientIp(req)}`, RESERVA_RATE.limit, RESERVA_RATE.windowMs);
  if (!limited.allowed) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': String(limited.retryAfter) } });
  }
  if (typeof token !== 'string' || !verifyBookingToken(ref, token)) return notFound();
  return null;
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  const body = await req.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

export function langFrom(value: unknown): 'es' | 'en' {
  return value === 'es' ? 'es' : 'en';
}
