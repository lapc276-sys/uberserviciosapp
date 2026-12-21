import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OBJECT_TIME_COST } from '../lib/vision/model';
import { coerceScout } from '../lib/vision/scout';
import { MAX_TAGS_PER_FRAME, TAG_AT_CONFIDENCE, seenTags, tagLabel } from '../lib/vision/tags';
import { GUIDE_AT_CONFIDENCE } from '../lib/capture/guide';
import type { ObjectCondition } from '../lib/vision/remarks';
import type { SeenObject } from '../lib/vision/scout';

/**
 * The labels on a room's sweep — "Campana · grasa", "Fregadero · 24 piezas" —
 * drawn where the first look saw each thing (lib/vision/tags.ts).
 *
 * What can go wrong does not throw: a label on something the walkthrough
 * would never ask about, a minute count that reads as a second price, a
 * place the model made up that pins a label to the wrong cupboard.
 */

delete process.env.DATABASE_URL;

const placed = (name: string, frame: number, x: number, y: number, confidence = 0.9): SeenObject => ({
  name,
  count: 1,
  confidence,
  frame,
  x,
  y,
});

test('everything in the catalogue can be labelled, in both languages', () => {
  // The look recognises ninety-odd things; the remark only names forty out
  // loud. A label is not said, so nothing it recognises goes unlabelled.
  const missing: string[] = [];
  for (const name of Object.keys(OBJECT_TIME_COST)) {
    for (const lang of ['es', 'en'] as const) {
      const label = tagLabel(name, 'kitchen', lang);
      if (!label) missing.push(`${name} (${lang})`);
      else assert.equal(label[0], label[0].toUpperCase(), label);
    }
  }
  assert.deepEqual(missing, []);
  // From the remark's own nouns, without their article; the room still decides.
  assert.equal(tagLabel('range hood', 'kitchen', 'es'), 'Campana');
  assert.equal(tagLabel('sink', 'bathroom', 'es'), 'Lavamanos');
  assert.equal(tagLabel('sink', 'kitchen', 'es'), 'Fregadero');
  assert.equal(tagLabel('oven', 'kitchen', 'en'), 'Oven');
  assert.equal(tagLabel('air fryer', 'kitchen', 'es'), 'Freidora de aire');
  assert.equal(tagLabel('a brand new sub-zero', 'kitchen', 'es'), null);
});

test('a label is never a price, a time or a brand: only words from the tables', () => {
  for (const name of Object.keys(OBJECT_TIME_COST)) {
    for (const lang of ['es', 'en'] as const) {
      const label = tagLabel(name, 'kitchen', lang)!;
      assert.ok(!/\d|\$|min\b/.test(label), label);
    }
  }
  // The detail is a dirt word or the pieces in the sink — never minutes.
  const tags = seenTags(
    [placed('stove', 1, 0.5, 0.5), placed('sink', 2, 0.3, 0.6)],
    [{ name: 'stove', dirt: 3, issue: 'grease', confidence: 0.9 }],
    { toClear: 0, elsewhere: 0, dishes: 24 },
    'kitchen',
    'es',
  );
  assert.deepEqual(
    tags.map((t) => [t.label, t.detail]),
    [
      ['Estufa', 'grasa'],
      ['Fregadero', '24 piezas'],
    ],
  );
});

test('only what could be asked about, pinned only where it was seen', () => {
  // The same bar as guidance: below it the walkthrough would not send anyone there.
  assert.equal(TAG_AT_CONFIDENCE, GUIDE_AT_CONFIDENCE);
  const tags = seenTags(
    [
      placed('oven', 1, 0.4, 0.6),
      placed('microwave', 1, 0.7, 0.3, TAG_AT_CONFIDENCE - 0.05),
      { name: 'toilet', count: 1, confidence: 0.9, frame: 2 },
      { name: 'mirror', count: 1, confidence: 0.9 },
    ],
    [],
    undefined,
    'kitchen',
    'es',
  );
  // The microwave is below the bar: no label at all. The toilet (half a
  // place) and the mirror (none) still name what was seen, on the room's
  // card, but nothing pins them on a photo.
  assert.deepEqual(
    tags.map((t) => [t.name, t.frame ?? null, t.x ?? null, t.y ?? null]),
    [
      ['oven', 1, 0.4, 0.6],
      ['toilet', null, null, null],
      ['mirror', null, null, null],
    ],
  );
});

test('labels piled on one point are not pinned, but still name what was seen', () => {
  // GPT-4o, asked where things are (21 dec 2026), put every one in the middle
  // of its frame, and copied the example's numbers when the prompt had some.
  // A sweep with every label on the same spot tells the person nothing.
  const middle = seenTags(
    [placed('oven', 1, 0.5, 0.5), placed('stove', 2, 0.5, 0.5), placed('sink', 3, 0.5, 0.5)],
    [],
    undefined,
    'kitchen',
    'es',
  );
  assert.deepEqual(middle, [
    { name: 'oven', label: 'Horno' },
    { name: 'stove', label: 'Estufa' },
    { name: 'sink', label: 'Fregadero' },
  ]);
  // Places that differ are believed — gpt-6.3-astra put the burners, the oven
  // door and the drawer where they are.
  const spread = seenTags(
    [placed('stove', 1, 0.5, 0.3), placed('oven', 1, 0.5, 0.72), placed('drawer', 1, 0.49, 0.93)],
    [],
    undefined,
    'kitchen',
    'es',
  );
  assert.ok(spread.every((t) => t.frame === 1 && t.x !== undefined && t.y !== undefined));
});

test('a little dust is not worth a word on somebody’s things', () => {
  const conditions: ObjectCondition[] = [
    { name: 'oven', dirt: 1, issue: 'dust', confidence: 0.9 },
    { name: 'stove', dirt: 2, issue: 'grease', confidence: 0.9 },
    { name: 'refrigerator', dirt: 3, confidence: 0.9 },
  ];
  const tags = seenTags(
    [placed('oven', 1, 0.2, 0.5), placed('stove', 1, 0.5, 0.5), placed('refrigerator', 1, 0.8, 0.5)],
    conditions,
    undefined,
    'kitchen',
    'es',
  );
  // Heaviest work first: the oven, the fridge, then the stove.
  assert.deepEqual(
    tags.map((t) => [t.label, t.detail ?? null]),
    [
      ['Horno', null],
      // Dirty, but the model did not say with what: nothing invented.
      ['Nevera', null],
      ['Estufa', 'grasa'],
    ],
  );
});

test('one thing named twice is one label, at its surer place; a crowded frame keeps the heaviest work', () => {
  const twice = seenTags(
    [placed('fridge', 1, 0.2, 0.5, 0.6), placed('refrigerator', 3, 0.8, 0.4, 0.9)],
    [],
    undefined,
    'kitchen',
    'en',
  );
  assert.deepEqual(twice.map((t) => [t.label, t.frame]), [['Fridge', 3]]);

  // Ten things in one frame: a page of stickers. The oven is pinned; the
  // spice rack is not, but the room's card still knows it was there.
  const crowd = [
    'oven', 'stove', 'range hood', 'refrigerator', 'dishwasher', 'microwave', 'sink',
    'spice rack', 'knife block', 'utensil holder',
  ].map((name, i) => placed(name, 1, (i + 1) / 11, 0.5));
  const all = seenTags(crowd, [], undefined, 'kitchen', 'es');
  assert.equal(all.length, crowd.length);
  const pinned = all.filter((t) => t.frame !== undefined);
  assert.equal(pinned.length, MAX_TAGS_PER_FRAME);
  assert.ok(pinned.some((t) => t.name === 'oven'));
  assert.ok(!pinned.some((t) => t.name === 'spice rack'));
  assert.ok(all.some((t) => t.name === 'spice rack' && t.x === undefined && t.y === undefined));

  // Two readings on the very same point: the heavier work keeps it.
  const stacked = seenTags(
    [placed('sink', 1, 0.3, 0.6), placed('oven', 1, 0.3, 0.6), placed('stove', 1, 0.7, 0.2)],
    [],
    undefined,
    'kitchen',
    'es',
  );
  assert.deepEqual(
    stacked.map((t) => [t.name, t.frame !== undefined]),
    [
      ['oven', true],
      ['stove', true],
      ['sink', false],
    ],
  );
});

test('a place is both coordinates, inside the frame, in a frame that was sent', () => {
  const { objects } = coerceScout(
    {
      scene: 'kitchen',
      sceneConfidence: 0.9,
      objects: [
        { name: 'oven', count: 1, confidence: 0.9, frame: 2, x: 0.25, y: 0.756789 },
        { name: 'stove', count: 1, confidence: 0.9, frame: 2, x: 0.5 },
        { name: 'sink', count: 1, confidence: 0.9, frame: 2, x: 1.4, y: 0.5 },
        { name: 'microwave', count: 1, confidence: 0.9, x: 0.5, y: 0.5 },
        { name: 'refrigerator', count: 1, confidence: 0.9, frame: 9, x: 0.5, y: 0.5 },
        { name: 'dishwasher', count: 1, confidence: 0.9, frame: 1, x: '0.5', y: 0.5 },
      ],
    },
    6,
  );
  const at = Object.fromEntries(objects.map((o) => [o.name, o.x === undefined ? null : [o.x, o.y]]));
  assert.deepEqual(at, {
    oven: [0.25, 0.757],
    stove: null,
    sink: null,
    microwave: null,
    refrigerator: null,
    dishwasher: null,
  });
});

/** A JPEG that is only headers: nothing here decodes a pixel. */
function jpeg(): string {
  const bytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x80, 0x02, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

test('the room’s look comes back with its labels, and the model is asked where things are', async () => {
  const { POST } = await import('../app/api/vision/scout/route');
  const realFetch = globalThis.fetch;
  const savedKey = process.env.OPENAI_API_KEY;
  let asked = '';
  process.env.OPENAI_API_KEY = 'sk-test';
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body));
    asked = String(body.messages.find((m: { role: string }) => m.role === 'system')?.content ?? '');
    const reply = {
      scene: 'kitchen',
      sceneConfidence: 0.9,
      objects: [
        { name: 'range hood', count: 1, confidence: 0.9, frame: 3, x: 0.5, y: 0.3, dirt: 3, issue: 'grease' },
        { name: 'sink', count: 1, confidence: 0.9, frame: 1, x: 0.2, y: 0.6, dirt: 0 },
        { name: 'oven', count: 1, confidence: 0.9, frame: 3, dirt: 2, issue: 'grease' },
      ],
      clutter: 10,
      tidying: { toClear: 0, elsewhere: 0, dishes: 24 },
    };
    return new Response(JSON.stringify({ model: 'gpt-4o', choices: [{ message: { content: JSON.stringify(reply) } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const res = await POST(
      new Request('http://localhost/api/vision/scout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.77' },
        body: JSON.stringify({ frames: [jpeg(), jpeg(), jpeg()], roomType: 'kitchen', serviceSlug: 'house-cleaning', lang: 'es' }),
      }),
    );
    const data = await res.json();
    // Heaviest work first. The oven was not placed: it is named, for the
    // room's card, and pinned nowhere.
    assert.deepEqual(data.tags, [
      { name: 'oven', label: 'Horno', detail: 'grasa' },
      { name: 'range hood', label: 'Campana', detail: 'grasa', frame: 3, x: 0.5, y: 0.3 },
      { name: 'sink', label: 'Fregadero', detail: '24 piezas', frame: 1, x: 0.2, y: 0.6 },
    ]);
    assert.ok(data.objects.some((o: { name: string }) => o.name === 'oven'));
    assert.match(asked, /"x"/);
    assert.match(asked, /"y"/);
  } finally {
    globalThis.fetch = realFetch;
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  }
});
