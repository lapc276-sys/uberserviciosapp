import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REASONING_HEADROOM_TOKENS, modelFamily, samplingFor } from '../lib/vision/models';
import { visionLlmAnalyzer } from '../lib/vision/analyzer';
import { scoutRoom } from '../lib/vision/scout';
import { shortHash } from '../lib/vision/provenance';

/**
 * Two families of OpenAI model, asked two ways (lib/vision/models.ts). GPT-4o
 * must be asked exactly as before — same request, same engine version — and
 * gpt-6.3-astra the only way it answers at all.
 */

/** A JPEG that is only headers: nothing here decodes a pixel. */
function jpeg(): string {
  const bytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x80, 0x02, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

/**
 * Runs `fn` with OpenAI faked, the given OPENAI_VISION_MODEL (and
 * OPENAI_SCOUT_MODEL, unset unless given), and every request body kept.
 */
async function withModel<T>(
  model: string | undefined,
  reply: object,
  fn: () => Promise<T>,
  scout?: string,
): Promise<{ out: T; sent: any[] }> {
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  const saved = { key: process.env.OPENAI_API_KEY, model: process.env.OPENAI_VISION_MODEL, scout: process.env.OPENAI_SCOUT_MODEL };
  const sent: any[] = [];
  process.env.OPENAI_API_KEY = 'sk-test';
  if (model === undefined) delete process.env.OPENAI_VISION_MODEL;
  else process.env.OPENAI_VISION_MODEL = model;
  if (scout === undefined) delete process.env.OPENAI_SCOUT_MODEL;
  else process.env.OPENAI_SCOUT_MODEL = scout;
  console.warn = () => {};
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ model: model || 'gpt-4o', choices: [{ message: { content: JSON.stringify(reply) } }] }), {
      status: 200,
    });
  }) as typeof fetch;
  try {
    return { out: await fn(), sent };
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    if (saved.key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = saved.key;
    if (saved.model === undefined) delete process.env.OPENAI_VISION_MODEL;
    else process.env.OPENAI_VISION_MODEL = saved.model;
    if (saved.scout === undefined) delete process.env.OPENAI_SCOUT_MODEL;
    else process.env.OPENAI_SCOUT_MODEL = saved.scout;
  }
}

const ROOMS = { rooms: [{ type: 'kitchen', confidence: 0.8, objects: [], soil: { grease: 30 } }] };
const SCENE = { scene: 'kitchen', confidence: 0.9, objects: [] };

test('GPT-4o and its relatives are classic; Astra and the other new models are asked the new way', () => {
  for (const name of ['gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4.1-mini', 'chatgpt-4o-latest', ' GPT-4o ']) {
    assert.equal(modelFamily(name), 'classic', name);
  }
  for (const name of ['gpt-6.3-astra', 'gpt-6-astra', 'gpt-6.2-astra-healthcare', 'gpt-5', 'o3', 'o4-mini']) {
    assert.equal(modelFamily(name), 'reasoning', name);
  }

  assert.deepEqual(samplingFor('gpt-4o', { temperature: 0.2, maxTokens: 3000 }), {
    request: { temperature: 0.2, max_tokens: 3000 },
    config: { temperature: 0.2, maxTokens: 3000 },
  });
  assert.deepEqual(samplingFor('gpt-6.3-astra', { temperature: 0.2, maxTokens: 3000 }), {
    request: { max_completion_tokens: 3000 + REASONING_HEADROOM_TOKENS },
    config: { temperature: 'default', maxCompletionTokens: 3000 + REASONING_HEADROOM_TOKENS },
  });
});

test('GPT-4o is asked exactly as before, and its quotes keep the same engine version', async () => {
  const { out, sent } = await withModel('gpt-4o', ROOMS, () =>
    visionLlmAnalyzer.analyze({ frames: [jpeg()], serviceSlug: 'house-cleaning' }),
  );
  assert.equal(sent[0].temperature, 0.2);
  assert.equal(sent[0].max_tokens, 3000);
  assert.equal('max_completion_tokens' in sent[0], false);
  // The config, and so the hash every quote carries, is what it was before
  // models.ts existed.
  const before = { temperature: 0.2, maxTokens: 3000, detail: 'low', responseFormat: 'json_object' };
  assert.deepEqual(out.provenance?.config, before);
  assert.equal(out.provenance?.configHash, shortHash(before));
  assert.equal(out.rooms.length, 1);
});

test('gpt-6.3-astra gets no temperature, the new limit, and room to think — and the record says so', async () => {
  const { out, sent } = await withModel('gpt-6.3-astra', ROOMS, () =>
    visionLlmAnalyzer.analyze({ frames: [jpeg()], serviceSlug: 'house-cleaning' }),
  );
  assert.equal('temperature' in sent[0], false, 'Astra refuses anything but its default');
  assert.equal('max_tokens' in sent[0], false, 'Astra refuses the old name');
  assert.equal(sent[0].max_completion_tokens, 3000 + REASONING_HEADROOM_TOKENS);
  assert.deepEqual(sent[0].response_format, { type: 'json_object' });
  assert.equal(out.provenance?.config?.temperature, 'default', 'no 0.2 recorded that nobody sent');
  assert.equal(out.provenance?.model, 'gpt-6.3-astra');
  assert.equal(out.rooms.length, 1);
});

test('the room scan follows the same model, asked the same way', async () => {
  const classic = await withModel('gpt-4o', SCENE, () => scoutRoom([jpeg()], 'kitchen'));
  assert.equal(classic.sent[0].model, 'gpt-4o');
  assert.equal(classic.sent[0].temperature, 0.1);
  // 1000 since each object also says where it is (scout.ts).
  assert.equal(classic.sent[0].max_tokens, 1000);

  const astra = await withModel('gpt-6.3-astra', SCENE, () => scoutRoom([jpeg()], 'kitchen'));
  assert.equal(astra.sent[0].model, 'gpt-6.3-astra');
  assert.equal('temperature' in astra.sent[0], false);
  assert.equal(astra.sent[0].max_completion_tokens, 1000 + REASONING_HEADROOM_TOKENS);

  // An empty setting is GPT-4o, not a request for a model called "".
  const blank = await withModel('  ', SCENE, () => scoutRoom([jpeg()], 'kitchen'));
  assert.equal(blank.sent[0].model, 'gpt-4o');
});

test('the room scan can have its own model, and the analysis that prices keeps its own', async () => {
  // Owner's decision, 22 dec 2026: labels from a model that places things,
  // minutes from the one the prices have always come from.
  const scan = await withModel('gpt-4o', SCENE, () => scoutRoom([jpeg()], 'kitchen'), 'gpt-6.3-astra');
  assert.equal(scan.sent[0].model, 'gpt-6.3-astra');
  assert.equal('temperature' in scan.sent[0], false, 'asked the way Astra answers');
  assert.equal(scan.sent[0].max_completion_tokens, 1000 + REASONING_HEADROOM_TOKENS);

  const priced = await withModel(
    'gpt-4o',
    ROOMS,
    () => visionLlmAnalyzer.analyze({ frames: [jpeg()], serviceSlug: 'house-cleaning' }),
    'gpt-6.3-astra',
  );
  assert.equal(priced.sent[0].model, 'gpt-4o');
  assert.equal(priced.sent[0].temperature, 0.2);
  assert.equal(priced.out.provenance?.model, 'gpt-4o');

  // Empty is unset: the analysis's model, as before the setting existed.
  const blank = await withModel('gpt-4o-2024-08-06', SCENE, () => scoutRoom([jpeg()], 'kitchen'), '  ');
  assert.equal(blank.sent[0].model, 'gpt-4o-2024-08-06');
});
