/**
 * Vercel's build: the database tables first, then the app.
 *
 * On Replit the tables were made by hand (`npm run db:push` in the Shell,
 * SETUP.md Paso 2). Vercel has no Shell, so a production build does it:
 * every schema change reaches the database in the same publish that needs it.
 *
 * Three rules, each the reason this file exists rather than one line in
 * package.json:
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
 *   which is what changing a schema needs.
 *
 * Without a database at all it just builds: the app runs from memory, as it
 * does everywhere else without DATABASE_URL.
 */

import { spawnSync } from 'node:child_process';

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { stdio: 'inherit', env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const production = process.env.VERCEL_ENV === 'production';
const direct =
  process.env.DATABASE_URL_UNPOOLED || process.env.POSTGRES_URL_NON_POOLING || process.env.DATABASE_URL;

if (production && direct) {
  console.log('[vercel-build] Actualizando las tablas de la base de datos (prisma db push)…');
  run('node_modules/.bin/prisma', ['db', 'push', '--skip-generate'], { ...process.env, DATABASE_URL: direct });
} else if (production) {
  console.log('[vercel-build] Sin DATABASE_URL: la app guardará en memoria y no persistirá nada.');
} else {
  console.log(`[vercel-build] Build de ${process.env.VERCEL_ENV ?? 'local'}: las tablas no se tocan.`);
}

run('node_modules/.bin/next', ['build']);
