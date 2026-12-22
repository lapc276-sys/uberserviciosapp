import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Links that open one page for one analysis, for somebody without a login:
 *
 *   report-link    the job report, sent to whoever does the job.
 *   feedback-link  "¿Te gustó cómo quedó?", sent to the customer afterwards.
 *   booking-link   the customer's own booking: sign the cancellation policy,
 *                  save the card, change the date or cancel. By booking ref,
 *                  not analysis id.
 *
 * A token per page, not a password: it opens exactly the page it was made
 * for, for that analysis, until it expires, and nothing else. Each purpose
 * signs with its own key, so the customer's link cannot open the report (with
 * the crew plan and who lives there) and the crew's link cannot answer for
 * the customer. Analysis ids made without a database are a timestamp, so a
 * guessable URL is not an option.
 *
 * The keys are derived from AUTH_SECRET: no table, no migration, and rotating
 * AUTH_SECRET revokes every link at once (which is also what rotating it is
 * for). In production without AUTH_SECRET there are no links at all, rather
 * than links signed with a key that is in the repo.
 */

export type LinkPurpose = 'report-link' | 'feedback-link' | 'booking-link';

/** How long a team link opens its report. A job is booked days ahead, not months. */
export const REPORT_LINK_DAYS = 30;
/** How long the customer can answer. Some answer the next week. */
export const FEEDBACK_LINK_DAYS = 60;
/**
 * How long the customer's booking link opens: past the furthest date the
 * booking form allows (lib/bookings/policy.ts MAX_MOVE_DAYS), so the link in
 * the confirmation email still works on the day of a booking made far ahead.
 */
export const BOOKING_LINK_DAYS = 400;

const DEV_SECRET = 'dev-insecure-secret-change-me-please-32b';

function key(purpose: LinkPurpose): Buffer | null {
  const secret = process.env.AUTH_SECRET || (process.env.NODE_ENV === 'production' ? '' : DEV_SECRET);
  if (!secret) return null;
  // A key of its own per purpose (and apart from the session's), so no token
  // is ever the same signature over the same bytes as another kind.
  return createHmac('sha256', secret).update(`klaudy/${purpose}/v1`).digest();
}

function sign(id: string, expires: number, k: Buffer): Buffer {
  return createHmac('sha256', k).update(`${id}\n${expires}`).digest();
}

export function linksEnabled(): boolean {
  return key('report-link') !== null;
}

/** A token for one page of one analysis, or null when links cannot be signed here. `now` is for the tests. */
export function signedToken(purpose: LinkPurpose, id: string, now = Date.now(), days = REPORT_LINK_DAYS): string | null {
  const k = key(purpose);
  if (!k || !id) return null;
  const expires = Math.floor(now / 1000) + Math.round(days * 86_400);
  return `${expires.toString(36)}.${sign(id, expires, k).toString('base64url')}`;
}

/** True only for a token made here, for this purpose and this id, that has not expired. */
export function verifySignedToken(
  purpose: LinkPurpose,
  id: string,
  token: string | null | undefined,
  now = Date.now(),
): boolean {
  const k = key(purpose);
  if (!k || !id || typeof token !== 'string' || token.length > 100) return false;
  const [stamp, mac, extra] = token.split('.');
  if (!stamp || !mac || extra !== undefined || !/^[0-9a-z]{1,10}$/.test(stamp)) return false;
  const expires = parseInt(stamp, 36);
  if (!Number.isSafeInteger(expires) || expires * 1000 <= now) return false;

  let given: Buffer;
  try {
    given = Buffer.from(mac, 'base64url');
  } catch {
    return false;
  }
  const expected = sign(id, expires, k);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ── The job report ──────────────────────────────────────────────────────────

export function reportLinksEnabled(): boolean {
  return linksEnabled();
}

export function reportToken(id: string, now = Date.now(), days = REPORT_LINK_DAYS): string | null {
  return signedToken('report-link', id, now, days);
}

export function verifyReportToken(id: string, token: string | null | undefined, now = Date.now()): boolean {
  return verifySignedToken('report-link', id, token, now);
}

/** The path a team link points to. The page adds the origin. */
export function reportPath(id: string, token?: string | null): string {
  const path = `/informe/${encodeURIComponent(id)}`;
  return token ? `${path}?t=${encodeURIComponent(token)}` : path;
}

// ── The customer's "¿te gustó?" ────────────────────────────────────────────

export function feedbackToken(id: string, now = Date.now(), days = FEEDBACK_LINK_DAYS): string | null {
  return signedToken('feedback-link', id, now, days);
}

export function verifyFeedbackToken(id: string, token: string | null | undefined, now = Date.now()): boolean {
  return verifySignedToken('feedback-link', id, token, now);
}

export function feedbackPath(id: string, token: string): string {
  return `/opinion/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`;
}

// ── The customer's booking ──────────────────────────────────────────────────

export function bookingToken(ref: string, now = Date.now(), days = BOOKING_LINK_DAYS): string | null {
  return signedToken('booking-link', ref, now, days);
}

export function verifyBookingToken(ref: string, token: string | null | undefined, now = Date.now()): boolean {
  return verifySignedToken('booking-link', ref, token, now);
}

export function bookingPath(ref: string, token: string): string {
  return `/reserva/${encodeURIComponent(ref)}?t=${encodeURIComponent(token)}`;
}
