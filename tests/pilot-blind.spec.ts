import { test, expect } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';

/**
 * The pilot rates each room before it shows what the model said.
 *
 * What can only be checked in a browser: that nothing of the model's answer
 * — its numbers, the "(AI: 60)" that used to sit beside each slider, the
 * plan that names its products — is on screen before every level is chosen;
 * that the label cannot be changed once it is; that the time boxes are not
 * printed under the prediction; and that the sample reaches the admin page
 * counted as blind. lib/vision/labeling.ts says why each of those matters.
 *
 * Runs on the demo analyzer (no OPENAI_API_KEY): four stills make two rooms.
 * Needs the admin login (ADMIN_EMAIL / ADMIN_PASSWORD, from the environment
 * or .env.local); skipped without it.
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

/** Headers only: the demo analyzer never decodes a pixel, and the route checks the type and size. */
function still(i: number): { name: string; mimeType: string; buffer: Buffer } {
  const bytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x80, 0x02, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    ...Array.from({ length: 64 }, (_, k) => (k + i) % 256),
    0xff, 0xd9,
  ]);
  return { name: `room-${i}.jpg`, mimeType: 'image/jpeg', buffer: bytes };
}

test('the pilot rates each room before it shows what the model said', async ({ page }) => {
  const login = adminLogin();
  test.skip(!login, 'needs ADMIN_EMAIL and ADMIN_PASSWORD');

  // Speech recognition does not exist headless: a stand-in fed by __say().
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
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const status = await page.evaluate(async ({ email, password }) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    return res.status;
  }, login!);
  expect(status).toBe(200);

  await page.goto('/pilot', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /Continue/ }).click();
  await page.getByPlaceholder('Customer name').fill('Ana Prueba');
  await page.getByText('The customer agreed to a video walkthrough for this quote.').click();
  await page.getByRole('button', { name: /Continue/ }).click();

  await page.locator('input[type=file][accept="video/*,image/*"]').first().setInputFiles([0, 1, 2, 3].map(still));

  await expect(page.getByRole('heading', { name: 'Califica cada cuarto' })).toBeVisible();
  const groups = page.getByRole('radiogroup');
  await expect(groups).toHaveCount(14);

  // Nothing of the model's answer before the rating.
  await expect(page.getByText(/IA: nivel/)).toHaveCount(0);
  await expect(page.getByText(/\(AI: /)).toHaveCount(0);
  await expect(page.getByText('Plan del trabajo')).toHaveCount(0);
  const reveal = page.getByTestId('reveal');
  await expect(reveal).toBeDisabled();
  await expect(reveal).toHaveText(/Faltan 14/);

  // A level said out loud is a level: "grasa tres" on the room in focus.
  await page.getByRole('button', { name: 'Start voice control' }).click();
  await page.evaluate(() => (window as unknown as { __say: (t: string) => void }).__say('grasa tres'));
  const grease = page.getByTestId('rate-0-grease');
  await expect(grease.getByRole('radio', { name: '3', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(reveal).toHaveText(/Faltan 13/);
  await page.getByRole('button', { name: 'Stop voice control' }).click();

  const count = await groups.count();
  for (let i = 0; i < count; i++) {
    const group = groups.nth(i);
    if ((await group.getByRole('radio', { checked: true }).count()) === 0) {
      await group.getByRole('radio', { name: '2', exact: true }).click();
    }
  }

  await expect(reveal).toBeEnabled();
  await reveal.click();

  await expect(page.getByRole('heading', { name: 'Tú y la IA' })).toBeVisible();
  await expect(page.getByTestId('blind-agreement')).toBeVisible();
  await expect(page.getByTestId('ai-0-grease')).toHaveText(/IA: nivel \d \(\d+\)/);
  // The label is fixed now: no tapping, no voice, no adding rooms.
  await expect(grease.getByRole('radio', { name: '5', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Start voice control' })).toHaveCount(0);
  await expect(page.getByText('Añadir un cuarto que la IA no vio')).toHaveCount(0);
  // The plan, without the minutes the crew would work to.
  await expect(page.getByText('Plan del trabajo')).toBeVisible();
  await expect(page.getByText(/con las manos/)).toHaveCount(0);

  await page.getByRole('button', { name: /Continue/ }).click();
  await page.getByRole('button', { name: 'Skip for now' }).click();

  await expect(page.getByRole('heading', { name: 'How long did it take?' })).toBeVisible();
  await expect(page.getByText('The AI predicted')).toHaveCount(0);
  await page.locator('#task-min').fill('100');
  await page.locator('#site-min').fill('130');
  await page.getByRole('button', { name: /Save sample/ }).click();

  await expect(page.getByRole('heading', { name: 'Sample saved' })).toBeVisible();
  await expect(page.getByText('Mismo nivel que la IA')).toBeVisible();
  await expect(page.getByText('Puerta a puerta', { exact: true })).toBeVisible();

  await page.goto('/admin/vision', { waitUntil: 'networkidle' });
  const tile = page.locator('div', { has: page.getByText('Etiquetas a ciegas', { exact: true }) }).last();
  await expect(tile).toContainText(/[1-9]\d*/);
  await expect(page.getByText(/puerta a puerta, [1-9]/)).toBeVisible();
});
