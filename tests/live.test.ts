import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LIVE_TOOLS,
  SELF_HEARD_WORDS,
  SPACE_KINDS,
  checkToolCall,
  liveInstructions,
  sayMessage,
  stateMessage,
  type LiveAction,
  type LiveSnapshot,
} from '../lib/live/protocol';
import { LiveConversation, type LiveConnect, type LiveHandlers, type LiveHost, type LiveStatus } from '../lib/live/controller';
import { LIVE_DAILY_DEFAULT, createLiveSession, dailyLimit, forgetWorkingShape, liveShapes, sessionBody } from '../lib/live/session';
import { SPACE_TEMPLATES } from '../lib/capture/guide';
import { site } from '../lib/config/site';

/**
 * The live conversation (owner's decision, 1 dec 2026). A voice model talks
 * and listens; the walkthrough still decides. What these tests hold it to:
 *
 *   - Every action the model asks for is checked against the screen, and the
 *     answers that change the job against what the person was heard saying.
 *   - Nothing goes to the model while it is answering (a second response is
 *     an error), and what a tool causes rides back with its answer.
 *   - A line that drops hands the walk back to the phone's own voice, with
 *     what was still unsaid.
 */

// ── The contract ────────────────────────────────────────────────────────────

const question = (id: string, extraMinutes: number, answered = false) => ({
  id,
  prompt: `¿${id}?`,
  extraMinutes,
  answered,
});

function snap(stage: LiveSnapshot['stage'], extra: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return { stage, lang: 'es', ...extra };
}

test('every tool the model is given is one the walkthrough understands', () => {
  for (const tool of LIVE_TOOLS) {
    const result = checkToolCall(tool.name, {}, snap('other'), null);
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(!result.reason.startsWith('Unknown tool'), `${tool.name} is offered but not handled`);
    const params = tool.parameters as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    assert.equal(params.additionalProperties, false, `${tool.name} must not take arguments nobody reads`);
    for (const r of params.required) assert.ok(r in params.properties, `${tool.name} requires ${r}, which it does not define`);
  }
  assert.deepEqual(SPACE_KINDS, SPACE_TEMPLATES.map((t) => t.key));
});

test('a tool only works where the screen says it can', () => {
  assert.equal(checkToolCall('set_name', { name: 'Ana' }, snap('choose'), null).ok, false);
  assert.deepEqual(checkToolCall('set_name', { name: 'Ana' }, snap('hello'), null), {
    ok: true,
    action: { type: 'name', name: 'Ana' },
  });
  // Not a name: the model's paraphrase of a question, a number, a sentence.
  assert.equal(checkToolCall('set_name', { name: '42' }, snap('hello'), null).ok, false);
  assert.equal(checkToolCall('set_name', { name: 'me llamo Ana y vivo aquí' }, snap('hello'), null).ok, false);

  const choose = snap('choose', { chooseFrom: 'space', kinds: ['kitchen', 'bathroom'], filmed: ['Cocina'] });
  assert.equal(checkToolCall('choose_space', { kind: 'bathroom' }, choose, null).ok, true);
  // A space that no longer fits in the walk is not filmed for a price that could not include it.
  assert.equal(checkToolCall('choose_space', { kind: 'bedroom' }, choose, null).ok, false);
  assert.equal(checkToolCall('choose_space', { kind: 'garage' }, choose, null).ok, false);
  assert.equal(checkToolCall('finish_walk', {}, snap('choose', { chooseFrom: 'start', filmed: [] }), null).ok, false);
  assert.equal(checkToolCall('finish_walk', {}, choose, null).ok, true);

  const atDoor = snap('guiding', { mode: 'pan', sweeping: false });
  assert.equal(checkToolCall('take_shot', {}, atDoor, null).ok, false, 'a sweep is started, not shot');
  assert.equal(checkToolCall('start_sweep', {}, atDoor, null).ok, true);
  assert.equal(checkToolCall('start_sweep', {}, { ...atDoor, sweeping: true }, null).ok, false);
  assert.equal(checkToolCall('take_shot', {}, { ...atDoor, sweeping: true }, null).ok, true, '"listo" mid-sweep ends it');
  assert.equal(checkToolCall('take_shot', {}, snap('guiding', { mode: 'settle' }), null).ok, true);
  assert.equal(checkToolCall('take_shot', {}, snap('looking'), null).ok, false);

  // A car filmed as the kitchen is kept, redone or removed by asking, not by "sigamos".
  const wrongRoom = snap('questions', { mismatch: { saw: 'none', space: 'Cocina' }, questions: [] });
  assert.equal(checkToolCall('continue_walk', {}, wrongRoom, null).ok, false);
  assert.deepEqual(checkToolCall('room_mismatch_choice', { choice: 'remove' }, wrongRoom, null), {
    ok: true,
    action: { type: 'mismatch', choice: 'remove' },
  });
  assert.equal(checkToolCall('room_mismatch_choice', { choice: 'remove' }, snap('questions', { questions: [] }), null).ok, false);
  assert.equal(checkToolCall('continue_walk', {}, snap('questions', { questions: [] }), null).ok, true);
});

test('an answer that adds minutes is taken only if the person said it', () => {
  const s = snap('questions', { space: 'Cocina', questions: [question('oven', 15), question('repair', 0)] });

  // Nothing heard, or nothing clear: refused, with a way forward.
  for (const heard of [null, 'no sé', 'sí, pero no el horno', 'mmm']) {
    const r = checkToolCall('answer_question', { question_id: 'oven', answer: 'yes' }, s, heard);
    assert.equal(r.ok, false, `«${heard}» is not a yes`);
    if (!r.ok) assert.match(r.reason, /tap|Ask again/);
  }
  // The model heard a yes; the person said no.
  assert.equal(checkToolCall('answer_question', { question_id: 'oven', answer: 'yes' }, s, 'no, gracias').ok, false);
  assert.deepEqual(checkToolCall('answer_question', { question_id: 'oven', answer: 'yes' }, s, 'sí, por favor'), {
    ok: true,
    action: { type: 'answer', id: 'oven', yes: true },
  });
  assert.equal(checkToolCall('answer_question', { question_id: 'oven', answer: 'no' }, s, 'no').ok, true);

  // A repair is a message for the company, never minutes: the model's word is enough.
  assert.equal(checkToolCall('answer_question', { question_id: 'repair', answer: 'yes' }, s, null).ok, true);

  // Answered already, or not a question of this room.
  const done = snap('questions', { questions: [question('oven', 15, true)] });
  assert.equal(checkToolCall('answer_question', { question_id: 'oven', answer: 'yes' }, done, 'sí').ok, false);
  assert.equal(checkToolCall('answer_question', { question_id: 'fridge', answer: 'yes' }, s, 'sí').ok, false);
});

test('the type of cleaning is taken only as the person said it', () => {
  const depth = snap('depth');
  assert.equal(checkToolCall('choose_service', { service: 'deep-cleaning' }, depth, null).ok, false);
  assert.equal(checkToolCall('choose_service', { service: 'deep-cleaning' }, depth, 'sí, eso').ok, false);
  assert.equal(checkToolCall('choose_service', { service: 'move-out-cleaning' }, depth, 'a fondo').ok, false);
  assert.deepEqual(checkToolCall('choose_service', { service: 'deep-cleaning' }, depth, 'a fondo, por favor'), {
    ok: true,
    action: { type: 'service', slug: 'deep-cleaning' },
  });
  assert.equal(checkToolCall('choose_service', { service: 'house-cleaning' }, depth, 'just a regular clean').ok, true);
});

test('the closing details keep only values the company can read', () => {
  const chat = snap('chat', { chatTopic: 'pets' });
  assert.deepEqual(checkToolCall('set_home_detail', { pets: 'dog', kids: true, products: 'fancy' }, chat, null), {
    ok: true,
    action: { type: 'detail', detail: { pets: 'dog', kids: true } },
  });
  assert.equal(checkToolCall('set_home_detail', { pets: 'a cat called Max' }, chat, null).ok, false);
  assert.equal(checkToolCall('set_home_detail', { pets: 'dog' }, snap('questions'), null).ok, false);
});

test('what the model is told never prices, never names the company, and never says a command', () => {
  for (const lang of ['es', 'en'] as const) {
    const text = liveInstructions(lang);
    assert.match(text, /Never give, estimate or hint at a price/);
    assert.ok(!text.includes(site.name), 'the same walkthrough runs on other companies’ pages');
    for (const w of ['listo', 'siguiente', 'ready', 'next']) assert.ok(SELF_HEARD_WORDS.includes(w));
    assert.match(text, new RegExp(`Never say these words yourself`));
  }
  // Asking where to go, the model is told not to name rooms: heard back, a
  // room's name chooses it.
  const choose = stateMessage(snap('choose', { chooseFrom: 'space', kinds: ['kitchen'], filmed: ['Baño'] }));
  assert.match(choose, /without naming or suggesting any space/);
  assert.match(stateMessage(snap('choose', { chooseFrom: 'start', kinds: ['kitchen'] })), /without naming or suggesting any space/);
  // A question that adds minutes says so: nobody should discover what they agreed to on the invoice.
  assert.match(stateMessage(snap('questions', { space: 'Cocina', questions: [question('oven', 15)] })), /adds about 15 minutes/);
});

test('the live voice is offered only where the caller asks for it', () => {
  const quick = readFileSync(new URL('../components/klaudy/QuickQuote.tsx', import.meta.url), 'utf8');
  const video = readFileSync(new URL('../components/vision/VideoQuote.tsx', import.meta.url), 'utf8');
  const hosted = readFileSync(new URL('../components/public/HostedQuote.tsx', import.meta.url), 'utf8');
  const pilot = readFileSync(new URL('../components/pilot/PilotCapture.tsx', import.meta.url), 'utf8');
  // The prop, as JSX writes it: `live`, `live={…}`, on its own line or before `/>`.
  const liveProp = /(^\s*live(=\{[^}]*\})?\s*$)|(\slive\s*\/>)|(\slive=\{)/m;
  // Klaudy's own quote pages.
  assert.match(quick, liveProp);
  assert.match(video, liveProp);
  // A tenant's page would spend the platform's money on the tenant's customers,
  // and the crew filming in the pilot is not a customer to talk to.
  assert.doesNotMatch(hosted, liveProp);
  assert.doesNotMatch(pilot, liveProp);
});

// ── The session ─────────────────────────────────────────────────────────────

test('a session is asked for whole first, then with less, model by model', () => {
  const shapes = liveShapes({});
  assert.equal(shapes[0].model, 'gpt-realtime-2.1');
  assert.ok(shapes[0].transcribe && shapes[0].noiseReduction);
  assert.deepEqual(shapes.at(-1), { model: 'gpt-realtime', transcribe: null, noiseReduction: false });
  assert.deepEqual(
    liveShapes({ OPENAI_REALTIME_MODEL: 'my-model', OPENAI_REALTIME_TRANSCRIBE_MODEL: 'off' }),
    [{ model: 'my-model', transcribe: null, noiseReduction: false }],
  );

  const body = sessionBody(shapes[0], 'es', 'marin') as { session: Record<string, any> };
  assert.equal(body.session.type, 'realtime');
  assert.equal(body.session.audio.input.turn_detection.type, 'semantic_vad');
  assert.equal(body.session.audio.input.transcription.language, 'es');
  assert.equal(body.session.tools.length, LIVE_TOOLS.length);
});

test('an empty daily limit is the default, not zero', () => {
  // `.env.example` copied as is leaves LIVE_DAILY_LIMIT= empty, and Number('')
  // is 0: the live voice would be off for everybody without a word.
  const before = process.env.LIVE_DAILY_LIMIT;
  try {
    for (const [raw, want] of [[undefined, LIVE_DAILY_DEFAULT], ['', LIVE_DAILY_DEFAULT], ['abc', LIVE_DAILY_DEFAULT], ['0', 0], ['50', 50]] as const) {
      if (raw === undefined) delete process.env.LIVE_DAILY_LIMIT;
      else process.env.LIVE_DAILY_LIMIT = raw;
      assert.equal(dailyLimit(), want, `LIVE_DAILY_LIMIT=${raw}`);
    }
  } finally {
    if (before === undefined) delete process.env.LIVE_DAILY_LIMIT;
    else process.env.LIVE_DAILY_LIMIT = before;
  }
});

test('the server tries the next shape on a 400, gives up on anything else, and remembers what worked', async () => {
  const before = { key: process.env.OPENAI_API_KEY, off: process.env.LIVE_VOICE };
  process.env.OPENAI_API_KEY = 'sk-test';
  delete process.env.LIVE_VOICE;
  const realInfo = console.info;
  const realWarn = console.warn;
  console.info = () => {};
  console.warn = () => {};
  try {
    forgetWorkingShape();
    const asked: string[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const shape = `${body.session.model}:${Boolean(body.session.audio.input.transcription)}:${Boolean(body.session.audio.input.noise_reduction)}`;
      asked.push(shape);
      if (body.session.audio.input.noise_reduction) return new Response('{"error":{"message":"unknown parameter"}}', { status: 400 });
      return Response.json({ value: 'ek_123', expires_at: 1_900_000_000 });
    }) as typeof fetch;

    const first = await createLiveSession('es', fetcher);
    assert.deepEqual(first, { ok: true, key: 'ek_123', expiresAt: 1_900_000_000, model: 'gpt-realtime-2.1', transcribed: true });
    assert.deepEqual(asked, ['gpt-realtime-2.1:true:true', 'gpt-realtime-2.1:true:false']);

    asked.length = 0;
    await createLiveSession('en', fetcher);
    assert.deepEqual(asked, ['gpt-realtime-2.1:true:false'], 'the shape that worked goes first');

    const refused = (async () => new Response('bad key', { status: 401 })) as unknown as typeof fetch;
    assert.deepEqual(await createLiveSession('es', refused), { ok: false, reason: 'refused' });

    process.env.LIVE_VOICE = 'off';
    assert.deepEqual(await createLiveSession('es', fetcher), { ok: false, reason: 'off' });
  } finally {
    console.info = realInfo;
    console.warn = realWarn;
    if (before.key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = before.key;
    if (before.off === undefined) delete process.env.LIVE_VOICE;
    else process.env.LIVE_VOICE = before.off;
    forgetWorkingShape();
  }
});

// ── The conversation ────────────────────────────────────────────────────────

const FAST = {
  toolWindowMs: 25,
  heardWaitMs: 60,
  coalesceMs: 5,
  stateDelayMs: 10,
  checkTimeoutMs: 80,
  responseStartMs: 300,
  maxMs: 60_000,
};

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every conversation a test opens is hung up after it, or its time limit keeps the process alive. */
const opened: LiveConversation[] = [];
afterEach(() => {
  while (opened.length) opened.pop()!.stop();
});

type Sent = Record<string, any>;

function setup(start: LiveSnapshot, onAct: (a: LiveAction, s: { snap: LiveSnapshot; relay: (t: string) => void }) => string | null = () => null) {
  const sent: Sent[] = [];
  let handlers: LiveHandlers | null = null;
  const line = { mic: true, muted: false, closed: false };
  const record = {
    snap: start,
    acts: [] as LiveAction[],
    heard: [] as string[],
    statuses: [] as LiveStatus[],
    unsaid: null as string[] | null,
  };
  const host: LiveHost = {
    snapshot: () => record.snap,
    act: (a) => {
      record.acts.push(a);
      return onAct(a, { snap: record.snap, relay: (t) => conversation.relay(t) });
    },
    heard: (t) => record.heard.push(t),
    status: (s) => record.statuses.push(s),
    fallback: (u) => {
      record.unsaid = u;
    },
  };
  const conversation = new LiveConversation(host, FAST);
  opened.push(conversation);
  const connect: LiveConnect = async (h) => {
    handlers = h;
    return {
      send: (e) => sent.push(e),
      close: () => {
        line.closed = true;
      },
      setMicEnabled: (on) => {
        line.mic = on;
      },
      setOutputMuted: (m) => {
        line.muted = m;
      },
    };
  };
  const emit = (e: Record<string, unknown>) => handlers!.onEvent(e);
  /** The model answering: a response with these function calls and, if `talk`, something said. */
  const respond = (id: string, calls: { name: string; args?: object; callId?: string }[] = [], talk = true) => {
    emit({ type: 'response.created', response: { id } });
    const output: Record<string, unknown>[] = [];
    if (talk) output.push({ type: 'message', role: 'assistant' });
    calls.forEach((c, i) => {
      const item = { type: 'function_call', call_id: c.callId ?? `${id}-c${i}`, name: c.name, arguments: JSON.stringify(c.args ?? {}) };
      output.push(item);
      emit({ type: 'response.output_item.done', response_id: id, item });
    });
    emit({ type: 'response.done', response: { id, output } });
  };
  /** The person saying something, and its transcript. */
  const say = (itemId: string, transcript: string | null) => {
    emit({ type: 'input_audio_buffer.committed', item_id: itemId });
    if (transcript !== null) emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, transcript });
  };
  const of = (type: string) => sent.filter((e) => e.type === type);
  const outputs = () =>
    sent
      .filter((e) => e.item?.type === 'function_call_output')
      .map((e) => ({ callId: e.item.call_id as string, ...JSON.parse(e.item.output) }));
  const texts = () =>
    sent.filter((e) => e.item?.type === 'message' && e.item.role === 'system').map((e) => e.item.content[0].text as string);
  return { conversation, connect, record, sent, line, emit, respond, say, of, outputs, texts };
}

test('what is said while connecting is said once the line is up, with where the walk is', async () => {
  const t = setup(snap('hello'));
  t.conversation.relay('¡Hola! ¿Cómo te llamas?');
  await t.conversation.start(t.connect);
  await tick(20);
  assert.deepEqual(t.record.statuses, ['connecting', 'live']);
  const said = t.texts().at(-1)!;
  assert.match(said, /^STATE: greeting/);
  assert.ok(said.includes(sayMessage(['¡Hola! ¿Cómo te llamas?'])));
  assert.equal(t.of('response.create').length, 1);
});

test('a tool answers with what it caused, and nothing is sent while the model is talking', async () => {
  const t = setup(snap('hello'), (a, s) => {
    if (a.type === 'name') {
      t.record.snap = snap('choose', { chooseFrom: 'start', kinds: ['kitchen', 'bathroom'] });
      s.relay('Hola, Ana. ¿Por qué parte de la casa quieres empezar?');
    }
    return null;
  });
  await t.conversation.start(t.connect);
  await tick(20);
  const before = t.of('response.create').length;

  t.emit({ type: 'response.created', response: { id: 'r1' } });
  t.emit({
    type: 'response.output_item.done',
    response_id: 'r1',
    item: { type: 'function_call', call_id: 'c1', name: 'set_name', arguments: '{"name":"Ana"}' },
  });
  await tick(60);
  // The window has closed, but the model is still speaking: nothing yet.
  assert.equal(t.outputs().length, 0);
  // Something else the walk wants said waits too.
  t.conversation.relay('Otra cosa.');
  await tick(20);
  assert.equal(t.of('response.create').length, before);

  t.emit({ type: 'response.done', response: { id: 'r1', output: [] } });
  const [out] = t.outputs();
  assert.equal(out.callId, 'c1');
  assert.equal(out.ok, true);
  assert.match(out.state, /choosing where to start/);
  assert.ok(out.say.includes('Hola, Ana.'), 'what the tool caused rides back with its answer');
  assert.deepEqual(t.record.acts, [{ type: 'name', name: 'Ana' }]);
  assert.equal(t.of('response.create').length, before + 1, 'one turn for both');
  assert.ok(t.texts().at(-1)!.includes('Otra cosa.'));
});

test('a "sí" answers one question, not the next one asked a moment later', async () => {
  const qs = [question('oven', 15), question('fridge', 10)];
  const t = setup(snap('questions', { space: 'Cocina', questions: qs }), (a) => {
    if (a.type === 'answer') {
      t.record.snap = {
        ...t.record.snap,
        questions: t.record.snap.questions!.map((q) => (q.id === a.id ? { ...q, answered: true } : q)),
      };
    }
    return null;
  });
  await t.conversation.start(t.connect);

  t.say('u1', 'sí, por favor');
  t.respond('r1', [{ name: 'answer_question', args: { question_id: 'oven', answer: 'yes' } }]);
  await tick(60);
  // The model asks the fridge and answers it itself, in a later turn, with the same "sí".
  t.respond('r2', [{ name: 'answer_question', args: { question_id: 'fridge', answer: 'yes' } }]);
  await tick(120);

  const outs = t.outputs();
  assert.equal(outs.find((o) => o.callId === 'r1-c0')?.ok, true);
  assert.equal(outs.find((o) => o.callId === 'r2-c0')?.ok, false, 'the oven’s yes is not the fridge’s');
  assert.deepEqual(t.record.acts, [{ type: 'answer', id: 'oven', yes: true }]);

  // Said again, it counts.
  t.say('u2', 'sí');
  t.respond('r3', [{ name: 'answer_question', args: { question_id: 'fridge', answer: 'yes' } }]);
  await tick(60);
  assert.equal(t.outputs().find((o) => o.callId === 'r3-c0')?.ok, true);
});

test('"sí a los dos" answers both, in the turn that heard it', async () => {
  const t = setup(snap('questions', { space: 'Cocina', questions: [question('oven', 15), question('fridge', 10)] }));
  await t.conversation.start(t.connect);
  t.say('u1', 'sí, a los dos');
  t.respond('r1', [
    { name: 'answer_question', args: { question_id: 'oven', answer: 'yes' } },
    { name: 'answer_question', args: { question_id: 'fridge', answer: 'yes' } },
  ]);
  await tick(60);
  assert.deepEqual(
    t.outputs().map((o) => o.ok),
    [true, true],
  );
});

test('a transcript that arrives late is waited for; one that never comes is a refusal', async () => {
  const t = setup(snap('depth'));
  await t.conversation.start(t.connect);

  t.say('u1', null);
  t.respond('r1', [{ name: 'choose_service', args: { service: 'deep-cleaning' } }]);
  await tick(20);
  t.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'a fondo' });
  await tick(60);
  assert.equal(t.outputs()[0]?.ok, true);
  assert.deepEqual(t.record.heard, ['a fondo']);

  t.say('u2', null);
  t.respond('r2', [{ name: 'choose_service', args: { service: 'move-out-cleaning' } }]);
  await tick(120);
  assert.equal(t.outputs()[1]?.ok, false);
});

test('a model that keeps asking for what is refused stops getting turns for it', async () => {
  const t = setup(snap('guiding', { mode: 'pan', sweeping: false }));
  await t.conversation.start(t.connect);
  await tick(20);
  const turns = () => t.of('response.create').length;
  const start = turns();
  for (const id of ['r1', 'r2', 'r3', 'r4']) {
    t.respond(id, [{ name: 'take_shot' }], false);
    await tick(20);
  }
  assert.equal(t.outputs().length, 4);
  assert.ok(t.outputs().every((o) => o.ok === false));
  assert.equal(turns() - start, 2, 'two refusals earn a turn each; after that, the person speaks first');
});

test('leaving the app silences the voice and deafens it until the person is back', async () => {
  const t = setup(snap('guiding', { mode: 'settle' }));
  await t.conversation.start(t.connect);
  t.emit({ type: 'response.created', response: { id: 'r1' } });
  t.conversation.pause();
  assert.equal(t.line.mic, false);
  assert.equal(t.line.muted, true);
  assert.equal(t.of('response.cancel').length, 1);
  assert.equal(t.of('output_audio_buffer.clear').length, 1);

  // Lines the walk wants said while the phone is put away are not said at all:
  // the step says its instruction again on the way back.
  t.emit({ type: 'response.done', response: { id: 'r1', output: [] } });
  const turns = t.of('response.create').length;
  t.conversation.relay('Ahora la estufa.');
  await tick(20);
  assert.equal(t.of('response.create').length, turns);

  t.conversation.resume();
  assert.equal(t.line.mic, true);
  assert.equal(t.line.muted, false);
});

test('a line that fails hands the walk back with what was unsaid', async () => {
  const t = setup(snap('hello'));
  t.conversation.relay('¡Hola! ¿Cómo te llamas?');
  await t.conversation.start(async () => {
    throw new Error('no session');
  });
  assert.equal(t.conversation.status, 'failed');
  assert.deepEqual(t.record.unsaid, ['¡Hola! ¿Cómo te llamas?']);
  assert.equal(t.conversation.accepting, false, 'the phone’s own voice says the next lines');

  const u = setup(snap('choose', { chooseFrom: 'start', kinds: ['kitchen'] }));
  await u.conversation.start(u.connect);
  // Mid-walk: the data channel closes.
  (u.conversation as unknown as { onClose(r: string): void }).onClose('channel closed');
  assert.equal(u.conversation.status, 'failed');
  assert.ok(u.record.unsaid);
  assert.equal(u.line.closed, true);
});

test('pointing and holding still asks the model to look, and only its answer or silence decides', async () => {
  const t = setup(snap('guiding', { mode: 'settle', stepTitle: 'La estufa' }));
  await t.conversation.start(t.connect);
  await tick(20);

  // The model takes the shot.
  const shot = t.conversation.check('data:image/jpeg;base64,AAA', 'La estufa');
  await tick(10);
  const image = t.sent.find((e) => e.item?.content?.[0]?.type === 'input_image');
  assert.ok(image, 'the picture goes as an image item');
  assert.match(image!.item.content[1].text, /CAMERA CHECK for «La estufa»/);
  t.respond('r1', [{ name: 'take_shot' }]);
  assert.equal(await shot, 'shot');
  assert.deepEqual(t.record.acts, [{ type: 'shot' }]);
  await tick(60);
  assert.ok(t.of('conversation.item.delete').some((e) => e.item_id === image!.item.id), 'the picture is not kept');
  // The model says the next instruction.
  t.respond('r1b', [], true);

  // It says what to change instead.
  const coached = t.conversation.check('data:image/jpeg;base64,BBB', 'La estufa');
  await tick(10);
  t.respond('r2', [], true);
  assert.equal(await coached, 'coached');

  // It never answers: the shutter decides, as without the live voice.
  const silent = t.conversation.check('data:image/jpeg;base64,CCC', 'La estufa');
  assert.equal(await silent, 'failed');
});

test('a model that will not take pictures stops being shown them', async () => {
  const t = setup(snap('guiding', { mode: 'settle' }));
  await t.conversation.start(t.connect);
  await tick(20);
  const check = t.conversation.check('data:image/jpeg;base64,AAA', 'La nevera');
  await tick(10);
  t.emit({ type: 'error', error: { code: 'invalid_value', message: 'input_image is not supported' } });
  const realWarn = console.warn;
  assert.equal(await check, 'failed');
  console.warn = realWarn;
  assert.equal(t.conversation.canCheck, false);
  assert.equal(await t.conversation.check('data:image/jpeg;base64,BBB', 'La nevera'), 'failed');
});
