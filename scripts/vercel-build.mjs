/**
 * Vercel's build: the Prisma client, the database tables, then the app.
 *
 * On Replit the tables were made by hand (`npm run db:push` in the Shell,
 * SETUP.md Paso 2). Vercel has no Shell, so a production build does it:
 * every schema change reaches the database in the same publish that needs it.
 *
 * The rules, each the reason this file exists rather than one line in
 * package.json:
 *
 *   The client is generated here, every build. `postinstall` does it too,
 *   but Vercel restores node_modules from its cache, and Prisma's own docs
 *   say to generate during the build there: a stale client does not know
 *   the tables and columns this very deploy adds.
 *
 *   Production only. Preview deployments (one per branch) share the same
 *   database — Neon's free integration gives previews no branch of their
 *   own — and a branch that has not been merged must never change the
 *   tables the live site is using.
 *
 *   Never --accept-data-loss. A change that would drop a column or a table
 *   makes `prisma db push` stop and this build fail, and the previous version
 *   stays live. Losing data is a decision for a person, not for a deploy.
 *
 *   The direct address. Vercel's Neon integration sets DATABASE_URL to the
 *   pooled one (for the app) and DATABASE_URL_UNPOOLED to the direct one,
 *   which is what changing a schema needs. A pooler in transaction mode
 *   cannot change a schema at all, so with nothing but a pooled address the
 *   build stops and says which variable is missing, instead of failing on
 *   every push with an error about prepared statements.
 *
 * Without a database at all it just builds: the app runs from memory, as it
 * does everywhere else without DATABASE_URL.
 */

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** @typedef {{ command: string, args: string[], env?: Record<string, string> }} Step */

const PRISMA = 'node_modules/.bin/prisma';
const NEXT = 'node_modules/.bin/next';

/**
 * A pooler in transaction mode: Neon's "-pooler." hosts, and Supabase's
 * pooler on its transaction port, 6543 (its session port, 5432, can change a
 * schema). The same hosts lib/db-url.ts recognises; keep the two in step.
 */
/** @param {string} raw */
export function isTransactionPooler(raw) {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    return host.includes('-pooler.') || (host.endsWith('.pooler.supabase.com') && url.port === '6543');
  } catch {
    return false;
  }
}

/**
 * What the build will do, decided from the environment alone. Exported for the tests.
 * @param {Record<string, string | undefined>} env
 * @returns {{ log: string[], steps: Step[], error?: string }}
 */
export function buildPlan(env) {
  const production = env.VERCEL_ENV === 'production';
  const direct = env.DATABASE_URL_UNPOOLED || env.POSTGRES_URL_NON_POOLING || env.DATABASE_URL;
  /** @type {string[]} */
  const log = [];
  /** @type {Step[]} */
  const steps = [{ command: PRISMA, args: ['generate'] }];

  if (production && direct) {
    if (isTransactionPooler(direct)) {
      return {
        log,
        steps: [],
        error:
          'La única dirección de la base de datos es la del pooler, y por ahí no se pueden cambiar las tablas. ' +
          'Añade DATABASE_URL_UNPOOLED en Vercel con la dirección directa (SETUP.md → Publicar en Vercel). ' +
          'Sigue publicada la versión anterior.',
      };
    }
    log.push('Actualizando las tablas de la base de datos (prisma db push)…');
    steps.push({ command: PRISMA, args: ['db', 'push', '--skip-generate'], env: { DATABASE_URL: direct } });
  } else if (production) {
    log.push('Sin DATABASE_URL: la app guardará en memoria y no persistirá nada.');
  } else {
    log.push(`Build de ${env.VERCEL_ENV ?? 'local'}: las tablas no se tocan.`);
  }

  steps.push({ command: NEXT, args: ['build'] });
  return { log, steps };
}

function main() {
  const plan = buildPlan(process.env);
  for (const line of plan.log) console.log(`[vercel-build] ${line}`);
  if (plan.error) {
    console.error(`[vercel-build] ${plan.error}`);
    process.exit(1);
  }
  for (const step of plan.steps) {
    const result = spawnSync(step.command, step.args, {
      stdio: 'inherit',
      env: step.env ? { ...process.env, ...step.env } : process.env,
    });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}

// Run when Vercel calls it; stay quiet when a test imports it.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
