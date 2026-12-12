import { createHash } from 'node:crypto';
import { ROOM_TYPES } from './types';
import {
  DEFAULT_OBJECT_COUNT_CAP,
  HOUSEHOLD_SIGNALS,
  MAX_OBJECT_MINUTES_MULTIPLE,
  MINUTES_PER_PRO,
  OBJECT_COUNT_CAP,
  OBJECT_TIME_COST,
  ROOM_BASE_MINUTES,
  SERVICE_TIME_MULTIPLIER,
  isDeepService,
  soilWeightsFor,
} from './model';
import { BILL_AT_CONFIDENCE, MATERIALS } from './materials';
import { TIDY_COUNT_CAP, TIDY_SECONDS } from './tidying';
import { services } from '../config/services';

/**
 * Where an analysis came from, written down with it.
 *
 * A price is the product of four things: the photos, the model that scored
 * them, the words it was given, and the tables that turn scores into minutes.
 * The photos are kept (with consent) and the scores are stored, but until
 * this existed the other three were whatever the code said on the day — so a
 * quote from March could not be reproduced in May, and a provider moving the
 * "gpt-4o" alias to a new snapshot would have looked like customers' homes
 * getting dirtier.
 *
 * Server-only: it hashes with node:crypto, and estimate.ts — which the
 * browser imports for `formatDuration` — must not. That is why the estimator
 * receives provenance as a finished value instead of computing it.
 */

/** JSON with sorted keys, so the same table always hashes the same. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && typeof v !== 'function')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Twelve hex characters of sha256: short enough to read, long enough never to collide here. */
export function shortHash(value: unknown): string {
  return createHash('sha256').update(typeof value === 'string' ? value : stableStringify(value)).digest('hex').slice(0, 12);
}

/**
 * Every number the minutes are computed from, as one id.
 *
 * Only the numbers: rewording a material's note for the crew changes no
 * estimate and should not look as if it did. A change to the arithmetic in
 * estimate.ts is not covered — that is what `build` is for.
 */
export const ESTIMATE_VERSION = shortHash({
  roomBaseMinutes: ROOM_BASE_MINUTES,
  objectTimeCost: OBJECT_TIME_COST,
  maxObjectMinutesMultiple: MAX_OBJECT_MINUTES_MULTIPLE,
  objectCountCap: OBJECT_COUNT_CAP,
  defaultObjectCountCap: DEFAULT_OBJECT_COUNT_CAP,
  householdSignals: HOUSEHOLD_SIGNALS.map((s) => ({ match: s.match, dimension: s.dimension, floor: s.floor })),
  serviceTimeMultiplier: SERVICE_TIME_MULTIPLIER,
  deepServices: services.map((s) => s.slug).filter(isDeepService),
  soilWeights: Object.fromEntries(ROOM_TYPES.map((t) => [t, soilWeightsFor(t)])),
  materialMinutes: Object.fromEntries(Object.entries(MATERIALS).map(([k, m]) => [k, m.extraMinutes])),
  billMaterialAt: BILL_AT_CONFIDENCE,
  tidySeconds: TIDY_SECONDS,
  tidyCountCap: TIDY_COUNT_CAP,
  minutesPerPro: MINUTES_PER_PRO,
});

/**
 * The commit the server was built from, when the build could ask git.
 * Injected by next.config.mjs; absent in scripts and tests, which is honest.
 */
export function buildCommit(): string | undefined {
  return process.env.BUILD_COMMIT?.trim() || undefined;
}

/**
 * One id for "would these photos get the same answer": analyzer, model,
 * prompt, settings and tables. What a tenant sees as `engine.version`.
 *
 * The provider's `system_fingerprint` is recorded but left out on purpose: it
 * changes whenever they redeploy, and an id that changes weekly for reasons
 * nobody here controls stops being read.
 */
export function engineVersion(p: {
  analyzer: string;
  model?: string;
  version?: string;
  promptVersion?: string;
  configHash?: string;
  estimateVersion: string;
}): string {
  return shortHash({
    analyzer: p.analyzer,
    model: p.version ?? p.model ?? null,
    promptVersion: p.promptVersion ?? null,
    configHash: p.configHash ?? null,
    estimateVersion: p.estimateVersion,
  });
}

/**
 * Pixel size of a frame, read from its header without decoding it.
 *
 * JPEG and PNG, which is everything the capture paths produce. A frame whose
 * size cannot be read returns null rather than a guess; the resolution tests
 * need to know what the model was actually sent, and "unknown" is a fact.
 */
export function imageSize(url: string): { width: number; height: number } | null {
  const comma = url.indexOf(',');
  if (comma < 0 || !url.startsWith('data:image/')) return null;
  // 64 KB is far past where any encoder puts the header — a canvas JPEG has it
  // in the first few hundred bytes. A multiple of four keeps the base64 whole.
  const head = url.slice(comma + 1, comma + 1 + 87_384);
  let bytes: Buffer;
  try {
    bytes = Buffer.from(head, 'base64');
  } catch {
    return null;
  }

  if (url.startsWith('data:image/png')) {
    // Signature, then the IHDR chunk: width and height are its first eight bytes.
    if (bytes.length < 24 || bytes.readUInt32BE(12) !== 0x49484452) return null;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }

  if (!url.startsWith('data:image/jpeg') || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // image data before any frame header
    // SOF0–SOF15 carry the size; C4, C8 and CC share the range and do not.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    }
    i += 2 + bytes.readUInt16BE(i + 2);
  }
  return null;
}

/** How many frames, how many captioned, and the smallest and largest long edge sent. */
export function frameStats(frames: string[], captions?: string[]): {
  count: number;
  captioned: number;
  longEdgePx?: [number, number];
} {
  const edges = frames
    .map(imageSize)
    .filter((s): s is { width: number; height: number } => s !== null)
    .map((s) => Math.max(s.width, s.height));
  return {
    count: frames.length,
    captioned: (captions ?? []).filter((c) => c?.trim()).length,
    ...(edges.length ? { longEdgePx: [Math.min(...edges), Math.max(...edges)] as [number, number] } : {}),
  };
}

/**
 * Names that move: "gpt-4o", "gpt-4o-latest", "gpt-4.1-mini". A dated
 * snapshot ends in a date ("gpt-4o-2024-08-06") and stays the same model.
 */
export function isFloatingModelName(model: string): boolean {
  return !/-\d{4}-\d{2}-\d{2}$/.test(model.trim());
}

/**
 * The model behind the last analysis on this server, to notice a swap.
 *
 * Per instance and in memory: it exists to put one line in the log the day
 * the provider moves an alias, not to be a record. The record is the
 * provenance stored with every analysis.
 */
let lastServed: string | undefined;
let warnedFloating = false;

export function noteServedModel(requested: string, served: string | undefined): void {
  if (!warnedFloating && isFloatingModelName(requested)) {
    warnedFloating = true;
    console.warn(
      `[vision] OPENAI_VISION_MODEL is "${requested}", a name the provider can repoint. ` +
        (served && !isFloatingModelName(served)
          ? `Pin it to the dated snapshot that answered (${served}) so prices stay reproducible.`
          : // gpt-6.3-astra has no dated snapshot to pin: the version is in the
            // name, and the fingerprint in each analysis shows a change underneath.
            'No dated snapshot answered; each analysis keeps the system fingerprint to notice a change underneath.'),
    );
  }
  if (served && lastServed && served !== lastServed) {
    console.warn(`[vision] the model answering changed: ${lastServed} → ${served}. Scores before and after are not comparable.`);
  }
  if (served) lastServed = served;
}
