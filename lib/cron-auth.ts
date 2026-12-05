/**
 * Whether a request may run a scheduled job (reminders, campaigns, retention).
 *
 * Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`; scripts/run-cron.mjs
 * sends the same header and `?key=`. Without CRON_SECRET these jobs used to run
 * for anybody, which was meant for a laptop. On a public site that is a
 * stranger sending a marketing campaign to every customer — and the repository
 * is public, so the paths are no secret. So without the key, production
 * refuses, and says why in the log; development still runs them.
 */
export function cronAuthorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV !== 'production') return true;
    console.warn('[cron] CRON_SECRET is not set: refusing to run a scheduled job in production.');
    return false;
  }
  const auth = req.headers.get('authorization');
  const url = new URL(req.url);
  return auth === `Bearer ${secret}` || url.searchParams.get('key') === secret;
}
