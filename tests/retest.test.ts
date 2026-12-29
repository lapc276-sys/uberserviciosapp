import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  CONDITIONS,
  compareModels,
  compareToBase,
  minutesByCause,
  modelVerdict,
  runRetest,
  spread,
  summarizeCondition,
  verdict,
  type Condition,
  type RunResult,
} from '../lib/vision/retest';
import { buildAnalysis } from '../lib/vision/estimate';
import { imageSize } from '../lib/vision/provenance';
import { makeResize } from '../scripts/vision-retest';
import { EMPTY_SOIL, type PropertyAnalysis, type RawRoomObservation } from '../lib/vision/types';

function analysisWith(grease: number, extraBedroom = false, oven = true): PropertyAnalysis {
  const rooms: RawRoomObservation[] = [
    {
      type: 'kitchen',
      confidence: 0.8,
      objects: oven ? [{ name: 'oven', count: 1, confidence: 0.9 }] : [],
      soil: { ...EMPTY_SOIL, grease, dust: 20 },
    },
    { type: 'bathroom', confidence: 0.8, objects: [], soil: { ...EMPTY_SOIL, mold: 40 } },
  ];
  if (extraBedroom) rooms.push({ type: 'bedroom', confidence: 0.6, objects: [], soil: { ...EMPTY_SOIL } });
  return buildAnalysis(rooms, { serviceSlug: 'house-cleaning', source: 'vision-llm' });
}

const run = (condition: string, i: number, analysis: PropertyAnalysis | null): RunResult => ({ condition, run: i, analysis });

test('spread is the sample spread, and empty is zeros', () => {
  assert.deepEqual(spread([]), { n: 0, mean: 0, sd: 0, min: 0, max: 0 });
  const s = spread([10, 12, 14]);
  assert.equal(s.mean, 12);
  assert.equal(s.sd, 2);
  assert.equal(s.min, 10);
  assert.equal(s.max, 14);
});

test('identical answers are stable; a level that flips is counted, and so is a room seen once', () => {
  const steady = summarizeCondition('base', [1, 2, 3].map((i) => run('base', i, analysisWith(70))));
  assert.equal(steady.minutesRangePct, 0);
  assert.equal(steady.stableCellsPct, 100);
  assert.equal(steady.failed, 0);

  const shaky = summarizeCondition('base', [
    run('base', 1, analysisWith(70)),
    run('base', 2, analysisWith(40, true, false)),
    run('base', 3, null),
  ]);
  assert.equal(shaky.failed, 1);
  const kitchen = shaky.rooms.find((r) => r.label === 'Kitchen')!;
  assert.deepEqual(kitchen.dimensions.grease.levels, [4, 3]);
  assert.equal(kitchen.dimensions.grease.distinctLevels, 2);
  assert.deepEqual(kitchen.objects.find((o) => o.name === 'oven'), { name: 'oven', seenIn: 1, counts: [1, 0] });
  const bedroom = shaky.rooms.find((r) => r.label === 'Bedroom')!;
  assert.equal(bedroom.seenIn, 1, 'a room only one run saw');
  assert.ok(shaky.stableCellsPct < 100);
});

test('a worse picture that changes the levels is reported as a different answer', () => {
  const base = summarizeCondition('base', [1, 2, 3].map((i) => run('base', i, analysisWith(70 + i))));
  const same = summarizeCondition('edge-384', [1, 2, 3].map((i) => run('edge-384', i, analysisWith(70 + i))));
  const worse = summarizeCondition('edge-256', [1, 2, 3].map((i) => run('edge-256', i, analysisWith(20))));

  const a = compareToBase(base, same);
  assert.equal(a.levelAgreementPct, 100);
  assert.equal(a.minutesShiftPct, 0);

  const b = compareToBase(base, worse);
  assert.ok(b.levelAgreementPct < 100);
  assert.ok(b.minutesShiftPct < 0, 'less grease seen, fewer minutes');

  const lines = verdict([base, same, worse], [a, b]);
  assert.match(lines[0], /^Repetición: estable/);
  assert.match(lines[1], /edge-384: con menos píxeles, la misma respuesta/);
  assert.match(lines[2], /edge-256: con menos píxeles la respuesta cambia/);
});

test('an unstable base is said first, before any comparison is worth reading', () => {
  const base = summarizeCondition('base', [run('base', 1, analysisWith(90)), run('base', 2, analysisWith(15))]);
  assert.match(verdict([base], [])[0], /^Repetición: INESTABLE/);
});

test('the run plan: one call at a time, sizes that cannot shrink are skipped, failures are kept', async () => {
  const calls: { condition: string; frames: string[] }[] = [];
  let n = 0;
  const report = await runRetest(
    { conditions: Object.values(CONDITIONS), runs: 2, frames: ['A', 'B'] },
    {
      resize: (frame, edge) => (edge === 384 ? `${frame}@${edge}` : null),
      analyze: async (frames, condition: Condition) => {
        calls.push({ condition: condition.name, frames });
        n += 1;
        if (n === 2) throw new Error('rate limited');
        return analysisWith(condition.detail === 'high' ? 30 : 70);
      },
    },
  );
  assert.deepEqual(report.skipped, [{ condition: 'edge-256', reason: 'every frame is already 256px or smaller' }]);
  assert.deepEqual(
    calls.map((c) => c.condition),
    ['base', 'base', 'high-detail', 'high-detail', 'edge-384', 'edge-384'],
  );
  assert.deepEqual(calls[4].frames, ['A@384', 'B@384']);
  assert.equal(report.results.find((r) => r.error)?.error, 'rate limited');
  assert.equal(report.summaries.find((s) => s.condition === 'base')?.failed, 1);
  assert.equal(report.comparisons.length, 2);
  assert.match(report.verdict.find((l) => l.startsWith('Detalle alto'))!, /DISTINTA/);
});

const price = (rooms: RawRoomObservation[]) => buildAnalysis(rooms, { serviceSlug: 'house-cleaning', source: 'vision-llm' }).totalMinutes;

/** A kitchen as one model or another might describe it. */
function kitchen(over: Partial<RawRoomObservation>): RawRoomObservation[] {
  return [
    {
      type: 'kitchen',
      confidence: 0.9,
      objects: [{ name: 'stove', count: 1, confidence: 1 }],
      materials: [],
      tidying: { toClear: 4, elsewhere: 0, dishes: 10 },
      soil: { ...EMPTY_SOIL, grease: 40, clutter: 60 },
      ...over,
    },
  ];
}

test('the minutes are split by cause, and the parts add up to what is charged', () => {
  const rooms = kitchen({ materials: [{ name: 'natural_stone', confidence: 0.9 }] });
  const parts = minutesByCause(rooms, price);
  assert.equal(Object.values(parts).reduce((s, v) => s + v, 0), price(rooms));
  assert.ok(parts.base > 0 && parts.soil > 0 && parts.objects > 0 && parts.materials > 0 && parts.tidying > 0, JSON.stringify(parts));

  // Not counted, a room's clutter is priced from its score: that is dirt.
  const uncounted = minutesByCause(kitchen({ tidying: undefined }), price);
  assert.equal(uncounted.tidying, 0);
  assert.ok(uncounted.soil > parts.soil);
});

test('two models over the same photos: by how much, why, and what only one saw', async () => {
  const terra = kitchen({
    objects: [
      { name: 'stove', count: 1, confidence: 1 },
      { name: 'range hood', count: 1, confidence: 1 },
    ],
    soil: { ...EMPTY_SOIL, grease: 60, clutter: 60 },
    tidying: { toClear: 4, elsewhere: 0, dishes: 15 },
  });
  const asked: (string | undefined)[] = [];
  const report = await runRetest(
    { conditions: [CONDITIONS.base, { name: 'gpt-4o', detail: 'low', model: 'gpt-4o' }], runs: 2, frames: ['A'] },
    {
      resize: () => null,
      price,
      analyze: async (_frames, condition: Condition) => {
        asked.push(condition.model);
        return buildAnalysis(condition.model ? kitchen({}) : terra, { serviceSlug: 'house-cleaning', source: 'vision-llm' });
      },
    },
  );
  assert.deepEqual(asked, [undefined, undefined, 'gpt-4o', 'gpt-4o']);
  const [gap] = report.models;
  assert.deepEqual(gap.minutes, { base: price(terra), other: price(kitchen({})) });
  assert.ok(gap.causes.objects < 0 && gap.causes.soil < 0, 'GPT-4o saw less and scored it cleaner');
  assert.deepEqual(gap.onlyBase, ['Campana']);
  assert.deepEqual(gap.onlyOther, []);
  assert.deepEqual(gap.dishes, { base: 15, other: 10 });

  const text = report.verdict.join('\n');
  assert.match(text, /gpt-4o: \d+ min; el modelo de la app: \d+ min \(−\d+ %\)/);
  assert.match(text, /Solo los vio el modelo de la app: Campana\./);
  assert.doesNotMatch(text, /menos píxeles/, 'another model is not a smaller photo');
  assert.deepEqual(modelVerdict(gap).at(-1), 'Cuál acierta lo dicen las fotos (¿está de verdad cada cosa?) y el reloj, no esta prueba.');

  assert.equal(compareModels('x', [run('base', 1, null)], [run('x', 1, null)], price), null, 'nothing to compare');
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('frames are shrunk to the asked edge with ffmpeg, and never enlarged', { skip: !hasFfmpeg && 'ffmpeg not installed' }, () => {
  const made = spawnSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=512x384', '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1']);
  const frame = `data:image/jpeg;base64,${made.stdout.toString('base64')}`;
  assert.deepEqual(imageSize(frame), { width: 512, height: 384 });

  const resize = makeResize(imageSize);
  const small = resize(frame, 256);
  assert.ok(small);
  assert.deepEqual(imageSize(small), { width: 256, height: 192 });
  assert.equal(resize(frame, 512), null, 'already that size');
  assert.equal(resize(frame, 1024), null, 'never enlarged');

  // A phone held upright stores the photo lying down with a note to turn it
  // (EXIF orientation 6). Scaled to the header's size it came out squashed.
  const exif = Buffer.from('ffe1002245786966' + '0000' + '4d4d002a00000008' + '0001' + '011200030000000100060000' + '00000000', 'hex');
  const upright = Buffer.concat([made.stdout.subarray(0, 2), exif, made.stdout.subarray(2)]);
  assert.deepEqual(imageSize(resize(`data:image/jpeg;base64,${upright.toString('base64')}`, 256)!), { width: 192, height: 256 });
});
