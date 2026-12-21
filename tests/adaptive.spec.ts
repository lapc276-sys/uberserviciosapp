import { test, expect, type Page } from '@playwright/test';
import { choose, finishWalk, startWalk, walkSpaces } from './helpers/walk';

/**
 * The walkthrough as a video, led by what it sees (owner's decisions, 29 nov
 * 2026):
 *
 *   - the camera fills the phone from the moment it opens, with a REC counter,
 *     and nobody scrolls to find it;
 *   - it says hello, asks the person's name, and asks where to start;
 *   - nobody lists the home first: after each space it asks where to go now,
 *     until the person says that is all;
 *   - each room is looked at first and guided only through what was seen, in
 *     the order it sits along the sweep, floor last;
 *   - the camera button is at the top of the home page.
 *
 * The scout is stubbed: what the model would say is the prompt's job and is
 * only checked with a key and a real room. This checks what the walkthrough
 * does with the answer.
 */

interface Payload {
  frames: string[];
  captions?: string[];
}

async function interceptAnalyze(page: Page): Promise<() => Payload | null> {
  let seen: Payload | null = null;
  await page.route('**/api/vision/analyze', async (route) => {
    seen = JSON.parse(route.request().postData() ?? '{}');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'test',
        analysis: {
          rooms: [], totalMinutes: 0, recommendedPros: 1, suppliesNeeded: [],
          condition: 'fair', confidence: 0.5, source: 'heuristic', warnings: [],
        },
        quote: { currency: 'USD', low: 100, high: 140 },
      }),
    });
  });
  return () => seen;
}

const SILENT = { questions: [], objects: [], clutter: 0, remark: null, scouted: true };

/** The bathroom's look: a mirror where the sweep began, a toilet further on, and no shower. */
const BATHROOM = {
  ...SILENT,
  objects: [
    { name: 'toilet', count: 1, confidence: 0.9, frame: 2 },
    { name: 'mirror', count: 1, confidence: 0.9, frame: 1 },
  ],
};

/**
 * The same bathroom, with where the look saw each thing — what the route
 * sends once the model gives places (lib/vision/tags.ts).
 */
const BATHROOM_PLACED = {
  ...BATHROOM,
  tags: [
    { name: 'mirror', label: 'Espejo', frame: 1, x: 0.3, y: 0.35 },
    { name: 'toilet', label: 'Inodoro', detail: 'manchas', frame: 2, x: 0.6, y: 0.7 },
  ],
};

/**
 * The same bathroom as the route sends it when the model's places are not
 * believable (GPT-4o put everything in the middle): named, pinned nowhere.
 */
const BATHROOM_UNPLACED = {
  ...BATHROOM,
  tags: [
    { name: 'toilet', label: 'Inodoro', detail: 'manchas' },
    { name: 'mirror', label: 'Espejo' },
  ],
};

/**
 * Does one step. A sweep waits at the doorway: started, then ended a moment
 * in; a close-up is taken with "Siguiente".
 */
async function next(page: Page, instruction: string) {
  await expect(page.getByText(instruction, { exact: true })).toBeVisible({ timeout: 20_000 });
  const start = page.getByRole('button', { name: 'Empezar el paneo' });
  if (await start.isVisible().catch(() => false)) {
    await start.click();
    // Past the lead-in, or the press that ends the sweep is taken for the
    // tail of the one that started it.
    await page.waitForTimeout(1500);
  }
  await page.getByRole('button', { name: /^Siguiente/ }).click();
}

async function stubScout(page: Page, bathroom: object = BATHROOM) {
  await page.route('**/api/vision/scout', (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body.roomType === 'bathroom' ? bathroom : SILENT),
    });
  });
}

test('the person chooses where to start, and a room is guided only through what was seen', async ({ page }) => {
  test.setTimeout(240_000);
  const payload = await interceptAnalyze(page);
  await stubScout(page);

  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Recorrido en video')).toBeVisible();
  await startWalk(page);

  // Asked, not assumed: nothing is filmed until the person says where.
  const chooser = page.getByTestId('choose-space');
  await expect(chooser).toContainText('¿Por qué parte de la casa empezamos?');
  await expect(chooser.getByRole('button', { name: 'Ya es todo' })).toHaveCount(0);
  await choose(page, 'Baño');

  // Looked at first…
  await next(page, 'Desde la puerta, haz un paneo lento de todo el baño.');
  // …then guided along the sweep: the mirror was where it began, the toilet
  // further on, the floor last. No shower was seen, so none is asked for.
  await next(page, 'Apunta al lavamanos y al espejo.');
  await next(page, 'Enfoca el inodoro de cerca, por dentro y por detrás.');
  await next(page, 'Por último, enfoca el suelo y las esquinas.');

  // Where now? The kitchen. Its look named nothing, so it keeps the fixed script.
  await expect(chooser).toContainText('¿A dónde vamos ahora?');
  await expect(chooser).toContainText('Ya grabado: Baño');
  await choose(page, 'Cocina');
  await next(page, 'Ponte en la puerta y haz un paneo lento de la cocina, de izquierda a derecha.');
  await expect(page.getByText('Ahora enfoca las encimeras y todo lo que haya encima.', { exact: true })).toBeVisible({ timeout: 20_000 });

  await walkSpaces(page, []);
  await page.getByRole('button', { name: /^Continuar/ }).click();
  await expect.poll(() => payload()?.frames.length ?? 0, { timeout: 20_000 }).toBeGreaterThan(0);

  const captions = payload()!.captions!;
  const bathroom = captions.filter((c) => c.startsWith('[bathroom-1]')).map((c) => c.replace(/^.* — | \(.*$/g, ''));
  // A sweep ended early keeps one frame or two, depending on the moment.
  expect([...new Set(bathroom)]).toEqual(['Vista general', 'Lavamanos y espejo', 'Inodoro', 'Suelo']);
  expect(captions.some((c) => c.includes('Ducha'))).toBe(false);
  // The bathroom was filmed first, so its frames come first.
  expect(captions[0].startsWith('[bathroom-1]')).toBe(true);
  expect(captions.some((c) => c.startsWith('[kitchen-1]'))).toBe(true);
});

test('the walk goes on until "ya es todo", and a missing space is added from the review', async ({ page }) => {
  test.setTimeout(300_000);
  const payload = await interceptAnalyze(page);
  await stubScout(page, SILENT);

  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await startWalk(page, { name: 'Ana' });

  // The same kind twice is two spaces, numbered.
  await choose(page, 'Baño');
  await walkSpaces(page, [], { until: page.getByTestId('choose-space') });
  await choose(page, 'Baño');
  await expect(page.getByText(/^Baño 2 · 1 de/)).toBeVisible();
  await walkSpaces(page, []);

  // "Ya es todo" came before the kitchen: added from the review, keeping both bathrooms.
  await expect(page.getByText('Baño 2', { exact: false }).first()).toBeVisible();
  await page.getByRole('button', { name: /Falta un espacio/ }).click();
  await expect(page.getByTestId('choose-space')).toContainText('¿A dónde vamos ahora?');
  await walkSpaces(page, ['Cocina']);

  await page.getByRole('button', { name: /^Continuar/ }).click();
  await expect.poll(() => payload()?.frames.length ?? 0, { timeout: 20_000 }).toBeGreaterThan(0);
  const spaces = new Set(payload()!.captions!.map((c) => c.match(/^\[([^\]]+)\]/)?.[1]));
  expect([...spaces]).toEqual(['bathroom-1', 'bathroom-2', 'kitchen-1']);
});

/** Speech both ways, headless: a recogniser fed by __say(), and a speaker that writes down what it says. */
async function fakeSpeech(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    const live: { started?: boolean; onresult?: (e: unknown) => void }[] = [];
    w.SpeechRecognition = class {
      started = false;
      continuous = false;
      interimResults = false;
      lang = '';
      onresult?: (e: unknown) => void;
      onend?: () => void;
      onerror?: () => void;
      constructor() {
        live.push(this);
      }
      start() {
        this.started = true;
      }
      stop() {
        this.started = false;
      }
      abort() {
        this.started = false;
      }
    };
    w.__say = (text: string) => {
      const r = live.filter((x) => x.started).pop();
      const result = Object.assign([{ transcript: text }], { isFinal: true });
      r?.onresult?.({ resultIndex: 0, results: [result] });
    };
    const spoken: string[] = [];
    w.__spoken = spoken;
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        speak: (u: { text: string; onend?: () => void }) => {
          spoken.push(u.text);
          u.onend?.();
        },
        cancel() {},
        getVoices: () => [],
        speaking: false,
        pending: false,
      },
    });
  });
}

test('the walk can be driven by voice: a name, a room, and "ya es todo"', async ({ page }) => {
  test.setTimeout(180_000);
  await fakeSpeech(page);
  await stubScout(page, SILENT);
  await interceptAnalyze(page);
  const say = (text: string) => page.evaluate((t) => (window as unknown as { __say: (s: string) => void }).__say(t), text);
  const spoken = () => page.evaluate(() => [...(window as unknown as { __spoken: string[] }).__spoken]);

  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Empezar el recorrido/ }).click();
  await expect(page.getByTestId('hello')).toBeVisible();

  // Each answer is repeated until it lands: what is heard while the phone is
  // still asking does not count, by design.
  await expect(async () => {
    await say('me llamo Ana');
    await expect(page.getByTestId('choose-space')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await expect.poll(spoken).toContainEqual(expect.stringContaining('Hola, Ana. Empezamos cuando quieras.'));

  await expect(async () => {
    await say('vamos a la cocina');
    await expect(page.getByText(/haz un paneo lento de la cocina/)).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });

  await walkSpaces(page, [], { until: page.getByTestId('choose-space') });
  await expect(async () => {
    await say('ya es todo');
    await expect(page.getByText('¿Está todo?', { exact: true })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });

  // Nothing said while the chooser was listening named a room.
  const asked = (await spoken()).filter((line) => /empezamos cuando|vamos ahora/i.test(line));
  expect(asked.length).toBeGreaterThanOrEqual(2);
  for (const line of asked) expect(line).not.toMatch(/cocina|baño|sala|habitaci|comedor/i);
});

test('leaving the app pauses the walk: quiet while away, the instruction again on the way back', async ({ page }) => {
  // A real kitchen, 30 nov 2026: out of the Replit app, the phone kept talking.
  test.setTimeout(120_000);
  await fakeSpeech(page);
  await stubScout(page, SILENT);
  const spoken = () => page.evaluate(() => [...(window as unknown as { __spoken: string[] }).__spoken]);
  const setHidden = (hidden: boolean) =>
    page.evaluate((h) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);

  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await startWalk(page);
  await choose(page, 'Cocina');
  await page.getByRole('button', { name: 'Empezar el paneo' }).click();
  // The sweep ends on its own, and the first close-up begins.
  const second = page.getByText(/^Cocina · 2 de/);
  await expect(second).toBeVisible({ timeout: 30_000 });

  // Away: not a word, and the walk stays where it was — past the reminder too.
  await setHidden(true);
  const before = (await spoken()).length;
  await page.waitForTimeout(20_000);
  expect(await spoken()).toHaveLength(before);
  await expect(second).toBeVisible();

  // Back: the same step, said again.
  await setHidden(false);
  await expect.poll(async () => (await spoken()).slice(before).join(' ')).toContain('encimeras');
  await expect(second).toBeVisible();
});

test('the remark about a room waits for the next one, and never rides on "where now?"', async ({ page }) => {
  test.setTimeout(120_000);
  await stubScout(page, { ...BATHROOM, remark: 'El baño se ve muy bien.' });

  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await startWalk(page);
  await choose(page, 'Baño');

  await next(page, 'Desde la puerta, haz un paneo lento de todo el baño.');
  await next(page, 'Apunta al lavamanos y al espejo.');
  await next(page, 'Enfoca el inodoro de cerca, por dentro y por detrás.');
  await next(page, 'Por último, enfoca el suelo y las esquinas.');

  // It asks, and only asks: the remark names the bathroom, and heard back
  // here it would add a second one.
  const chooser = page.getByTestId('choose-space');
  await expect(chooser).toContainText('¿A dónde vamos ahora?');
  await expect(page.getByText('El baño se ve muy bien.', { exact: false })).toHaveCount(0);
  await choose(page, 'Sala');

  // The remark opens the next room instead.
  await expect(page.getByTestId('walkthrough')).toContainText('El baño se ve muy bien.');
});

test('the camera fills the screen, counts like a video, and closes back to the start', async ({ page }) => {
  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Recorrido en video')).toBeVisible();
  await page.getByRole('button', { name: /Empezar el recorrido/ }).click();

  const walk = page.getByTestId('walkthrough');
  await expect(walk).toBeVisible();
  // Hello first, over the camera.
  await expect(page.getByTestId('hello')).toContainText('¿Cómo te llamas?');
  const viewport = page.viewportSize()!;
  const box = (await walk.locator('video').boundingBox())!;
  // The viewfinder is on the screen as it opens: no scrolling to find it.
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
  expect(box.width).toBeGreaterThan(viewport.width * 0.9);
  expect(box.height).toBeGreaterThan(viewport.height * 0.5);

  await expect(page.getByTestId('rec')).toContainText(/REC 0:0\d/);
  await expect(page.getByRole('button', { name: 'Tomar ya' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Cerrar el recorrido' }).first().click();
  await expect(walk).toHaveCount(0);
  await expect(page.getByText('Recorrido en video')).toBeVisible();
});

test('the camera is at the top of the home page, and opens the walkthrough straight away', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /Precio más exacto con la cámara/ }).click();
  await expect(page.getByText('Recorrido en video')).toBeVisible();

  // Back to the form: the camera is above the size questions, not under them.
  await page.getByRole('button', { name: /Volver al formulario/ }).click();
  const camera = await page.getByRole('button', { name: /Usa la cámara/ }).boundingBox();
  const rooms = await page.getByText('Habitaciones', { exact: true }).boundingBox();
  expect(camera!.y).toBeLessThan(rooms!.y);
});

test('what the look saw is pinned on the sweep, and "listo" there starts the close-ups instead of shooting', async ({ page }) => {
  // Owner's request, 21 dec 2026: labels in place, like a video of a model
  // tagging every watch on a flea-market table — without its prices.
  test.setTimeout(180_000);
  await fakeSpeech(page);
  await interceptAnalyze(page);
  await stubScout(page, BATHROOM_PLACED);
  const say = (text: string) => page.evaluate((t) => (window as unknown as { __say: (s: string) => void }).__say(t), text);
  const spoken = () => page.evaluate(() => [...(window as unknown as { __spoken: string[] }).__spoken]);

  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await startWalk(page);
  await choose(page, 'Baño');
  // A sweep long enough to keep more than one frame: the toilet is on the second.
  await expect(page.getByText('Desde la puerta, haz un paneo lento de todo el baño.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Empezar el paneo' }).click();
  await page.waitForTimeout(4000);
  await page.getByRole('button', { name: /^Siguiente/ }).click();

  // "Lo que vi": the sweep, each thing where it was seen, a ring on the first to film.
  const overview = page.getByTestId('seen-overview');
  await expect(overview).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('seen-count')).toContainText('Baño · 2 cosas vistas');
  await expect(overview.getByTestId('seen-tag')).toHaveCount(2);
  await expect(overview.getByTestId('seen-tag').filter({ hasText: 'Inodoro' })).toContainText('manchas');
  await expect(overview.getByTestId('seen-here')).toHaveText('Empezamos aquí');
  // No price and no minutes on any label: the price comes once, at the end.
  await expect(overview).not.toContainText(/\$|\bmin\b|minutos/);
  await expect.poll(spoken).toContainEqual(expect.stringContaining('Esto es lo que vi.'));

  // It waits for the person, however still the phone is held.
  await page.waitForTimeout(3000);
  await expect(overview).toBeVisible();
  await expect(page.getByRole('button', { name: /^Siguiente/ })).toHaveCount(0);

  // "Listo" here starts the close-ups. It does not photograph the doorway as
  // the mirror: the first close-up is current, and nothing is done yet.
  await say('listo');
  await expect(overview).toBeHidden({ timeout: 5000 });
  await expect(page.getByText('Apunta al lavamanos y al espejo.', { exact: true })).toBeVisible();
  const card = page.getByTestId('room-card');
  await expect(card.locator('[data-state="now"]')).toContainText('Lavamanos y espejo');
  await expect(card.locator('[data-state="done"]')).toHaveCount(0);
  await expect(card.locator('[data-state="next"]')).toHaveCount(2);

  // Taken: the card fills in, and the next row says what the look saw there.
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /^Siguiente/ }).click();
  await expect(page.getByText('Enfoca el inodoro de cerca, por dentro y por detrás.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(card.locator('[data-state="done"]')).toContainText('Lavamanos y espejo');
  await expect(card.locator('[data-state="now"]')).toContainText('Inodoro');
  await expect(card.locator('[data-state="now"]')).toContainText('manchas');
});

test('with nowhere to pin them, "Lo que vi" does not open, and the room card still says what was seen', async ({ page }) => {
  test.setTimeout(180_000);
  await interceptAnalyze(page);
  await stubScout(page, BATHROOM_UNPLACED);

  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await startWalk(page);
  await choose(page, 'Baño');
  await next(page, 'Desde la puerta, haz un paneo lento de todo el baño.');

  // Straight to the first close-up: labels piled in the middle of the photo
  // would say nothing.
  await expect(page.getByText('Apunta al lavamanos y al espejo.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('seen-overview')).toHaveCount(0);

  await next(page, 'Apunta al lavamanos y al espejo.');
  await expect(page.getByText('Enfoca el inodoro de cerca, por dentro y por detrás.', { exact: true })).toBeVisible({ timeout: 20_000 });
  const card = page.getByTestId('room-card');
  await expect(card.locator('[data-state="done"]')).toContainText('Lavamanos y espejo');
  await expect(card.locator('[data-state="now"]')).toContainText('Inodoro');
  await expect(card.locator('[data-state="now"]')).toContainText('manchas');
});
