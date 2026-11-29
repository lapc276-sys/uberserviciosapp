import { test, expect, type Page } from '@playwright/test';

/**
 * The walkthrough as a video, led by what it sees (owner's decision, 29 nov
 * 2026):
 *
 *   - the camera fills the phone from the moment it opens, with a REC counter,
 *     and nobody scrolls to find it;
 *   - the person chooses where to start;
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

async function next(page: Page, instruction: string) {
  await expect(page.getByText(instruction, { exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: /^Siguiente/ }).click();
}

test('the person chooses where to start, and a room is guided only through what was seen', async ({ page }) => {
  test.setTimeout(240_000);
  const payload = await interceptAnalyze(page);
  await page.route('**/api/vision/scout', (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body.roomType === 'bathroom' ? BATHROOM : SILENT),
    });
  });

  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('¿Qué espacios vamos a ver?')).toBeVisible();
  await page.getByRole('button', { name: 'Quitar Sala' }).click();
  await page.getByRole('button', { name: /Empezar el recorrido/ }).click();

  // Asked, not assumed: the kitchen is first in the plan, the person starts in the bathroom.
  const chooser = page.getByTestId('choose-space');
  await expect(chooser).toContainText('¿Por dónde empezamos?');
  await chooser.getByRole('button', { name: 'Baño', exact: true }).click();

  // Looked at first…
  await next(page, 'Desde la puerta, haz un paneo lento de todo el baño.');
  // …then guided along the sweep: the mirror was where it began, the toilet
  // further on, the floor last. No shower was seen, so none is asked for.
  await next(page, 'Apunta al lavamanos y al espejo.');
  await next(page, 'Enfoca el inodoro de cerca, por dentro y por detrás.');
  await next(page, 'Por último, enfoca el suelo y las esquinas.');

  // One space left: no question, straight on. The kitchen's look named
  // nothing, so it keeps the fixed script.
  await next(page, 'Ponte en la puerta y haz un paneo lento de la cocina, de izquierda a derecha.');
  await expect(page.getByText('Ahora enfoca las encimeras y todo lo que haya encima.', { exact: true })).toBeVisible({ timeout: 20_000 });

  const deadline = Date.now() + 150_000;
  while (!(await page.getByText('¿Está todo?').isVisible().catch(() => false))) {
    if (Date.now() > deadline) throw new Error('never reached the review');
    const shoot = page.getByRole('button', { name: /^Siguiente/ });
    if (await shoot.isVisible().catch(() => false)) await shoot.click({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
  }
  await page.getByRole('button', { name: /^Continuar/ }).click();
  await expect.poll(() => payload()?.frames.length ?? 0, { timeout: 20_000 }).toBeGreaterThan(0);

  const captions = payload()!.captions!;
  const bathroom = captions.filter((c) => c.startsWith('[bathroom-1]')).map((c) => c.replace(/^.* — | \(.*$/g, ''));
  expect(bathroom).toEqual(['Vista general', 'Lavamanos y espejo', 'Inodoro', 'Suelo']);
  expect(captions.some((c) => c.includes('Ducha'))).toBe(false);
  // The bathroom was filmed first, so its frames come first.
  expect(captions[0].startsWith('[bathroom-1]')).toBe(true);
  expect(captions.some((c) => c.startsWith('[kitchen-1]'))).toBe(true);
});

test('the remark about a room waits for the next one, and never rides on "where now?"', async ({ page }) => {
  test.setTimeout(120_000);
  await page.route('**/api/vision/scout', (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    const reply = body.roomType === 'bathroom' ? { ...BATHROOM, remark: 'El baño se ve muy bien.' } : SILENT;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reply) });
  });

  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('¿Qué espacios vamos a ver?')).toBeVisible();
  await page.getByRole('button', { name: /Empezar el recorrido/ }).click();
  await page.getByTestId('choose-space').getByRole('button', { name: 'Baño', exact: true }).click();

  await next(page, 'Desde la puerta, haz un paneo lento de todo el baño.');
  await next(page, 'Apunta al lavamanos y al espejo.');
  await next(page, 'Enfoca el inodoro de cerca, por dentro y por detrás.');
  await next(page, 'Por último, enfoca el suelo y las esquinas.');

  // Two spaces left, so it asks, and only asks: the remark names the
  // bathroom, and heard back here it would choose a room.
  const chooser = page.getByTestId('choose-space');
  await expect(chooser).toContainText('¿A qué espacio vamos ahora?');
  await expect(page.getByText('El baño se ve muy bien.', { exact: false })).toHaveCount(0);
  await chooser.getByRole('button', { name: 'Sala', exact: true }).click();

  // The remark opens the next room instead.
  await expect(page.getByTestId('walkthrough')).toContainText('El baño se ve muy bien.');
});

test('the camera fills the screen, counts like a video, and closes back to the start', async ({ page }) => {
  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('¿Qué espacios vamos a ver?')).toBeVisible();
  for (const label of ['Baño', 'Sala']) await page.getByRole('button', { name: `Quitar ${label}` }).click();
  await page.getByRole('button', { name: /Empezar el recorrido/ }).click();

  const walk = page.getByTestId('walkthrough');
  await expect(walk).toBeVisible();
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
  await expect(page.getByText('¿Qué espacios vamos a ver?')).toBeVisible();
});

test('the camera is at the top of the home page, and opens the walkthrough straight away', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /Precio más exacto con la cámara/ }).click();
  await expect(page.getByText('¿Qué espacios vamos a ver?')).toBeVisible();

  // Back to the form: the camera is above the size questions, not under them.
  await page.getByRole('button', { name: /Volver al formulario/ }).click();
  const camera = await page.getByRole('button', { name: /Usa la cámara/ }).boundingBox();
  const rooms = await page.getByText('Habitaciones', { exact: true }).boundingBox();
  expect(camera!.y).toBeLessThan(rooms!.y);
});
