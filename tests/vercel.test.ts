import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prismaUrl } from '../lib/db-url';
import { cronAuthorized } from '../lib/cron-auth';

/**
 * What publishing on Vercel depends on, and what a careless edit would break
 * without anything failing on screen until a customer is affected.
 */

const env = process.env as Record<string, string | undefined>;

function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out instanceof Promise) return out.finally(restore);
    restore();
  } catch (err) {
    restore();
    throw err;
  }
}

test('a pooled database address tells Prisma it is behind PgBouncer; a direct one is left alone', () => {
  const neonPooled = 'postgresql://u:p%40ss@ep-cool-name-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require';
  const out = new URL(prismaUrl(neonPooled)!);
  assert.equal(out.searchParams.get('pgbouncer'), 'true');
  assert.equal(out.searchParams.get('sslmode'), 'require', 'what was there stays');
  assert.equal(out.password, 'p%40ss', 'the password is not re-encoded');

  const neonDirect = 'postgresql://u:p@ep-cool-name-123456.us-east-2.aws.neon.tech/neondb?sslmode=require';
  assert.equal(prismaUrl(neonDirect), neonDirect);

  const already = `${neonPooled}&pgbouncer=false`;
  assert.equal(prismaUrl(already), already, 'whoever set it explicitly decided');

  const supabase = 'postgresql://postgres.abc:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres';
  assert.equal(new URL(prismaUrl(supabase)!).searchParams.get('pgbouncer'), 'true');

  assert.equal(prismaUrl(undefined), undefined);
  assert.equal(prismaUrl(''), '');
  assert.equal(prismaUrl('not a url'), 'not a url');
});

test('scheduled jobs run with the secret, and production without one runs nothing', () => {
  const req = (path: string, auth?: string) =>
    new Request(`https://example.test${path}`, auth ? { headers: { authorization: auth } } : {});

  withEnv({ CRON_SECRET: undefined, NODE_ENV: 'production' }, () => {
    assert.equal(cronAuthorized(req('/api/cron/campaigns')), false, 'open to anybody is the bug this fixes');
  });
  withEnv({ CRON_SECRET: undefined, NODE_ENV: 'development' }, () => {
    assert.equal(cronAuthorized(req('/api/cron/campaigns')), true, 'a laptop still runs them');
  });
  withEnv({ CRON_SECRET: 's3cret', NODE_ENV: 'production' }, () => {
    assert.equal(cronAuthorized(req('/api/cron/reminders', 'Bearer s3cret')), true, 'Vercel Cron');
    assert.equal(cronAuthorized(req('/api/cron/reminders?key=s3cret')), true, 'scripts/run-cron.mjs');
    assert.equal(cronAuthorized(req('/api/cron/reminders', 'Bearer nope')), false);
    assert.equal(cronAuthorized(req('/api/cron/reminders?key=nope')), false);
    assert.equal(cronAuthorized(req('/api/cron/reminders')), false);
  });
});

test('every scheduled job checks the same way: no route keeps its own open copy', async () => {
  for (const job of ['reminders', 'campaigns', 'retention']) {
    const source = readFileSync(`app/api/cron/${job}/route.ts`, 'utf8');
    assert.match(source, /cronAuthorized\(req\)/, `${job} uses lib/cron-auth`);
    assert.doesNotMatch(source, /if \(!secret\) return true/, `${job} has no open fallback`);
  }
  await withEnv({ CRON_SECRET: undefined, NODE_ENV: 'production', DATABASE_URL: undefined }, async () => {
    for (const job of ['reminders', 'campaigns', 'retention']) {
      const { GET } = await import(`../app/api/cron/${job}/route`);
      const res = await GET(new Request(`https://example.test/api/cron/${job}`));
      assert.equal(res.status, 401, `${job} refuses without CRON_SECRET in production`);
    }
  });
});

test('Vercel builds through the script that keeps the tables in step, and never drops data', () => {
  const vercel = JSON.parse(readFileSync('vercel.json', 'utf8'));
  assert.equal(vercel.buildCommand, 'node scripts/vercel-build.mjs');
  // Hourly: the 2-hour reminder has a ±1 h window. This is why the plan is
  // Pro — the free plan refuses a schedule more often than daily.
  assert.ok(vercel.crons.some((c: { path: string; schedule: string }) => c.path === '/api/cron/reminders' && c.schedule === '0 * * * *'));

  const script = readFileSync('scripts/vercel-build.mjs', 'utf8');
  assert.match(script, /VERCEL_ENV === 'production'/, 'previews share the database and must not change it');
  assert.match(script, /DATABASE_URL_UNPOOLED/, 'a schema change goes through the direct address');
  assert.match(script, /'db', 'push'/);
  // In code, not in the comment that explains why it is absent.
  const code = script.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(code, /accept-data-loss/, 'losing data is a decision for a person, not for a deploy');
  assert.match(code, /\.bin\/next', \['build'\]/, 'and then the app is built, always');
});
