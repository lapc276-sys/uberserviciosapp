import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { visionLlmAnalyzer } from '../lib/vision/analyzer';
import { WEAR_RULE, WEAR_RULE_ES } from '../lib/vision/appa';
import {
  LEVELS,
  agreement,
  applyBlindLabel,
  levelFromSpoken,
  levelOf,
  pairRooms,
  roomChanges,
  scoreFromLevel,
  type CompleteLevels,
} from '../lib/vision/labeling';
import { correctionMagnitude, getTrainingReport, saveTrainingSample } from '../lib/vision/training';
import { SOIL_DIMENSIONS, EMPTY_SOIL, type PropertyAnalysis, type RoomAnalysis, type SoilScores } from '../lib/vision/types';

const all = (level: 1 | 2 | 3 | 4 | 5): CompleteLevels =>
  Object.fromEntries(SOIL_DIMENSIONS.map((d) => [d, level])) as CompleteLevels;

function room(type: RoomAnalysis['type'], soil: Partial<SoilScores>, extra: Partial<RoomAnalysis> = {}): RoomAnalysis {
  return {
    type,
    label: type,
    confidence: 0.8,
    objects: [],
    soil: { ...EMPTY_SOIL, ...soil },
    condition: 'fair',
    estimatedMinutes: 30,
    ...extra,
  };
}

function analysis(rooms: RoomAnalysis[]): PropertyAnalysis {
  return {
    rooms,
    totalMinutes: rooms.reduce((s, r) => s + r.estimatedMinutes, 0),
    recommendedPros: 1,
    suppliesNeeded: [],
    condition: 'fair',
    confidence: 0.8,
    source: 'vision-llm',
    warnings: [],
  };
}

test('the model and the person who scores are told the same: wear is not soil', async () => {
  const realFetch = globalThis.fetch;
  const savedKey = process.env.OPENAI_API_KEY;
  let told = '';
  process.env.OPENAI_API_KEY = 'sk-test';
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    told = JSON.parse(String(init?.body)).messages[0].content;
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"rooms":[]}' } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    await visionLlmAnalyzer.analyze({ frames: ['data:image/jpeg;base64,AAAA'], serviceSlug: 'house-cleaning' });
  } finally {
    globalThis.fetch = realFetch;
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  }
  assert.ok(told.includes(WEAR_RULE), 'the analysis is not told');

  // People read it on the pilot screen and, word for word, in the guide.
  assert.match(readFileSync('components/pilot/PilotCapture.tsx', 'utf8'), /\{WEAR_RULE_ES\}/);
  assert.ok(readFileSync('docs/ANOTACION.md', 'utf8').replace(/\s+/g, ' ').includes(WEAR_RULE_ES), 'the guide says something else');
});

test('a spoken 1 to 5 is a level; a bigger number is the old 0–100 way of speaking', () => {
  assert.equal(levelFromSpoken(3), 3);
  assert.equal(levelFromSpoken(5), 5);
  assert.equal(levelFromSpoken(0), 1, 'nothing at all is level 1');
  assert.equal(levelFromSpoken(80), 4);
  assert.equal(levelFromSpoken(95), 5);
});

test('the level can always be read back from the score it is stored as', () => {
  for (const level of LEVELS) {
    for (let model = 0; model <= 100; model += 1) {
      assert.equal(levelOf(scoreFromLevel(level, model)), level, `level ${level}, model ${model}`);
    }
    assert.equal(levelOf(scoreFromLevel(level)), level);
  }
});

test('agreeing on the level keeps the model’s number: nobody corrected 62 to 68', () => {
  assert.equal(scoreFromLevel(4, 62), 62);
  assert.equal(scoreFromLevel(3, 62), 43, 'a different level is its midpoint');
  assert.equal(scoreFromLevel(1, 0), 0);
});

test('removing the model’s phantom room no longer pairs the bathroom with the kitchen', () => {
  const predicted = [room('kitchen', { grease: 70 }), room('bedroom', {}), room('bathroom', { mold: 60 })];
  // The person removed the bedroom and added a hallway.
  const corrected = [
    room('kitchen', { grease: 70 }, { aiIndex: 0 }),
    room('bathroom', { mold: 60 }, { aiIndex: 2 }),
    room('hallway', {}, { aiIndex: null }),
  ];
  const pairs = pairRooms(predicted, corrected);
  assert.deepEqual(pairs.map((p) => [p.model.type, p.person.type]), [['kitchen', 'kitchen'], ['bathroom', 'bathroom']]);
  assert.deepEqual(roomChanges(predicted, corrected), { roomsRemoved: 1, roomsAdded: 1, roomsRetyped: 0 });

  assert.equal(
    correctionMagnitude(analysis(predicted), analysis(corrected)),
    0,
    'the same scores on the same rooms is no correction at all',
  );

  // A sample saved before aiIndex existed still pairs by position.
  const legacy = pairRooms(predicted, [room('kitchen', {}), room('bedroom', {})]);
  assert.deepEqual(legacy.map((p) => p.index), [0, 1]);
});

test('agreement counts levels, not points, and names where the two part ways', () => {
  const a = agreement([
    { model: { ...EMPTY_SOIL, grease: 70, mold: 5 }, person: { ...all(1), grease: 2 } },
    { model: { ...EMPTY_SOIL, grease: 65 }, person: { ...all(1), grease: 3 } },
  ]);
  assert.equal(a.rated, 14);
  assert.equal(a.exact, 12, 'everything but the grease agrees');
  assert.equal(a.withinOne, 13, 'level 4 against 3 is within one; against 2 it is not');
  assert.equal(a.bias.grease, 1.5, 'the model rates grease dirtier');
  assert.deepEqual(a.worst, ['grease']);
});

test('the stored label is derived from the levels, whatever scores the phone sent', () => {
  const predicted = analysis([room('kitchen', { grease: 62, dust: 20 }), room('bedroom', {})]);
  const sent = analysis([
    // The phone claims grease 99; the person chose level 4, which 62 falls in.
    room('kitchen', { grease: 99, dust: 99 }, { aiIndex: 0 }),
    room('patio', {}, { aiIndex: null }),
  ]);
  const levels = [
    { ...all(1), grease: 4, dust: 3 } as CompleteLevels,
    all(2),
  ];
  const out = applyBlindLabel(predicted, sent, {
    levels,
    startedAt: '2026-11-29T10:00:00.000Z',
    revealedAt: '2026-11-29T10:02:30.000Z',
    byVoice: 3,
  });
  assert.ok(!('error' in out));
  const kitchen = out.corrected.rooms[0];
  assert.equal(kitchen.soil.grease, 62, 'same level as the model: its number');
  assert.equal(kitchen.soil.dust, 43, 'level 3 where the model said 2: the midpoint');
  assert.equal(kitchen.soil.mold, 0, 'level 1 where the model said 0');
  assert.equal(out.corrected.rooms[1].soil.dust, 21, 'an added room is all midpoints');

  assert.equal(out.labeling.modelShownFirst, false);
  assert.equal(out.labeling.roomsAdded, 1);
  assert.equal(out.labeling.roomsRemoved, 1, 'the bedroom the model saw is gone');
  assert.equal(out.labeling.agreement.rated, 7, 'only the room both saw is compared');
  assert.equal(out.labeling.agreement.exact, 6);
});

test('a half-rated room, or a reveal before the rating began, is refused', () => {
  const predicted = analysis([room('kitchen', {})]);
  const sent = analysis([room('kitchen', {}, { aiIndex: 0 })]);
  const { mold: _mold, ...missingMold } = all(2);
  const half = applyBlindLabel(predicted, sent, {
    levels: [missingMold as CompleteLevels],
    startedAt: '2026-11-29T10:00:00.000Z',
    revealedAt: '2026-11-29T10:01:00.000Z',
    byVoice: 0,
  });
  assert.ok('error' in half);
  const early = applyBlindLabel(predicted, sent, {
    levels: [all(2)],
    startedAt: '2026-11-29T10:05:00.000Z',
    revealedAt: '2026-11-29T10:01:00.000Z',
    byVoice: 0,
  });
  assert.ok('error' in early);
  const wrongCount = applyBlindLabel(predicted, sent, {
    levels: [all(2), all(2)],
    startedAt: '2026-11-29T10:00:00.000Z',
    revealedAt: '2026-11-29T10:01:00.000Z',
    byVoice: 0,
  });
  assert.ok('error' in wrongCount);
});

test('the report learns per-dimension error from blind labels once there are any, and time from door to door', async () => {
  delete process.env.DATABASE_URL;
  const predicted = analysis([room('kitchen', { grease: 70 })]);

  // An old-style sample: the slider started at the model's number and stayed.
  await saveTrainingSample({
    capturedBy: 'pro_1',
    serviceSlug: 'deep-cleaning',
    consentName: 'Ana',
    consentTraining: false,
    frameCount: 10,
    predicted,
    corrected: predicted,
    actualMinutes: 100,
  });
  let report = await getTrainingReport();
  assert.equal(report.dimensionsFrom, 'all');
  assert.equal(report.timeBasis, 'task');
  assert.equal(report.blind.samples, 0);

  const applied = applyBlindLabel(predicted, analysis([room('kitchen', {}, { aiIndex: 0 })]), {
    levels: [{ ...all(1), grease: 2 }],
    startedAt: '2026-11-29T10:00:00.000Z',
    revealedAt: '2026-11-29T10:01:00.000Z',
    byVoice: 0,
  });
  assert.ok(!('error' in applied));
  await saveTrainingSample({
    capturedBy: 'pro_1',
    serviceSlug: 'deep-cleaning',
    consentName: 'Luis',
    consentTraining: false,
    frameCount: 10,
    predicted,
    corrected: applied.corrected,
    labeling: applied.labeling,
    actualMinutes: 100,
    onSiteMinutes: 130,
  });

  report = await getTrainingReport();
  assert.equal(report.samples, 2);
  assert.equal(report.blind.samples, 1);
  assert.equal(report.dimensionsFrom, 'blind');
  const grease = report.dimensions.find((d) => d.dimension === 'grease');
  assert.equal(grease?.samples, 1, 'the anchored sample is left out');
  assert.equal(grease?.bias, 70 - 21, 'model 70 against the person’s level 2');
  assert.equal(report.timeBasis, 'door-to-door');
  assert.equal(report.timeSamples, 1);
  assert.equal(report.timeBias, 30 - 130, 'predicted 30 against 130 door to door, not the 100 of task time');
});
