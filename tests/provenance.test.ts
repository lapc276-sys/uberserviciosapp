import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ESTIMATE_VERSION,
  engineVersion,
  frameStats,
  imageSize,
  isFloatingModelName,
  noteServedModel,
  shortHash,
  stableStringify,
} from '../lib/vision/provenance';
import { PROMPT_VERSION, heuristicAnalyzer, visionLlmAnalyzer } from '../lib/vision/analyzer';
import { buildAnalysis } from '../lib/vision/estimate';
import { EMPTY_SOIL, type RawRoomObservation } from '../lib/vision/types';

/** A JPEG that is only headers: SOI, a JFIF APP0, and a baseline frame header. */
function jpeg(width: number, height: number): string {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof0 = [
    0xff, 0xc0, 0x00, 0x11, 0x08,
    height >> 8, height & 0xff, width >> 8, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ];
  const bytes = Buffer.from([0xff, 0xd8, ...app0, ...sof0, 0xff, 0xd9]);
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

function png(width: number, height: number): string {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

test('the same table always hashes the same, whatever order its keys were written in', () => {
  assert.equal(stableStringify({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: 3 } }), '{"a":{"c":3,"d":[2,{"x":2,"y":1}]},"b":1}');
  assert.equal(shortHash({ a: 1, b: 2 }), shortHash({ b: 2, a: 1 }));
  assert.notEqual(shortHash({ a: 1 }), shortHash({ a: 2 }));
  assert.match(ESTIMATE_VERSION, /^[0-9a-f]{12}$/);
  assert.match(PROMPT_VERSION, /^[0-9a-f]{12}$/);
});

test('the size of what the model was sent is read from the header, and unknown stays unknown', () => {
  assert.deepEqual(imageSize(jpeg(512, 384)), { width: 512, height: 384 });
  assert.deepEqual(imageSize(png(384, 512)), { width: 384, height: 512 });
  assert.equal(imageSize('data:image/webp;base64,UklGRg=='), null);
  assert.equal(imageSize('https://cdn.example.com/frame.jpg'), null);
  assert.equal(imageSize('data:image/jpeg;base64,bm90IGEganBlZw=='), null);

  assert.deepEqual(frameStats([jpeg(512, 384), jpeg(288, 512), 'https://x.example/f.jpg'], ['[kitchen-1] kitchen', '', 'x']), {
    count: 3,
    captioned: 2,
    longEdgePx: [512, 512],
  });
  assert.deepEqual(frameStats([jpeg(256, 192), jpeg(512, 384)]).longEdgePx, [256, 512]);
  assert.equal(frameStats(['https://x.example/f.jpg']).longEdgePx, undefined);
});

test('an alias is a name that can move; a dated snapshot is not', () => {
  assert.equal(isFloatingModelName('gpt-4o'), true);
  assert.equal(isFloatingModelName('chatgpt-4o-latest'), true);
  assert.equal(isFloatingModelName('gpt-4o-2024-08-06'), false);
});

test('a swap of the model behind the name is said once, in the log', () => {
  const warned: string[] = [];
  const realWarn = console.warn;
  console.warn = (msg: string) => void warned.push(msg);
  try {
    noteServedModel('gpt-4o', 'gpt-4o-2024-08-06');
    noteServedModel('gpt-4o', 'gpt-4o-2024-08-06');
    noteServedModel('gpt-4o', 'gpt-4o-2024-11-20');
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warned.filter((w) => w.includes('can repoint')).length, 1, 'the alias warning is once per server');
  assert.equal(warned.filter((w) => w.includes('2024-08-06 → gpt-4o-2024-11-20')).length, 1);
});

async function withFakeOpenAI<T>(reply: object, run: (sent: () => any) => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  const env = { key: process.env.OPENAI_API_KEY, model: process.env.OPENAI_VISION_MODEL };
  const realWarn = console.warn;
  let body: any;
  process.env.OPENAI_API_KEY = 'sk-test';
  process.env.OPENAI_VISION_MODEL = 'gpt-4o-2024-08-06';
  console.warn = () => {};
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'x-request-id': 'req_123' } });
  }) as typeof fetch;
  try {
    return await run(() => body);
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    if (env.key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = env.key;
    if (env.model === undefined) delete process.env.OPENAI_VISION_MODEL;
    else process.env.OPENAI_VISION_MODEL = env.model;
  }
}

const REPLY = {
  model: 'gpt-4o-2024-08-06',
  system_fingerprint: 'fp_7f1a',
  usage: { prompt_tokens: 1450, completion_tokens: 310 },
  choices: [
    {
      message: {
        content: JSON.stringify({
          rooms: [{ type: 'kitchen', confidence: 0.8, objects: [{ name: 'oven', count: 1, confidence: 0.9 }], soil: { grease: 60 } }],
        }),
      },
    },
  ],
};

test('the hosted analyzer records which model answered, with which words and settings', async () => {
  const frames = [jpeg(512, 384), jpeg(384, 512)];
  const captions = ['[kitchen-1] kitchen — Vista general (Cocina)', '[kitchen-1] kitchen — Dentro del horno (Cocina)'];

  const result = await withFakeOpenAI(REPLY, async (sent) => {
    const out = await visionLlmAnalyzer.analyze({ frames, captions, serviceSlug: 'deep-cleaning' });
    assert.equal(sent().model, 'gpt-4o-2024-08-06', 'the pinned name from the environment is what is asked for');
    assert.equal(sent().temperature, 0.2);
    assert.equal(sent().max_tokens, 3000);
    const images = sent().messages[1].content.filter((p: any) => p.type === 'image_url');
    assert.deepEqual(images.map((p: any) => p.image_url.detail), ['low', 'low']);
    const texts = sent().messages[1].content.filter((p: any) => p.type === 'text').map((p: any) => p.text);
    assert.equal(texts[1], 'Frame 1 — [kitchen-1] kitchen — Vista general (Cocina)');
    return out;
  });

  assert.equal(result.rooms.length, 1);
  const p = result.provenance!;
  assert.equal(p.analyzer, 'vision-llm');
  assert.equal(p.provider, 'openai');
  assert.equal(p.model, 'gpt-4o-2024-08-06');
  assert.equal(p.version, 'gpt-4o-2024-08-06');
  assert.equal(p.systemFingerprint, 'fp_7f1a');
  assert.equal(p.promptVersion, PROMPT_VERSION);
  assert.equal(p.estimateVersion, ESTIMATE_VERSION);
  assert.deepEqual(p.config, { temperature: 0.2, maxTokens: 3000, detail: 'low', responseFormat: 'json_object' });
  assert.deepEqual(p.frames, { count: 2, captioned: 2, longEdgePx: [512, 512] });
  assert.deepEqual(p.usage, { input: 1450, output: 310 });
  assert.equal(p.requestId, 'req_123');
  assert.ok(Number.isFinite(Date.parse(p.at)));
});

test('a different detail setting is a different engine, and says so', async () => {
  const frames = [jpeg(512, 384)];
  const low = await withFakeOpenAI(REPLY, () => visionLlmAnalyzer.analyze({ frames, serviceSlug: 'deep-cleaning' }));
  const again = await withFakeOpenAI(REPLY, () => visionLlmAnalyzer.analyze({ frames, serviceSlug: 'deep-cleaning' }));
  const high = await withFakeOpenAI(REPLY, async (sent) => {
    const out = await visionLlmAnalyzer.analyze({ frames, serviceSlug: 'deep-cleaning', detail: 'high' });
    assert.equal(sent().messages[1].content.find((x: any) => x.type === 'image_url').image_url.detail, 'high');
    return out;
  });
  assert.equal(low.provenance!.engineVersion, again.provenance!.engineVersion, 'the same setup is the same id');
  assert.notEqual(low.provenance!.configHash, high.provenance!.configHash);
  assert.notEqual(low.provenance!.engineVersion, high.provenance!.engineVersion);
});

test('the engine id ignores the provider fingerprint but not the snapshot', () => {
  const base = { analyzer: 'vision-llm', model: 'gpt-4o', promptVersion: 'p', configHash: 'c', estimateVersion: 'e' };
  assert.notEqual(engineVersion({ ...base, version: 'gpt-4o-2024-08-06' }), engineVersion({ ...base, version: 'gpt-4o-2024-11-20' }));
  assert.equal(engineVersion({ ...base, version: 'gpt-4o-2024-08-06' }), engineVersion({ ...base, model: 'other', version: 'gpt-4o-2024-08-06' }));
});

test('a demo analysis says in its own row that no model ran', async () => {
  const out = await heuristicAnalyzer.analyze({ frames: [jpeg(512, 384), jpeg(512, 384)], serviceSlug: 'deep-cleaning' });
  assert.equal(out.provenance?.analyzer, 'heuristic');
  assert.equal(out.provenance?.model, undefined);
  assert.equal(out.provenance?.promptVersion, undefined);
  assert.equal(out.provenance?.estimateVersion, ESTIMATE_VERSION);
});

test('the model’s own scores are kept beside the ones the estimator raised', () => {
  const bedroom: RawRoomObservation = {
    type: 'bedroom',
    confidence: 0.8,
    objects: [{ name: 'dog bowl', count: 1, confidence: 0.9 }],
    soil: { ...EMPTY_SOIL },
  };
  const provenance = { analyzer: 'heuristic' as const, estimateVersion: ESTIMATE_VERSION, engineVersion: 'x', frames: { count: 1, captioned: 0 }, at: new Date().toISOString() };
  const analysis = buildAnalysis([bedroom], { serviceSlug: 'house-cleaning', source: 'heuristic', provenance });

  assert.equal(analysis.rooms[0].soil.hair, 40, 'the dog bowl raised the floor for hair');
  assert.equal(analysis.observations?.[0].soil.hair, 0, 'what the model said survives');
  assert.equal(analysis.provenance?.engineVersion, 'x');

  bedroom.soil.dust = 90;
  assert.equal(analysis.observations?.[0].soil.dust, 0, 'a copy, not a reference to the caller’s object');

  const handMade = buildAnalysis([bedroom], { serviceSlug: 'house-cleaning', source: 'heuristic' });
  assert.equal(handMade.observations, undefined, 'no model output, nothing to keep');
  assert.equal(handMade.provenance, undefined);
});

test('the browser gets the quote, and the stored row keeps what produced it', async () => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.DATABASE_URL;
  const { POST } = await import('../app/api/vision/analyze/route');
  const { getVisionAnalysis } = await import('../lib/data');
  const res = await POST(
    new Request('http://localhost/api/vision/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ frames: [jpeg(512, 384), jpeg(512, 384), jpeg(512, 384), jpeg(512, 384)], serviceSlug: 'deep-cleaning' }),
    }),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.analysis.rooms.length > 0);
  assert.equal(body.analysis.provenance, undefined, 'not in the network tab');
  assert.equal(body.analysis.observations, undefined);

  const stored = await getVisionAnalysis(body.id);
  assert.equal(stored?.analysis.provenance?.analyzer, 'heuristic');
  assert.deepEqual(stored?.analysis.provenance?.frames.longEdgePx, [512, 512]);
  assert.equal(stored?.analysis.observations?.length, stored?.analysis.rooms.length);
});
