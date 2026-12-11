import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FRIDGE_LIMITS, coerceFridge, fridgeCounts, fridgeTotal } from '../lib/vision/fridge';
import { coerceObservations, heuristicAnalyzer, visionLlmAnalyzer } from '../lib/vision/analyzer';
import { buildAnalysis } from '../lib/vision/estimate';
import { EMPTY_SOIL, type RawRoomObservation } from '../lib/vision/types';

/**
 * What is inside an open fridge, counted by the model and kept beside the
 * quote — never in it — until timed jobs show the count explains the minutes
 * (lib/vision/fridge.ts).
 */

delete process.env.DATABASE_URL;

/** A JPEG that is only headers: the analyzers here never decode a pixel. */
function jpeg(width: number, height: number): string {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof0 = [
    0xff, 0xc0, 0x00, 0x11, 0x08,
    height >> 8, height & 0xff, width >> 8, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ];
  return `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, ...app0, ...sof0, 0xff, 0xd9]).toString('base64')}`;
}

test('a count is a list of shelf numbers, or it is nothing', () => {
  assert.deepEqual(coerceFridge({ shelves: [4, 6, 3], door: 5, confidence: 0.7 }), { shelves: [4, 6, 3], door: 5, confidence: 0.7 });
  // An empty fridge is a finding, not a missing one: it is the fast clean.
  assert.deepEqual(coerceFridge({ shelves: [0, 0, 0] }), { shelves: [0, 0, 0], confidence: 0.5 });
  // Numbers written as text are numbers; halves round.
  assert.deepEqual(coerceFridge({ shelves: ['4', 2.6], door: '3', confidence: 3 }), { shelves: [4, 3], door: 3, confidence: 1 });

  assert.equal(coerceFridge(undefined), undefined, 'no fridge seen open');
  assert.equal(coerceFridge({}), undefined);
  assert.equal(coerceFridge({ shelves: [] }), undefined);
  assert.equal(coerceFridge({ shelves: 12 }), undefined, 'a total is not a list of shelves');
  assert.equal(coerceFridge([4, 6]), undefined);
  assert.equal(coerceFridge({ shelves: [4, -1, 3] }), undefined, 'one shelf that is not a count spoils the list');
  assert.equal(coerceFridge({ shelves: [4, 'some', 3] }), undefined);
  assert.equal(coerceFridge({ shelves: [4, null, 3] }), undefined);
  assert.equal(
    coerceFridge({ shelves: Array.from({ length: FRIDGE_LIMITS.shelves + 1 }, () => 1) }),
    undefined,
    'more shelves than a fridge has: the model was counting something else',
  );

  // A ceiling, as for tidying: one wild number must not read as data.
  assert.deepEqual(coerceFridge({ shelves: [400] })?.shelves, [FRIDGE_LIMITS.perShelf]);
  // A door that is not a number loses the door, not the shelves.
  assert.deepEqual(coerceFridge({ shelves: [2], door: 'lots' }), { shelves: [2], confidence: 0.5 });
});

test('totals add the door, and every fridge in an analysis is found', () => {
  assert.equal(fridgeTotal({ shelves: [4, 6, 3], door: 5, confidence: 0.7 }), 18);
  assert.equal(fridgeTotal({ shelves: [4, 6, 3], confidence: 0.7 }), 13);
  const rooms = [
    { fridge: { shelves: [1], confidence: 0.5 } },
    {},
    { fridge: { shelves: [2, 2], door: 1, confidence: 0.9 } },
  ] as unknown as RawRoomObservation[];
  assert.deepEqual(fridgeCounts(rooms).map(fridgeTotal), [1, 5]);
  assert.deepEqual(fridgeCounts(undefined), []);
});

test('the gate keeps the count with the room it was seen in', () => {
  const { rooms } = coerceObservations({
    rooms: [
      { type: 'kitchen', soil: {}, fridge: { shelves: [3, 5], door: 4, confidence: 0.6 } },
      { type: 'bathroom', soil: {} },
      { type: 'kitchen', soil: {}, fridge: { shelves: 'full' } },
    ],
  });
  assert.deepEqual(rooms[0].fridge, { shelves: [3, 5], door: 4, confidence: 0.6 });
  assert.equal(rooms[1].fridge, undefined);
  assert.equal(rooms[2].fridge, undefined, 'a word is not a count');
});

test('the count is asked for only when the fridge is open, and changes no minute and no price', async () => {
  const realFetch = globalThis.fetch;
  const saved = { key: process.env.OPENAI_API_KEY, model: process.env.OPENAI_VISION_MODEL };
  const realWarn = console.warn;
  let sent: any;
  process.env.OPENAI_API_KEY = 'sk-test';
  process.env.OPENAI_VISION_MODEL = 'gpt-4o-2024-08-06';
  console.warn = () => {};
  const kitchen = {
    type: 'kitchen',
    confidence: 0.8,
    objects: [{ name: 'refrigerator', count: 1, confidence: 0.9 }],
    soil: { grease: 40 },
  };
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    sent = JSON.parse(String(init?.body));
    const content = JSON.stringify({ rooms: [{ ...kitchen, fridge: { shelves: [4, 6, 3], door: 5, confidence: 0.7 } }] });
    return new Response(JSON.stringify({ model: 'gpt-4o-2024-08-06', choices: [{ message: { content } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const out = await visionLlmAnalyzer.analyze({
      frames: [jpeg(512, 384), jpeg(512, 384)],
      captions: ['[kitchen-1] kitchen — Vista general (Cocina)', '[kitchen-1] kitchen — Dentro de la nevera (Cocina)'],
      serviceSlug: 'deep-cleaning',
    });

    const system = String(sent.messages[0].content);
    assert.match(system, /If a frame shows a fridge OPEN/);
    assert.match(system, /If no frame shows the fridge open, leave "fridge" out/);
    assert.match(system, /Do NOT estimate time or price/, 'the model still counts and never prices');
    assert.deepEqual(out.rooms[0].fridge, { shelves: [4, 6, 3], door: 5, confidence: 0.7 });

    const options = { serviceSlug: 'deep-cleaning', source: 'vision-llm' as const, provenance: out.provenance };
    const withCount = buildAnalysis(out.rooms, options);
    const without = buildAnalysis(
      out.rooms.map(({ fridge: _fridge, ...room }) => room),
      options,
    );
    assert.equal(withCount.totalMinutes, without.totalMinutes, 'a full fridge costs what it cost before');
    assert.deepEqual(withCount.rooms, without.rooms);
    assert.ok(!JSON.stringify(withCount.rooms).includes('"fridge"'), 'not in the priced rooms');
    assert.deepEqual(fridgeCounts(withCount.observations).map(fridgeTotal), [18], 'kept with what the model said');
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    if (saved.key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = saved.key;
    if (saved.model === undefined) delete process.env.OPENAI_VISION_MODEL;
    else process.env.OPENAI_VISION_MODEL = saved.model;
  }
});

test('the browser never receives the count; the stored quote keeps it', async () => {
  delete process.env.OPENAI_API_KEY;
  const { POST } = await import('../app/api/vision/analyze/route');
  const { getVisionAnalysis } = await import('../lib/data');

  const original = heuristicAnalyzer.analyze;
  (heuristicAnalyzer as { analyze: typeof original }).analyze = async (input) => {
    const out = await original(input);
    out.rooms[0] = { ...out.rooms[0], fridge: { shelves: [2, 7], door: 3, confidence: 0.6 } };
    return out;
  };
  try {
    const res = await POST(
      new Request('http://localhost/api/vision/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ frames: [jpeg(512, 384), jpeg(512, 384), jpeg(512, 384), jpeg(512, 384)], serviceSlug: 'deep-cleaning' }),
      }),
    );
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.ok(!text.includes('"fridge"'), 'not in the network tab');

    const stored = await getVisionAnalysis((JSON.parse(text) as { id: string }).id);
    assert.deepEqual(fridgeCounts(stored?.analysis.observations).map(fridgeTotal), [12]);
  } finally {
    (heuristicAnalyzer as { analyze: typeof original }).analyze = original;
  }
});

test('nothing that prices reads the fridge count', () => {
  // The count may only be produced (the gate), defined, and shown beside the
  // measured time. Reading it anywhere else — the estimator, the plan, the
  // price — is the decision this test exists to make visible.
  const allowed = new Set([
    'lib/vision/analyzer.ts',
    'lib/vision/fridge.ts',
    'lib/vision/types.ts',
    'app/admin/(dash)/timings/page.tsx',
  ]);
  const readers: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(name) && /\.fridge\b|\/fridge['"]/.test(readFileSync(path, 'utf8'))) readers.push(path);
    }
  };
  for (const root of ['lib', 'app', 'components']) walk(root);
  assert.deepEqual(readers.filter((p) => !allowed.has(p)), []);
});

test('a room nobody counted is priced exactly as before', () => {
  const plain: RawRoomObservation = { type: 'kitchen', confidence: 0.8, objects: [], soil: { ...EMPTY_SOIL, grease: 30 } };
  const a = buildAnalysis([plain], { serviceSlug: 'house-cleaning', source: 'heuristic' });
  const b = buildAnalysis([{ ...plain, fridge: { shelves: [20, 20, 20], door: 30, confidence: 1 } }], {
    serviceSlug: 'house-cleaning',
    source: 'heuristic',
  });
  assert.equal(a.totalMinutes, b.totalMinutes);
});
