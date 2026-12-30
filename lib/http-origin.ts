/** A host as a browser sends it: a name or an address, and maybe a port. */
const HOST = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/**
 * The address this person's browser used to reach the site, such as
 * "https://app.example.com": for sending them back to it.
 *
 * `new URL(req.url).origin` is not that. Behind a proxy it is the address the
 * server listens on: with `next start -H 0.0.0.0`, which is how Replit runs
 * the app, it reads "https://0.0.0.0:3000". A customer back from saving their
 * card on Stripe, and a pro opening their login link, landed on a page that
 * does not exist.
 *
 * Whoever sends a request can write any host in it, so this only answers that
 * same request. A link emailed or texted to somebody is built on `site.url`.
 */
export function requestOrigin(req: Request): string {
  const url = new URL(req.url);
  const first = (name: string) => req.headers.get(name)?.split(',')[0].trim() || null;
  const host = [first('x-forwarded-host'), first('host')].find((h) => h !== null && HOST.test(h));
  if (!host) return url.origin;
  const proto = first('x-forwarded-proto');
  return `${proto === 'http' || proto === 'https' ? proto : url.protocol.replace(':', '')}://${host.toLowerCase()}`;
}
