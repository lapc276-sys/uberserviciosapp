import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The link that lets somebody without an admin login read one job report —
 * the cleaner who is going to do the job, sent the link on WhatsApp.
 *
 * A token per report, not a password: it opens exactly the report it was
 * made for, for REPORT_LINK_DAYS, and nothing else. The report carries the
 * customer's name and who lives in the home, so a guessable URL is not an
 * option — analysis ids made without a database are a timestamp.
 *
 * Signed with a key derived from AUTH_SECRET, so it needs no table and no
 * migration, and rotating AUTH_SECRET revokes every link at once (which is
 * also what rotating it is for). In production without AUTH_SECRET there are
 * no links at all, rather than links signed with a key that is in the repo.
 */

/** How long a team link opens its report. A job is booked days ahead, not months. */
export const REPORT_LINK_DAYS = 30;

const DEV_SECRET = 'dev-insecure-secret-change-me-please-32b';

function key(): Buffer | null {
  const secret = process.env.AUTH_SECRET || (process.env.NODE_ENV === 'production' ? '' : DEV_SECRET);
  if (!secret) return null;
  // A key of its own, so a report token and a session token can never be
  // the same signature over the same bytes.
  return createHmac('sha256', secret).update('klaudy/report-link/v1').digest();
}

function sign(id: string, expires: number, k: Buffer): Buffer {
  return createHmac('sha256', k).update(`${id}\n${expires}`).digest();
}

export function reportLinksEnabled(): boolean {
  return key() !== null;
}

/**
 * A token for one report, or null when links cannot be signed here.
 * `now` is for the tests.
 */
export function reportToken(id: string, now = Date.now(), days = REPORT_LINK_DAYS): string | null {
  const k = key();
  if (!k || !id) return null;
  const expires = Math.floor(now / 1000) + Math.round(days * 86_400);
  return `${expires.toString(36)}.${sign(id, expires, k).toString('base64url')}`;
}

/** True only for a token made here, for this id, that has not expired. */
export function verifyReportToken(id: string, token: string | null | undefined, now = Date.now()): boolean {
  const k = key();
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

/** The path a team link points to. The page adds the origin. */
export function reportPath(id: string, token?: string | null): string {
  const path = `/informe/${encodeURIComponent(id)}`;
  return token ? `${path}?t=${encodeURIComponent(token)}` : path;
}
