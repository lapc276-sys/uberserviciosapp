/**
 * The database address as Prisma should use it.
 *
 * A pooled address runs PgBouncer in transaction mode, and Prisma has to be
 * told: otherwise it caches prepared statements the pooler cannot reuse, and
 * queries fail now and then with "prepared statement already exists" — the
 * kind of error that looks random. SETUP.md tells Supabase users to add
 * `?pgbouncer=true` by hand; Vercel's Neon integration writes DATABASE_URL
 * itself and manages it, so instead of asking anyone to edit it, the flag is
 * added here.
 *
 * Only to a pooled address that does not say anything about it already: a
 * direct address is left exactly as it is, and so is anything unparseable.
 */
export function prismaUrl(raw: string | undefined): string | undefined {
  if (!raw) return raw;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  const host = url.hostname.toLowerCase();
  // Neon: ep-name-123456-pooler.region.aws.neon.tech
  // Supabase: aws-0-region.pooler.supabase.com
  const pooled = host.includes('-pooler.') || host.endsWith('.pooler.supabase.com');
  if (!pooled || url.searchParams.has('pgbouncer')) return raw;
  url.searchParams.set('pgbouncer', 'true');
  return url.toString();
}
