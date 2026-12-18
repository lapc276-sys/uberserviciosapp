import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Segment, Session } from '../lib/activity/store';
import { DISHES, DISHES_RULE, DISHES_TASK, TIDY_SECONDS } from '../lib/vision/tidying';
import { visionLlmAnalyzer } from '../lib/vision/analyzer';
import { scoutRoom } from '../lib/vision/scout';
import { questionsForRoom } from '../lib/vision/upsell';
import { parseYesNo, wantsToContinue } from '../lib/capture/conversation';
import { DISHES_UNPRICED, jobRooms, timedDishes } from '../lib/workers/job';
import { parseJobVoice } from '../lib/workers/voice';
import { findObject } from '../lib/workers/objects';
import { observationsFrom, outsideRoomPrediction } from '../lib/workers/pace';
import { EMPTY_SOIL, type RoomAnalysis } from '../lib/vision/types';
import type { QuoteRow } from '../lib/outcomes/quote';

/**
 * The dishes: counted piece by piece by one rule, timed on their own as
 * «Platos», and — when nobody said yes to them — kept out of the room's
 * minutes and out of the judgement on the quote.
 *
 * A miscount does not throw. It turns into fourteen minutes charged to a
 * kitchen that went exactly as predicted, or a quote called long because
 * somebody washed a sink nobody paid for.
 */

delete process.env.DATABASE_URL;

// ── One rule, both looks ─────────────────────────────────────────────────────

/** A JPEG that is only headers: nothing here decodes a pixel. */
function jpeg(): string {
  const bytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x80, 0x02, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

/** The system prompt each look sends, with OpenAI faked. */
async function systemPromptOf(look: () => Promise<unknown>, reply: object): Promise<string> {
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  const savedKey = process.env.OPENAI_API_KEY;
  let sent: { messages: { role: string; content: unknown }[] } | null = null;
  process.env.OPENAI_API_KEY = 'sk-test';
  console.warn = () => {};
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    sent = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ model: 'gpt-4o', choices: [{ message: { content: JSON.stringify(reply) } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    await look();
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  }
  const system = sent!.messages.find((m) => m.role === 'system');
  return String(system?.content ?? '');
}

test('the quick look and the final look count dishes by the same written rule', async () => {
  const final = await systemPromptOf(
    () => visionLlmAnalyzer.analyze({ frames: [jpeg()], serviceSlug: 'house-cleaning' }),
    { rooms: [{ type: 'kitchen', confidence: 0.8, objects: [], soil: {} }] },
  );
  const quick = await systemPromptOf(() => scoutRoom([jpeg()], 'kitchen'), { scene: 'kitchen', sceneConfidence: 0.9, objects: [] });

  for (const [name, prompt] of [
    ['final', final],
    ['quick', quick],
  ] as const) {
    assert.ok(prompt.includes(DISHES_RULE), `${name}: the shared rule is missing`);
    // Counted once: the pots are washed, not also moved and charged for it.
    assert.match(prompt, /toClear[^\n]*not[^\n]*dishes/i, `${name}: toClear must leave the dishes out`);
    // The old anchor is gone: a rule, not a number to aim at.
    assert.ok(!/20 to 40/.test(prompt), `${name}: the old anchor is still there`);
  }
  // Lids and straws are pieces of their own; the drying rack is not counted.
  assert.match(DISHES_RULE, /lid/);
  assert.match(DISHES_RULE, /straw/);
  assert.match(DISHES_RULE, /drying rack/);
});

test('the customer hears the same unit the model counted, and cannot answer for themselves', () => {
  const kitchen = (lang: 'es' | 'en') =>
    questionsForRoom('kitchen', [], { ...EMPTY_SOIL }, { tidying: { toClear: 0, elsewhere: 0, dishes: 30 }, lang }).find(
      (q) => q.kind === 'dishes',
    )!;
  assert.match(kitchen('es').prompt, /30 piezas/);
  assert.match(kitchen('en').prompt, /30 pieces/);
  for (const lang of ['es', 'en'] as const) {
    assert.equal(parseYesNo(kitchen(lang).prompt), null, kitchen(lang).prompt);
    assert.equal(wantsToContinue(kitchen(lang).prompt), false, kitchen(lang).prompt);
  }
});

// ── «Platos» on the timer ────────────────────────────────────────────────────

function room(type: RoomAnalysis['type'], minutes: number, over: Partial<RoomAnalysis> = {}): RoomAnalysis {
  return {
    type,
    label: type,
    confidence: 0.8,
    objects: [],
    soil: { ...EMPTY_SOIL },
    condition: 'fair',
    estimatedMinutes: minutes,
    ...over,
  } as RoomAnalysis;
}

const sink = (dishes: number) => ({ toClear: 0, elsewhere: 0, dishes });

test('where the model counted dishes there is a «Platos» button, timed against those pieces', () => {
  const analysis = {
    rooms: [
      room('kitchen', 40, { tidying: sink(24), objects: [{ name: 'dishwasher', count: 1, confidence: 0.9 }] }),
      room('bathroom', 20, { tidying: sink(0) }),
      room('bedroom', 15),
    ],
  };

  // Nobody said yes: the button says so, and the room's own minutes are untouched.
  const [kitchen, bathroom, bedroom] = jobRooms(analysis, 'house-cleaning');
  const dishes = kitchen.extras.find((e) => e.taskKey === DISHES)!;
  assert.deepEqual(dishes, {
    taskKey: DISHES,
    depth: 'surface',
    label: DISHES_UNPRICED,
    predictedMinutes: Math.round(((24 * TIDY_SECONDS.dish) / 60) * 10) / 10,
    count: 24,
  });
  assert.equal(kitchen.predictedMinutes, 40);
  // Hands-free can say it too.
  assert.ok(kitchen.tasks.some((t) => t.taskKey === DISHES));
  // No count, no button: nothing to time against.
  assert.equal(bathroom.extras.length, 0);
  assert.equal(bedroom.extras.length, 0);

  // A yes: the crew's own sentence, inside the room's prediction.
  const yes = jobRooms({ ...analysis, depthChoices: { 'kitchen:dishes': 'deep' } }, 'house-cleaning')[0];
  const sold = yes.extras.find((e) => e.taskKey === DISHES)!;
  assert.equal(sold.depth, 'deep');
  assert.equal(sold.label, DISHES_TASK);
});

test('"platos" starts the dishes; "lavaplatos" is still the dishwasher, and "termino" stops either', () => {
  const rooms = jobRooms(
    {
      rooms: [
        room('kitchen', 40, { tidying: sink(24), objects: [{ name: 'dishwasher', count: 1, confidence: 0.9 }] }),
        room('bathroom', 20),
      ],
    },
    'deep-cleaning',
  );
  const say = (text: string, current?: string) => parseJobVoice(text, rooms, current ? { roomKey: current } : null);

  assert.deepEqual(say('platos'), { kind: 'room', roomKey: 'kitchen-1', taskKey: DISHES, label: `${DISHES_UNPRICED} · Cocina` });
  assert.equal((say('voy a lavar los trastes') as { taskKey?: string }).taskKey, DISHES);
  // From the bathroom too: the dishes are where the model counted them.
  assert.equal((say('platos', 'bathroom-1') as { roomKey?: string }).roomKey, 'kitchen-1');

  // "lavaplatos" contains "platos" and is another machine, one word or two.
  assert.equal(findObject('lavaplatos'), 'dishwasher');
  assert.equal(findObject('lava platos'), 'dishwasher');
  assert.equal(findObject('lavavajillas'), 'dishwasher');
  assert.equal((say('lavaplatos') as { taskKey?: string }).taskKey, 'dishwasher');

  assert.deepEqual(say('termino los platos'), { kind: 'pause' });

  // A job where nobody counted dishes has nothing to start.
  const none = jobRooms({ rooms: [room('kitchen', 40)] }, 'house-cleaning');
  assert.equal(parseJobVoice('platos', none).kind, 'unknown');
});

// ── Outside the price, outside the room ──────────────────────────────────────

const at = (minute: number) => new Date(Date.UTC(2026, 11, 18, 14, minute)).toISOString();

function seg(over: Partial<Segment> & { from: number; to?: number }): Segment {
  const { from, to, ...rest } = over;
  return {
    id: `sg_${from}_${rest.taskKey ?? 'room'}`,
    roomType: 'kitchen',
    roomKey: 'kitchen-1',
    startedAt: at(from),
    endedAt: to === undefined ? undefined : at(to),
    minutes: to === undefined ? undefined : to - from,
    ...rest,
  };
}

/** Arrived at 0, kitchen 5→45 (predicted 40), then 14 minutes of dishes, left at `door`. */
function kitchenJob(dishDepth: 'surface' | 'deep', door = 70, extra: Partial<Session> = {}): Session {
  return {
    id: `as_${dishDepth}_${door}`,
    loggedBy: 'luis@example.com',
    workerId: 'luis',
    analysisId: 'vis_q1',
    source: 'field',
    crewSize: 1,
    startedAt: at(0),
    endedAt: at(door),
    segments: [
      seg({ from: 5, to: 45, predictedMinutes: 40 }),
      seg({ from: 45, to: 59, taskKey: DISHES, depth: dishDepth, predictedMinutes: 16 }),
    ],
    quality: [],
    ...extra,
  };
}

test('dishes nobody said yes to are learned from on their own and kept out of the room', () => {
  assert.equal(outsideRoomPrediction({ taskKey: DISHES, depth: 'surface' }), true);
  assert.equal(outsideRoomPrediction({ taskKey: DISHES, depth: 'deep' }), false);
  assert.equal(outsideRoomPrediction({ taskKey: 'oven', depth: 'surface' }), false, 'a wiped oven is inside its room');

  const unpriced = observationsFrom([kitchenJob('surface')]);
  // The kitchen went exactly as predicted; the sink nobody paid for does not say otherwise.
  assert.deepEqual(unpriced.rooms.map((r) => [r.roomKey, r.actualMinutes, r.ratio]), [['kitchen-1', 40, 1]]);
  // And the dishes still teach what a piece takes: 14 minutes against 16.
  assert.deepEqual(unpriced.tasks.map((t) => [t.taskKey, t.actualMinutes, t.predictedMinutes]), [[DISHES, 14, 16]]);

  // Sold, they are part of the kitchen, as its prediction already was.
  const sold = observationsFrom([kitchenJob('deep')]);
  assert.equal(sold.rooms[0].actualMinutes, 54);
  assert.equal(sold.tasks[0].taskKey, DISHES);
});

test('a dishes segment marked wrong or still running spoils neither its room nor its own number', () => {
  const struck = kitchenJob('surface');
  struck.segments[1].excluded = true;
  const { rooms, tasks } = observationsFrom([struck]);
  assert.equal(rooms.length, 1, 'the kitchen itself was fine');
  assert.equal(tasks.length, 0, 'the dishes have no time');
  assert.deepEqual(timedDishes(struck, jobRooms({ rooms: [room('kitchen', 40, { tidying: sink(24) })] }, 'house-cleaning')), []);

  const running = kitchenJob('surface');
  running.segments[1] = seg({ from: 45, taskKey: DISHES, depth: 'surface', predictedMinutes: 16 });
  assert.equal(observationsFrom([running]).tasks.length, 0);
});

test('the admin sees seconds per piece: the timed dishes against what the model counted', () => {
  const rooms = jobRooms({ rooms: [room('kitchen', 40, { tidying: sink(24) })] }, 'house-cleaning');
  assert.deepEqual(timedDishes(kitchenJob('surface'), rooms), [
    { roomKey: 'kitchen-1', label: 'Cocina', pieces: 24, seconds: 14 * 60 },
  ]);
  // 14 minutes for 24 pieces is 35 s a piece, against the 40 the price assumes.
  assert.equal(Math.round((14 * 60) / 24), 35);

  // Washed in two goes, it is one sink.
  const twoGoes = kitchenJob('surface');
  twoGoes.segments.push(seg({ from: 62, to: 66, taskKey: DISHES, depth: 'surface', predictedMinutes: 16 }));
  assert.equal(timedDishes(twoGoes, rooms)[0].seconds, 18 * 60);
});

test('a quote is judged on the work it quoted: unpriced dishes come out of the visit', async () => {
  const { buildOutcome } = await import('../lib/outcomes/quote');
  const quote: QuoteRow = {
    id: 'vis_q1',
    createdAt: '2026-12-18T13:00:00.000Z',
    serviceSlug: 'house-cleaning',
    city: 'Brooklyn',
    predictedMinutes: 56,
    confidence: 1,
    source: 'vision-llm',
    quoteLow: 80,
    quoteHigh: 90,
    booking: null,
  };

  // 70 door to door, 14 of them on dishes nobody asked for: 56, as quoted.
  const unpriced = buildOutcome(quote, [kitchenJob('surface')], []).duration;
  assert.equal(unpriced.measuredMinutes, 56);
  assert.equal(unpriced.status, 'within');

  // Sold dishes were in the quote, so their minutes stay.
  assert.equal(buildOutcome({ ...quote, predictedMinutes: 70 }, [kitchenJob('deep')], []).duration.measuredMinutes, 70);

  // Closed late, the rooms stand in, minus the same dishes.
  const late = buildOutcome(quote, [kitchenJob('surface', 1200, { closedLate: true })], []).duration;
  assert.equal(late.measuredMinutes, 40);
  assert.equal(late.basis, 'rooms');
});
