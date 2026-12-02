import { test, expect, type Page } from '@playwright/test';
import { choose, finishWalk, startWalk, walkSpaces } from './helpers/walk';

/**
 * The talking parts of the walkthrough, end to end, on the customer's page.
 *
 * What is under test is what reaches the company: a yes to the oven has to
 * reach the price, a yes to "¿te contactamos para arreglarlo?" has to reach
 * the message, and the closing chat — day, products, vacuum — has to arrive
 * with the lead instead of costing a phone call. Each of those is a place
 * where an answer can be asked for, shown as recorded, and then silently
 * dropped on the way out, which is exactly what happened to the room answers
 * on the hosted page.
 *
 * The scout is stubbed with one broken cabinet and one oven, so the questions
 * do not depend on a model; the analyzer is stubbed so the price does not.
 */

const REMARK = 'La cocina está bastante bien. Lo que más trabajo va a dar es la campana, que tiene grasa; ahí vamos a poner énfasis.';

const SCOUT = {
  remark: REMARK,
  questions: [
    {
      id: 'kitchen:repair',
      kind: 'repair',
      damage: ['cabinet'],
      roomType: 'kitchen',
      prompt: 'Veo un gabinete o un cajón roto. ¿Quieres que te contactemos para arreglar eso también?',
      extraMinutes: 0,
      yes: 'surface',
    },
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

let scoutLang: string | undefined;

async function stubModel(page: Page): Promise<() => Record<string, any> | null> {
  let seen: Record<string, any> | null = null;
  await page.route('**/api/vision/scout', (route) => {
    scoutLang = JSON.parse(route.request().postData() ?? '{}').lang;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SCOUT) });
  });
  await page.route('**/api/vision/analyze', async (route) => {
    seen = JSON.parse(route.request().postData() ?? '{}');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'test',
        analysis: {
          rooms: [], totalMinutes: 120, recommendedPros: 1, suppliesNeeded: [],
          condition: 'fair', confidence: 0.5, source: 'heuristic', warnings: [],
        },
        quote: { currency: 'USD', low: 100, high: 140, totalLow: 109, totalHigh: 152 },
      }),
    });
  });
  return () => seen;
}

test('answers in the rooms and the closing chat reach the price and the message', async ({ page }) => {
  test.setTimeout(240_000);
  const payload = await stubModel(page);

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Usa la cámara|Use your camera/ }).click();
  await expect(page.getByText('Recorrido en video')).toBeVisible();

  // Hello, with a name; then one kitchen, so the walk is short.
  await startWalk(page, { name: 'Ana' });
  await choose(page, 'Cocina');

  // Shoot until the room's questions come up as the kitchen is left.
  const questions = page.getByText(/Antes de seguir/);
  await walkSpaces(page, [], { until: questions });

  // The room's remark is on the card — the bot says it before the first question.
  await expect(page.getByText(REMARK)).toBeVisible();
  // The scout was asked in the walkthrough's language.
  expect(scoutLang).toBe('es');

  // The repair question comes first, and neither is pre-answered.
  await expect(page.getByText(/gabinete o un cajón roto/)).toBeVisible();
  await expect(page.getByText(/horno por dentro/)).toBeVisible();
  await page.getByRole('button', { name: 'Sí', exact: true }).nth(0).click();
  await page.getByRole('button', { name: 'Sí', exact: true }).nth(1).click();
  await page.getByRole('button', { name: /^Seguir/ }).click();

  // Asked where to go now; that was everything.
  await finishWalk(page);
  await expect(page.getByText('¿Está todo?')).toBeVisible();
  await page.getByRole('button', { name: /^Continuar/ }).click();

  // The closing chat: the home first, then the visit — and it says none of it
  // changes the price.
  await expect(page.getByText('Ya casi está')).toBeVisible();
  await expect(page.getByText(/Nada de esto cambia el precio/)).toBeVisible();
  await page.getByRole('button', { name: 'No hay niños', exact: true }).click();
  await page.getByRole('button', { name: 'Perro', exact: true }).click();
  await page.getByRole('button', { name: 'Hace tiempo que no', exact: true }).click();
  await page.getByRole('button', { name: 'Esta semana', exact: true }).click();
  await page.getByRole('button', { name: 'Por la mañana', exact: true }).click();
  await page.getByRole('button', { name: 'Ecológicos', exact: true }).click();
  await page.getByRole('button', { name: /Tengo, pueden usarlos/ }).click();
  await page.getByRole('button', { name: /^Seguir/ }).click();

  await expect(page.getByText('¿Qué tan a fondo lo quieres?')).toBeVisible();
  await page.getByRole('button', { name: /A fondo/ }).click();

  await expect.poll(() => payload()?.serviceSlug, { timeout: 20_000 }).toBe('deep-cleaning');
  const sent = payload()!;

  // The yes to the oven reaches the price; the yes to the cabinet does not —
  // a repair is a lead, never minutes.
  expect(sent.depthChoices).toEqual({ 'kitchen:oven': 'deep' });
  // "Ecológicos" reaches the crew plan.
  expect(sent.products).toBe('eco');
  // Who the customer is, and who lives there, never reaches the model or the
  // price. It travels in `brief` alone, which the server stores for the job
  // report and never hands to the analyzer — tests/report.test.ts spies on
  // the analyzer to prove it. Everything else in the request stays clean.
  // (Frames left out of the search: base64 spells "Ana" by chance.)
  const { frames: _frames, brief, ...words } = sent;
  const toModel = JSON.stringify(words);
  for (const personal of ['Ana', 'perro', 'dog', 'Mascotas', 'Niños', 'kids', 'hace tiempo', 'rarely']) {
    expect(toModel).not.toContain(personal);
  }
  // The brief carries it, for the people doing the job.
  expect(brief).toMatchObject({
    name: 'Ana',
    lang: 'es',
    visit: { kids: false, pets: 'dog', frequency: 'rarely', when: 'this_week', timeOfDay: 'morning', products: 'eco', tools: 'customer' },
    repairs: [{ place: 'Cocina', items: ['gabinete o cajón roto'] }],
  });

  // And everything said reaches the owner, when there is a WhatsApp to send to.
  // The booking button specifically — the page header has WhatsApp links too.
  const book = page.getByRole('link', { name: /Agendar por WhatsApp|Book on WhatsApp/ });
  if (await book.count()) {
    const message = decodeURIComponent((await book.getAttribute('href')) ?? '');
    expect(message).toContain('soy Ana');
    expect(message).toContain('Cocina');
    expect(message).toContain('esta semana, por la mañana');
    expect(message).toContain('ecológicos');
    expect(message).toContain('gabinete o cajón roto (Cocina)');
    expect(message).toContain('Niños en casa: no.');
    expect(message).toContain('Mascotas: perro.');
    expect(message).toContain('Cada cuánto se limpia: hace tiempo que no.');
    // The questionnaire's untouched defaults must not describe a filmed home.
    expect(message).not.toContain('1 hab y 1 baño');
  }
});
