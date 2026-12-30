import { test, expect, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';

/**
 * Effort, end to end, on the job timer in hands-free mode: the phone counts
 * steps from its accelerometer while a room is open, the room keeps them,
 * and "¿qué tan duro fue?" at "Me voy" reaches the job.
 *
 * The motion is synthetic — a walk at two steps a second, dispatched as
 * DeviceMotionEvents in real time — because the fake camera has no
 * accelerometer. It proves the chain (sensor → counter → room → server →
 * summary), not that the thresholds suit a real cleaner: that needs a real
 * job counted by hand (tests/motion.test.ts says the same).
 *
 * Needs the admin login (ADMIN_EMAIL / ADMIN_PASSWORD, environment or
 * .env.local); skipped without it.
 */

function adminLogin(): { email: string; password: string } | null {
  const env: Record<string, string | undefined> = { ...process.env };
  if ((!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) && existsSync('.env.local')) {
    for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
      const m = line.match(/^(ADMIN_EMAIL|ADMIN_PASSWORD)=(.*)$/);
      if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  return env.ADMIN_EMAIL && env.ADMIN_PASSWORD ? { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD } : null;
}

async function say(page: Page, text: string) {
  await page.evaluate((t) => (window as unknown as { __say: (t: string) => void }).__say(t), text);
}

/** A walk at `hz` footfalls a second, as the phone's accelerometer would report it, for `seconds`. */
async function walk(page: Page, seconds: number, hz = 2) {
  await page.evaluate(
    ({ seconds, hz }) =>
      new Promise<void>((resolve) => {
        const t0 = performance.now();
        const timer = setInterval(() => {
          const s = (performance.now() - t0) / 1000;
          const y = 9.81 + 2.5 * Math.sin(2 * Math.PI * hz * s);
          window.dispatchEvent(
            new DeviceMotionEvent('devicemotion', { accelerationIncludingGravity: { x: 0, y, z: 0 }, interval: 16 }),
          );
          if (s >= seconds) {
            clearInterval(timer);
            resolve();
          }
        }, 16);
      }),
    { seconds, hz },
  );
}

/**
 * A recognizer fed by __say(), a fresh quote, and its job opened hands-free
 * with the kitchen running.
 */
async function startInKitchen(page: Page, login: { email: string; password: string }) {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    const live: { started?: boolean; onresult?: (e: unknown) => void }[] = [];
    w.SpeechRecognition = class {
      started = false;
      onresult?: (e: unknown) => void;
      onend?: () => void;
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
  });
  page.on('dialog', (d) => d.accept());

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const analysisId = await page.evaluate(async ({ email, password }) => {
    const frames = Array.from({ length: 4 }, (_, i) => {
      const c = document.createElement('canvas');
      c.width = 64;
      c.height = 48;
      const g = c.getContext('2d')!;
      g.fillStyle = `hsl(${i * 70},60%,50%)`;
      g.fillRect(0, 0, 64, 48);
      return c.toDataURL('image/jpeg', 0.7);
    });
    const quote = await (
      await fetch('/api/vision/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ frames, serviceSlug: 'house-cleaning' }),
      })
    ).json();
    await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
    return quote.id as string;
  }, login);

  await page.goto(`/pilot/tiempo?analysis=${analysisId}`, { waitUntil: 'networkidle' });
  const other = page.getByRole('button', { name: /Cerrar ese y empezar este/ });
  if (await other.isVisible().catch(() => false)) await other.click();
  await expect(page.getByRole('heading', { name: 'Este trabajo' })).toBeVisible();

  await page.getByRole('button', { name: /Manos libres/ }).click();
  const consent = page.getByTestId('hands-free-consent');
  await consent.getByRole('checkbox').check();
  await consent.getByRole('button', { name: /Acepto y activo|Activar manos libres/ }).click();

  await page.getByRole('button', { name: /Llegué/ }).click();
  await expect(page.getByText(/Grabando/)).toBeVisible({ timeout: 20_000 });
  await say(page, 'cocina');
  await expect(page.getByTestId('heard')).toContainText('Cocina');
}

test('hands-free counts the steps of a room, and "¿qué tan duro fue?" reaches the job', async ({ page }) => {
  test.setTimeout(120_000);
  const login = adminLogin();
  test.skip(!login, 'needs ADMIN_EMAIL and ADMIN_PASSWORD');

  await startInKitchen(page, login!);

  // Eight seconds of walking at two steps a second: about 16 steps.
  await walk(page, 8);

  await page.getByRole('button', { name: 'Me voy' }).click();
  const effort = page.getByTestId('effort');
  await expect(effort).toContainText('¿Qué tan duro fue hoy?');
  await expect(effort).toContainText('no cambia ningún precio');
  await effort.getByRole('button', { name: '6', exact: true }).click();
  await expect(effort.getByRole('button', { name: '6', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'No, todo bien' }).click();

  await expect(page.getByText('Trabajo guardado')).toBeVisible({ timeout: 60_000 });
  const summary = page.getByTestId('effort-summary');
  await expect(summary).toContainText('6 de 10');
  const counted = await summary.innerText();
  const steps = Number(counted.match(/Pasos · inclinaciones\s*([\d,.]+)/)?.[1]?.replace(/[,.]/g, ''));
  expect(steps, counted).toBeGreaterThanOrEqual(12);
  expect(steps, counted).toBeLessThanOrEqual(18);
  // The kitchen kept its own count.
  await expect(page.getByText(/\d+ pasos/).first()).toBeVisible();
});

test('two commands spoken back to back do not count the same steps twice', async ({ page }) => {
  test.setTimeout(120_000);
  const login = adminLogin();
  test.skip(!login, 'needs ADMIN_EMAIL and ADMIN_PASSWORD');

  await startInKitchen(page, login!);
  await walk(page, 6);

  // Slow signal: every save takes a second and a half, so the second command
  // is spoken while the first is still on its way. Both used to count their
  // steps from the same starting point, and the kitchen and the oven each
  // claimed the same walk.
  await page.route('**/api/activity**', async (route) => {
    if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await say(page, 'horno');
  await say(page, 'termino');

  await page.getByRole('button', { name: 'Me voy' }).click({ timeout: 20_000 });
  await page.getByRole('button', { name: 'No, todo bien' }).click({ timeout: 20_000 });
  await expect(page.getByText('Trabajo guardado')).toBeVisible({ timeout: 60_000 });

  const total = Number(
    (await page.getByTestId('effort-summary').innerText()).match(/Pasos · inclinaciones\s*([\d,.]+)/)?.[1]?.replace(/[,.]/g, ''),
  );
  const rooms = page.getByText('Por cuarto').locator('xpath=..');
  await expect(rooms.getByRole('listitem')).toHaveCount(2);
  const perRoom = [...(await rooms.innerText()).matchAll(/([\d,.]+) pasos/g)].map((m) => Number(m[1].replace(/[,.]/g, '')));
  expect(total).toBeGreaterThanOrEqual(8);
  expect(perRoom.length, await rooms.innerText()).toBeGreaterThanOrEqual(1);
  expect(perRoom.reduce((a, b) => a + b, 0), `${perRoom.join(' + ')} of ${total}`).toBeLessThanOrEqual(total);
});

test('hands-free turned off halfway: the steps are left out, not half counted', async ({ page }) => {
  test.setTimeout(120_000);
  const login = adminLogin();
  test.skip(!login, 'needs ADMIN_EMAIL and ADMIN_PASSWORD');

  await startInKitchen(page, login!);
  await walk(page, 5);
  await page.getByRole('button', { name: /Apagar manos libres/ }).click();
  await expect(page.getByRole('button', { name: /Activar manos libres/ })).toBeVisible();
  // The phone goes in a pocket, and hears some of the walking and not the rest.
  await walk(page, 2);

  await page.getByRole('button', { name: 'Me voy' }).click();
  await page.getByTestId('effort').getByRole('button', { name: '4', exact: true }).click();
  await page.getByRole('button', { name: 'No, todo bien' }).click();
  await expect(page.getByText('Trabajo guardado')).toBeVisible({ timeout: 60_000 });

  // How hard it was is kept. The steps are empty: a number would be read as
  // the whole job's.
  const summary = page.getByTestId('effort-summary');
  await expect(summary).toContainText('4 de 10');
  await expect(summary).not.toContainText('Pasos');
  await expect(page.getByText(/\d+ pasos/)).toHaveCount(0);
});
