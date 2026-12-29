/**
 * Repetition, resolution and model tests for the vision model — see lib/vision/retest.ts.
 *
 *   npx tsx scripts/vision-retest.ts --analysis <VisionAnalysis id> [--runs 5]
 *   npx tsx scripts/vision-retest.ts --dir <folder of .jpg/.png> [--captions captions.json] [--service deep-cleaning]
 *
 * The old model against the app's, with photos straight from a phone:
 *
 *   npx tsx scripts/vision-retest.ts --dir <folder> --edge 512 --conditions base --against gpt-4o --runs 3 --service house-cleaning
 *
 * Options:
 *   --runs N             calls per condition (default 5)
 *   --conditions a,b     any of base, high-detail, edge-384, edge-256 (default: all four)
 *   --model NAME         ask for a different model than OPENAI_VISION_MODEL (comparing snapshots)
 *   --against NAME       also ask this model, and say where the difference in minutes comes from
 *   --edge N             first shrink every photo to N px, as the app does with 512 before sending it
 *   --out FILE           where the JSON report goes (default retest-<analysis or folder>-<time>.json)
 *   --dry-run            say what would be sent and what it costs in calls, and stop
 *
 * Needs OPENAI_API_KEY (on Replit it is already in Secrets), and ffmpeg for
 * the edge-* conditions. `--analysis` needs DATABASE_URL and frames archived
 * with VISION_ARCHIVE_MODE=full: thumbnails are refused, because a resolution
 * test on 96px images answers nothing.
 *
 * Every read of archived frames is written to DataAccessLog: they are photos
 * of the inside of somebody's home, and who looked at them, and why, is the
 * one question that must always have an answer.
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { userInfo } from 'node:os';
import type { RawRoomObservation } from '../lib/vision/types';

type Args = Record<string, string | boolean>;

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function die(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * Fitted into a square, not scaled to the size in the header: a photo taken
 * upright is stored lying down with a note to turn it, ffmpeg turns it first,
 * and the header's width and height would then squash it.
 */
const FIT = (edge: number) => `scale=${edge}:${edge}:force_original_aspect_ratio=decrease`;

/** Shrinks a frame so its long edge is `edge`. Null when it is already that small: never enlarged. */
export function makeResize(imageSize: (url: string) => { width: number; height: number } | null) {
  return (frame: string, edge: number): string | null => {
    const size = imageSize(frame);
    if (!size || Math.max(size.width, size.height) <= edge) return null;
    const input = Buffer.from(frame.slice(frame.indexOf(',') + 1), 'base64');
    const out = spawnSync(
      'ffmpeg',
      ['-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-vf', FIT(edge), '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'],
      { input, maxBuffer: 50_000_000 },
    );
    if (out.error) die(`ffmpeg is needed for the edge-* conditions: ${out.error.message}`);
    if (out.status !== 0 || !out.stdout?.length) die(`ffmpeg could not resize a frame: ${out.stderr?.toString().trim()}`);
    return `data:image/jpeg;base64,${out.stdout.toString('base64')}`;
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // A local run reads .env.local the way the app does; on Replit, Secrets are
  // already in the environment. Before any import that reads DATABASE_URL.
  if (existsSync('.env.local')) {
    try {
      process.loadEnvFile('.env.local');
    } catch {
      // Unreadable is the same as absent.
    }
  }

  const { CONDITIONS, runRetest } = await import('../lib/vision/retest');
  const { visionLlmAnalyzer } = await import('../lib/vision/analyzer');
  const { buildAnalysis } = await import('../lib/vision/estimate');
  const { imageSize } = await import('../lib/vision/provenance');

  const runs = Math.max(1, Math.min(Number(args.runs ?? 5) || 5, 20));
  const names = typeof args.conditions === 'string' ? args.conditions.split(',').map((s) => s.trim()) : Object.keys(CONDITIONS);
  const unknown = names.filter((n) => !CONDITIONS[n]);
  if (unknown.length) die(`Unknown condition: ${unknown.join(', ')}. Use: ${Object.keys(CONDITIONS).join(', ')}`);
  const conditions = names.map((n) => CONDITIONS[n]);
  if (typeof args.against === 'string') {
    if (!names.includes('base')) die('--against compares with the app\'s own model: add base to --conditions.');
    conditions.push({ name: args.against, detail: 'low', model: args.against });
  }

  let frames: string[] = [];
  let captions: string[] | undefined;
  let serviceSlug = typeof args.service === 'string' ? args.service : 'deep-cleaning';
  let depthChoices: Record<string, 'surface' | 'deep'> | undefined;
  let source = '';

  if (typeof args.analysis === 'string') {
    const { prisma, isDbConfigured } = await import('../lib/db');
    if (!isDbConfigured || !prisma) die('--analysis needs DATABASE_URL.');
    const { getVisionAnalysis } = await import('../lib/data');
    const stored = await getVisionAnalysis(args.analysis);
    if (stored) {
      serviceSlug = typeof args.service === 'string' ? args.service : stored.serviceSlug;
      depthChoices = stored.analysis.depthChoices;
    }
    const rows = await prisma.visionFrameArchive.findMany({
      where: { analysisId: args.analysis },
      orderBy: { position: 'asc' },
    });
    if (rows.length === 0) die(`No archived frames for ${args.analysis}. Frames are kept only with VISION_ARCHIVE_MODE=full and the customer's consent.`);
    if (rows.some((r) => r.kind !== 'full')) {
      die('Those frames are thumbnails. A resolution test needs the frames the model saw: set VISION_ARCHIVE_MODE=full and capture a new walkthrough.');
    }
    frames = rows.map((r) => r.data);
    captions = rows.some((r) => r.caption) ? rows.map((r) => r.caption ?? '') : undefined;
    source = args.analysis;
    if (!args['dry-run']) {
      await prisma.dataAccessLog.create({
        data: {
          actor: process.env.USER || userInfo().username || 'retest',
          action: 'read',
          resource: `vision-frames:${args.analysis}`,
          reason: `vision retest: ${runs} runs × ${names.join(',')}`,
        },
      });
    }
  } else if (typeof args.dir === 'string') {
    const files = readdirSync(args.dir)
      .filter((f) => /\.(jpe?g|png)$/i.test(f))
      .sort();
    if (files.length === 0) die(`No .jpg or .png in ${args.dir}.`);
    frames = files.map((f) => {
      const type = /\.png$/i.test(f) ? 'image/png' : 'image/jpeg';
      return `data:${type};base64,${readFileSync(join(args.dir as string, f)).toString('base64')}`;
    });
    if (typeof args.captions === 'string') {
      const parsed = JSON.parse(readFileSync(args.captions, 'utf8'));
      if (!Array.isArray(parsed) || parsed.length !== frames.length) die('captions.json must be an array with one caption per frame, in file-name order.');
      captions = parsed.map(String);
    }
    source = basename(args.dir);
  } else {
    die('Say where the frames are: --analysis <id> or --dir <folder>. See the top of this file.');
  }

  const resize = makeResize(imageSize);
  const edge = Number(args.edge);
  if (edge > 0) frames = frames.map((f) => resize(f, edge) ?? f);

  const sizes = frames.map(imageSize).filter(Boolean) as { width: number; height: number }[];
  const edges = sizes.map((s) => Math.max(s.width, s.height));
  console.log(
    `${frames.length} frames${captions ? ', captioned' : ''}, long edge ${edges.length ? `${Math.min(...edges)}–${Math.max(...edges)}px` : 'unknown'}, service ${serviceSlug}`,
  );
  console.log(`${conditions.length} conditions × ${runs} runs = ${conditions.length * runs} calls to the model.`);
  if (args['dry-run']) return;

  if (!process.env.OPENAI_API_KEY) die('OPENAI_API_KEY is not set. On Replit it lives in Secrets; this test only means something against the real model.');

  const model = typeof args.model === 'string' ? args.model : undefined;
  const price = (rooms: RawRoomObservation[]) =>
    buildAnalysis(rooms, { serviceSlug, source: 'vision-llm', depthChoices }).totalMinutes;
  const report = await runRetest(
    { conditions, runs, frames, captions },
    {
      resize,
      price,
      analyze: async (sent, condition) => {
        const out = await visionLlmAnalyzer.analyze({ frames: sent, captions, serviceSlug, detail: condition.detail, model: condition.model ?? model });
        if (out.rooms.length === 0) throw new Error(out.warnings.join(' ') || 'no rooms');
        return buildAnalysis(out.rooms, {
          serviceSlug,
          source: 'vision-llm',
          warnings: out.warnings,
          depthChoices,
          provenance: out.provenance,
        });
      },
      onProgress: (done, total, condition) => process.stdout.write(`\r${done}/${total} · ${condition}        `),
    },
  );
  process.stdout.write('\n');

  const out =
    typeof args.out === 'string' ? args.out : `retest-${source.replace(/[^\w.-]/g, '_')}-${report.startedAt.replace(/[:.]/g, '-')}.json`;
  writeFileSync(out, JSON.stringify(report, null, 2));

  for (const s of report.summaries) {
    console.log(
      `${s.condition.padEnd(12)} ${String(s.runs - s.failed).padStart(2)}/${s.runs} ok · ${s.minutes.mean} min (sd ${s.minutes.sd}, ${s.minutes.min}–${s.minutes.max}) · same level in ${s.stableCellsPct}% of cells`,
    );
  }
  for (const k of report.skipped) console.log(`${k.condition}: skipped — ${k.reason}`);
  console.log('');
  for (const line of report.verdict) console.log(`· ${line}`);
  console.log(`\nReport: ${out}`);
  process.exit(0);
}

if (process.argv[1] && /vision-retest\.ts$/.test(process.argv[1])) {
  main().catch((err) => die(err instanceof Error ? err.stack ?? err.message : String(err)));
}
