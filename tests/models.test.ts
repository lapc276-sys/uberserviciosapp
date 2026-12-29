import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MODEL, REASONING_HEADROOM_TOKENS, modelFamily, samplingFor, shutdownDate } from '../lib/vision/models';
import { visionLlmAnalyzer } from '../lib/vision/analyzer';
import { scoutRoom } from '../lib/vision/scout';
import { shortHash } from '../lib/vision/provenance';
import { generateReply } from '../lib/assistant';

/**
 * Two families of OpenAI model, asked two ways (lib/vision/models.ts). GPT-4o
 * must be asked exactly as before — same request, same engine version — while
 * it exists; Terra, the default since 29 dec 2026, and Astra the only way they
 * answer at all. And the day a model in the settings is switched off, the
 * default answers instead of nobody.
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
 * OPENAI_SCOUT_MODEL, unset unless given), and every request body kept. The
 * models in `gone` answer what OpenAI answers for a retired one: a 404.
 */
async function withModel<T>(
  model: string | undefined,
  reply: object,
  fn: () => Promise<T>,
  scout?: string,
  gone: string[] = [],
): Promise<{ out: T; sent: any[]; errors: string[] }> {
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  const realError = console.error;
  const errors: string[] = [];
  const saved = { key: process.env.OPENAI_API_KEY, model: process.env.OPENAI_VISION_MODEL, scout: process.env.OPENAI_SCOUT_MODEL };
  const sent: any[] = [];
  process.env.OPENAI_API_KEY = 'sk-test';
  if (model === undefined) delete process.env.OPENAI_VISION_MODEL;
  else process.env.OPENAI_VISION_MODEL = model;
  if (scout === undefined) delete process.env.OPENAI_SCOUT_MODEL;
  else process.env.OPENAI_SCOUT_MODEL = scout;
  console.warn = () => {};
  console.error = (...args: unknown[]) => void errors.push(args.join(' '));
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    if (gone.includes(body.model)) {
      return new Response(JSON.stringify({ error: { message: `The model \`${body.model}\` does not exist`, code: 'model_not_found' } }), {
        status: 404,
      });
    }
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: JSON.stringify(reply) } }] }), {
      status: 200,
    });
  }) as typeof fetch;
  try {
    return { out: await fn(), sent, errors };
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    console.error = realError;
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

  // Neither the effort nor the fast mode reaches GPT-4o: it refuses the first.
  assert.deepEqual(samplingFor('gpt-4o', { temperature: 0.2, maxTokens: 3000, effort: 'low', fast: true }), {
    request: { temperature: 0.2, max_tokens: 3000 },
    config: { temperature: 0.2, maxTokens: 3000 },
  });
  assert.deepEqual(samplingFor('gpt-6.3-astra', { temperature: 0.2, maxTokens: 3000, effort: 'low' }), {
    request: { max_completion_tokens: 3000 + REASONING_HEADROOM_TOKENS, reasoning_effort: 'low' },
    config: { temperature: 'default', maxCompletionTokens: 3000 + REASONING_HEADROOM_TOKENS, reasoningEffort: 'low' },
  });
});

test('only Terra and Luna are asked not to think: the others refuse it', () => {
  const effort = (model: string) => samplingFor(model, { temperature: 0.1, maxTokens: 1000, effort: 'none' }).request.reasoning_effort;
  for (const name of ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.1-terra-healthcare']) assert.equal(effort(name), 'none', name);
  for (const name of ['gpt-6.3-astra', 'gpt-6.2-sol', 'o3']) assert.equal(effort(name), 'low', name);
});

test('the fast mode is asked for, and is no part of the engine version', () => {
  const asked = { temperature: 0.2, maxTokens: 3000, effort: 'low' } as const;
  const slow = samplingFor(DEFAULT_MODEL, asked);
  const fast = samplingFor(DEFAULT_MODEL, { ...asked, fast: true });
  assert.equal(fast.request.service_tier, 'fast');
  assert.equal('service_tier' in slow.request, false);
  assert.deepEqual(fast.config, slow.config, 'the speed never changes what the model says');
});

test('with nothing set, Terra prices, looks and chats', async () => {
  const priced = await withModel(undefined, ROOMS, () =>
    visionLlmAnalyzer.analyze({ frames: [jpeg()], serviceSlug: 'house-cleaning' }),
  );
  assert.equal(priced.sent[0].model, 'gpt-6.1-terra');
  assert.equal(priced.sent[0].reasoning_effort, 'low');
  assert.equal(priced.sent[0].service_tier, 'fast', 'a customer is waiting for the price');
  assert.equal(priced.out.provenance?.model, 'gpt-6.1-terra');
  assert.equal(priced.out.provenance?.config?.reasoningEffort, 'low');

  const looked = await withModel(undefined, SCENE, () => scoutRoom([jpeg()], 'kitchen'));
  assert.equal(looked.sent[0].model, 'gpt-6.1-terra');
  assert.equal(looked.sent[0].reasoning_effort, 'none', 'somebody is standing in a doorway');
  assert.equal(looked.sent[0].service_tier, 'fast');

  // The chat's own setting, empty: the default, never a model called "".
  const saved = process.env.OPENAI_MODEL;
  process.env.OPENAI_MODEL = ' ';
  try {
    const chat = await withModel(undefined, { hola: 1 }, () => generateReply([{ role: 'user', content: 'hola' }]));
    assert.equal(chat.sent[0].model, 'gpt-6.1-terra');
    assert.equal(chat.sent[0].reasoning_effort, 'none');
    assert.equal('temperature' in chat.sent[0], false);
    assert.equal(chat.out.source, 'openai');
  } finally {
    if (saved === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = saved;
  }
});

test('the day a model in the settings is switched off, the default answers and the log says which setting to fix', async () => {
  const priced = await withModel(
    'gpt-4o',
    ROOMS,
    () => visionLlmAnalyzer.analyze({ frames: [jpeg()], serviceSlug: 'house-cleaning' }),
    undefined,
    ['gpt-4o'],
  );
  assert.deepEqual(priced.sent.map((b) => b.model), ['gpt-4o', DEFAULT_MODEL]);
  assert.equal('temperature' in priced.sent[1], false, 'asked again the way the default answers');
  assert.equal(priced.out.rooms.length, 1);
  assert.equal(priced.out.provenance?.model, DEFAULT_MODEL, 'the record names who answered');
  assert.equal(priced.out.provenance?.config?.reasoningEffort, 'low');
  assert.match(priced.errors.join('\n'), /"gpt-4o" does not exist any more.*OPENAI_VISION_MODEL/);

  const looked = await withModel('gpt-4o', SCENE, () => scoutRoom([jpeg()], 'kitchen'), undefined, ['gpt-4o']);
  assert.deepEqual(looked.sent.map((b) => b.model), ['gpt-4o', DEFAULT_MODEL]);
  assert.equal(looked.out.ok, true);

  // The default itself gone: asked once, and an honest nothing.
  const none = await withModel(
    undefined,
    ROOMS,
    () => visionLlmAnalyzer.analyze({ frames: [jpeg()], serviceSlug: 'house-cleaning' }),
    undefined,
    [DEFAULT_MODEL],
  );
  assert.equal(none.sent.length, 1);
  assert.equal(none.out.rooms.length, 0);
});

test('a model named on purpose is never swapped for another', async () => {
  // A comparison that quietly asked the default would compare it with itself.
  const { out, sent } = await withModel(
    undefined,
    ROOMS,
    () => visionLlmAnalyzer.analyze({ frames: [jpeg()], serviceSlug: 'house-cleaning', model: 'gpt-4o' }),
    undefined,
    ['gpt-4o'],
  );
  assert.deepEqual(sent.map((b) => b.model), ['gpt-4o']);
  assert.equal(out.rooms.length, 0);
});

test('the shutdown date is known for the names this app has shipped with', () => {
  for (const name of ['gpt-4o', 'gpt-4o-mini', 'gpt-4o-2024-08-06', ' GPT-4.1 ', 'gpt-4.1-mini']) assert.equal(shutdownDate(name), '2027-01-14', name);
  for (const name of [DEFAULT_MODEL, 'gpt-6.3-astra', 'gpt-4o-mini-transcribe', 'gpt-4o-realtime']) assert.equal(shutdownDate(name), null, name);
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

  // An empty setting is the default, not a request for a model called "".
  const blank = await withModel('  ', SCENE, () => scoutRoom([jpeg()], 'kitchen'));
  assert.equal(blank.sent[0].model, DEFAULT_MODEL);
});

test('the room scan can have its own model, and the analysis that prices keeps its own', async () => {
  // Owner's decision, 22 dec 2026: another model can look without pricing.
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
