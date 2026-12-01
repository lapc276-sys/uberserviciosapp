import { test, expect, type Page } from '@playwright/test';

/**
 * The live conversation, end to end, with the model played by the test
 * (owner's decision, 1 dec 2026: "como cuando estamos hablando en vivo").
 *
 * The line to OpenAI is replaced by a stand-in (window.__KLAUDY_LIVE_FAKE__,
 * see lib/live/client.ts) that records what the walkthrough sends and lets
 * the test say what the model says. What a real model says is the prompt's
 * job, checked only with a key and a real phone; this checks what the
 * walkthrough does with it:
 *
 *   - the switch and what it means for privacy are on screen before the camera;
 *   - the model moves the walk only through its tools, and a tool the screen
 *     does not allow is refused;
 *   - a yes that adds minutes counts only when the person was heard saying it;
 *   - leaving the app silences it and closes the microphone;
 *   - a line that drops hands the walk to the phone's own voice.
 */

/** The scout, stubbed: a kitchen with an oven worth asking about. */
const SCOUT = {
  remark: null,
  clutter: 0,
  objects: [],
  scouted: true,
  questions: [
    {
      id: 'kitchen:oven',
      kind: 'depth',
      object: 'oven',
      roomType: 'kitchen',
      prompt: '¿Quieres que limpiemos el horno por dentro?',
      extraMinutes: 14,
      yes: 'deep',
    },
  ],
};

async function installLine(page: Page, { fail = false }: { fail?: boolean } = {}) {
  await page.addInitScript(
    ({ fail }) => {
      const w = window as unknown as Record<string, any>;
      w.__liveSent = [];
      w.__liveMic = true;
      w.__liveMuted = false;
      w.__liveTurn = 0;
      w.__KLAUDY_LIVE_FAKE__ = {
        async connect(handlers: { onEvent(e: unknown): void; onClose(r: string): void }) {
          if (fail) throw new Error('no line');
          w.__liveEmit = (e: unknown) => handlers.onEvent(e);
          w.__liveDrop = () => handlers.onClose('test');
          return {
            send(event: Record<string, unknown>) {
              w.__liveSent.push(event);
              // The model answers every turn it is given, by talking.
              if (event.type === 'response.create') {
                const id = `auto-${++w.__liveTurn}`;
                setTimeout(() => {
                  handlers.onEvent({ type: 'response.created', response: { id } });
                  handlers.onEvent({ type: 'response.done', response: { id, output: [{ type: 'message', role: 'assistant' }] } });
                }, 20);
              }
            },
            close() {
              w.__liveClosed = true;
            },
            setMicEnabled(on: boolean) {
              w.__liveMic = on;
            },
            setOutputMuted(muted: boolean) {
              w.__liveMuted = muted;
            },
          };
        },
      };
    },
    { fail },
  );
}

let turn = 0;

/** The model calls a tool — after the person said `heard`, when given. */
async function model(page: Page, name: string, args: object = {}, heard?: string) {
  const n = ++turn;
  await page.evaluate(
    ({ n, name, args, heard }) => {
      const w = window as unknown as Record<string, any>;
      if (heard !== undefined) {
        w.__liveEmit({ type: 'input_audio_buffer.committed', item_id: `user-${n}` });
        w.__liveEmit({ type: 'conversation.item.input_audio_transcription.completed', item_id: `user-${n}`, transcript: heard });
      }
      const id = `model-${n}`;
      const item = { type: 'function_call', call_id: `call-${n}`, name, arguments: JSON.stringify(args) };
      w.__liveEmit({ type: 'response.created', response: { id } });
      w.__liveEmit({ type: 'response.output_item.done', response_id: id, item });
      w.__liveEmit({ type: 'response.done', response: { id, output: [item] } });
    },
    { n, name, args, heard },
  );
  return `call-${n}`;
}

/** What the walkthrough answered to a tool call. */
async function answerTo(page: Page, callId: string): Promise<Record<string, any>> {
  let out: Record<string, any> | null = null;
  await expect
    .poll(async () => {
      out = await page.evaluate((callId) => {
        const sent = (window as unknown as { __liveSent: Record<string, any>[] }).__liveSent;
        const item = sent.find((e) => e.item?.type === 'function_call_output' && e.item.call_id === callId);
        return item ? JSON.parse(item.item.output) : null;
      }, callId);
      return out !== null;
    })
    .toBe(true);
  return out!;
}

/** Everything the walkthrough told the model, as text. */
async function told(page: Page): Promise<string> {
  return page.evaluate(() =>
    (window as unknown as { __liveSent: Record<string, any>[] }).__liveSent
      .map((e) => (e.item?.type === 'message' ? e.item.content?.[0]?.text : e.item?.output) ?? '')
      .join('\n'),
  );
}

async function openPlanning(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /Precio más exacto con la cámara/ }).click();
  await expect(page.getByText('Recorrido en video')).toBeVisible();
}

test.beforeEach(() => {
  turn = 0;
});

test('the model drives the walk through its tools, and only where the screen allows', async ({ page }) => {
  test.setTimeout(120_000);
  await installLine(page);
  await page.route('**/api/vision/scout', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SCOUT) }),
  );
  await openPlanning(page);

  // Offered, on, and honest about where the voice goes — before the camera opens.
  const option = page.getByTestId('live-option');
  await expect(option).toBeVisible();
  await expect(option.getByRole('checkbox')).toBeChecked();
  await expect(page.getByTestId('live-privacy')).toContainText('OpenAI');
  await expect(page.getByTestId('live-privacy')).toContainText('No guardamos tu voz');

  await page.getByRole('button', { name: /Empezar el recorrido/ }).click();
  await expect(page.getByTestId('live-status')).toHaveText(/En vivo/);
  // The greeting is the walkthrough's line, said by the model.
  await expect.poll(() => told(page)).toContain('STATE: greeting');
  await expect.poll(() => told(page)).toMatch(/cómo te llamas/i);
  // Nothing is said about the moment the camera was opening.
  expect(await told(page)).not.toContain('nothing to do');

  // A shot in the greeting is not a thing.
  expect((await answerTo(page, await model(page, 'take_shot'))).ok).toBe(false);

  // "Me llamo Ana": the name, and the next question rides back with the answer.
  const named = await answerTo(page, await model(page, 'set_name', { name: 'Ana' }, 'me llamo Ana'));
  expect(named.ok).toBe(true);
  expect(named.say).toContain('Hola, Ana');
  await expect(page.getByTestId('choose-space')).toBeVisible();

  // "La cocina".
  expect((await answerTo(page, await model(page, 'choose_space', { kind: 'kitchen' }, 'la cocina'))).ok).toBe(true);
  await expect(page.getByTestId('sweep-hint')).toBeVisible();

  // The sweep waits at the doorway: a shot is refused, starting it works.
  const early = await answerTo(page, await model(page, 'take_shot', {}, 'listo'));
  expect(early.ok).toBe(false);
  expect(early.reason).toMatch(/start_sweep/);
  await expect(page.getByTestId('sweep-hint')).toBeVisible();
  expect((await answerTo(page, await model(page, 'start_sweep', {}, 'ya estoy en la puerta'))).ok).toBe(true);
  await expect(page.getByTestId('sweep-hint')).toHaveCount(0);

  // The sweep ends by itself, the room is looked at, and the close-ups are
  // skipped by voice ("aquí no hay") until the kitchen is left.
  await expect(page.getByText(/Cocina · 2 de \d+/)).toBeVisible({ timeout: 30_000 });
  const questions = page.getByText(/Antes de seguir/);
  for (let i = 0; i < 15 && !(await questions.isVisible()); i++) {
    // Past the lead-in, like a person would be: a skip as a step begins is about the step before.
    await page.waitForTimeout(1500);
    if (await questions.isVisible()) break;
    expect((await answerTo(page, await model(page, 'skip_step', {}, 'aquí no hay'))).ok).toBe(true);
  }
  await expect(questions).toBeVisible();

  // The oven adds minutes: the model's "yes" counts only if the person said it.
  const unclear = await answerTo(page, await model(page, 'answer_question', { question_id: 'kitchen:oven', answer: 'yes' }, 'no sé'));
  expect(unclear.ok).toBe(false);
  await page.waitForTimeout(1500);
  await expect(questions).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sí', exact: true })).not.toHaveClass(/border-brand-600/);

  const clear = await answerTo(page, await model(page, 'answer_question', { question_id: 'kitchen:oven', answer: 'yes' }, 'sí, por favor'));
  expect(clear.ok).toBe(true);
  // Answered by voice, the walk carries on by itself: where to now?
  await expect(page.getByTestId('choose-space')).toBeVisible();

  // The model is told where things stand, and never a price.
  const everything = await told(page);
  expect(everything).not.toMatch(/\$\s?\d/);
});

test('leaving the app silences the live voice and closes the microphone', async ({ page }) => {
  await installLine(page);
  await openPlanning(page);
  await page.getByRole('button', { name: /Empezar el recorrido/ }).click();
  await expect(page.getByTestId('live-status')).toHaveText(/En vivo/);
  await expect.poll(() => told(page)).toMatch(/cómo te llamas/i);

  const turns = () =>
    page.evaluate(
      () => (window as unknown as { __liveSent: Record<string, any>[] }).__liveSent.filter((e) => e.type === 'response.create').length,
    );
  const setHidden = (hidden: boolean) =>
    page.evaluate((h) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);

  await setHidden(true);
  const away = await page.evaluate(() => {
    const w = window as unknown as Record<string, any>;
    return { mic: w.__liveMic, muted: w.__liveMuted, cleared: w.__liveSent.some((e: { type: string }) => e.type === 'output_audio_buffer.clear') };
  });
  expect(away).toEqual({ mic: false, muted: true, cleared: true });
  // Put away, it says nothing more.
  const before = await turns();
  await page.waitForTimeout(1500);
  expect(await turns()).toBe(before);

  await setHidden(false);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __liveMic: boolean }).__liveMic)).toBe(true);
  // Back on screen, the question is asked again.
  await expect.poll(turns).toBeGreaterThan(before);
});

test('a line that cannot be had leaves the walk to the phone’s own voice', async ({ page }) => {
  await installLine(page, { fail: true });
  await openPlanning(page);
  await page.getByRole('button', { name: /Empezar el recorrido/ }).click();
  await expect(page.getByTestId('live-dropped')).toContainText('No pude abrir la conversación en vivo');
  await expect(page.getByTestId('live-status')).toHaveCount(0);
  // The walk is the walk: the name is typed, and on it goes.
  const hello = page.getByTestId('hello');
  await hello.getByRole('textbox').fill('Ana');
  await hello.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByTestId('choose-space')).toBeVisible();
});

test('a line that drops mid-walk says so, hangs up, and the walk carries on', async ({ page }) => {
  await installLine(page);
  await openPlanning(page);
  await page.getByRole('button', { name: /Empezar el recorrido/ }).click();
  await expect(page.getByTestId('live-status')).toHaveText(/En vivo/);

  await page.evaluate(() => (window as unknown as { __liveDrop(): void }).__liveDrop());
  await expect(page.getByTestId('live-dropped')).toContainText('Se cortó la conversación en vivo');
  await expect(page.getByTestId('live-status')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __liveClosed?: boolean }).__liveClosed)).toBe(true);

  const hello = page.getByTestId('hello');
  await hello.getByRole('button', { name: 'Prefiero no decirlo' }).click();
  await expect(page.getByTestId('choose-space')).toBeVisible();
});

test('turned off on the planning screen, there is no live voice at all', async ({ page }) => {
  await installLine(page);
  await openPlanning(page);
  await page.getByTestId('live-option').getByRole('checkbox').uncheck();
  await expect(page.getByTestId('live-privacy')).toHaveCount(0);
  await page.getByRole('button', { name: /Empezar el recorrido/ }).click();
  await expect(page.getByTestId('hello')).toBeVisible();
  await expect(page.getByTestId('live-status')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __liveSent: unknown[] }).__liveSent.length)).toBe(0);
});
