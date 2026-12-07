import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';

/**
 * Cotización → resultado, in a browser: /admin/resultados and the customer's
 * "¿Te gustó cómo quedó?" page.
 *
 * What only a browser can check: that a tap on "Book" under a camera price
 * reaches the dashboard as a wish and not as a yes; that the owner's buttons
 * change the card; that the link the owner sends opens in a browser that has
 * never logged in, and the customer's answer there beats the owner's; that a
 * link with one character changed, or without its token, does not exist; and
 * that the team's own /pilot captures stay off the dashboard.
 *
 * Runs on the demo analyzer (no OPENAI_API_KEY), so every quote here is a
 * demo quote: shown on its card, left out of the tiles — the cards are what
 * this checks. The admin parts need ADMIN_EMAIL / ADMIN_PASSWORD (environment
 * or .env.local) and are skipped without them.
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

async function logIn(page: Page, login: { email: string; password: string }) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const status = await page.evaluate(async ({ email, password }) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    return res.status;
  }, login);
  expect(status).toBe(200);
}

/** A JPEG that is only headers: the demo analyzer never decodes a pixel. */
function jpeg(): string {
  const bytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x80, 0x02, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

async function makeQuote(request: APIRequestContext, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await request.post('/api/vision/analyze', {
    data: {
      frames: [jpeg(), jpeg(), jpeg(), jpeg()],
      serviceSlug: 'house-cleaning',
      city: 'Brooklyn',
      brief: { name: 'Marta Resultado', lang: 'es' },
      ...extra,
    },
  });
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(typeof body.id).toBe('string');
  return body.id as string;
}

test('the owner marks a quote, sends the link, and the customer\'s own answer wins', async ({ page, browser, request }) => {
  const login = adminLogin();
  test.skip(!login, 'needs ADMIN_EMAIL / ADMIN_PASSWORD');

  const id = await makeQuote(request);
  // The tap on "Agendar" under the price: no token, just the quote's id.
  const tap = await request.post('/api/quote-events', { data: { analysisId: id, kind: 'booking_intent' } });
  expect(tap.status()).toBe(204);
  // And nobody without a session can mark it taken.
  const forged = await request.post(`/api/admin/quotes/${id}/outcome`, { data: { kind: 'accepted' } });
  expect(forged.status()).toBe(401);

  await logIn(page, login!);
  await page.goto('/admin/resultados', { waitUntil: 'domcontentloaded' });
  const card = page.getByTestId(`outcome-${id}`);
  await expect(card).toBeVisible();
  await expect(card.getByText('demostración')).toBeVisible();
  await expect(card.getByTestId('accepted')).toHaveText('Quiso agendar (tocó el botón para reservar)');
  // No job yet: nothing to time, nobody to ask whether they liked it.
  await expect(card.getByTestId('duration')).toHaveCount(0);
  await expect(card.getByTestId('satisfied')).toHaveCount(0);
  await expect(page.getByTestId(`feedback-link-${id}`)).toHaveCount(0);
  await expect(page.getByTestId(`mark-satisfied-${id}`)).toHaveCount(0);

  // What the owner heard in WhatsApp.
  await page.getByTestId(`mark-accepted-${id}`).click();
  await expect(card.getByTestId('accepted')).toHaveText('Aceptó (lo marcaste tú)');
  await expect(card.getByTestId('duration')).toHaveText('Duración: sin medir');
  await expect(card.getByTestId('satisfied')).toHaveText('¿Le gustó? Sin respuesta');
  await page.getByTestId(`mark-satisfied-${id}`).click();
  await expect(card.getByTestId('satisfied')).toHaveText('Le gustó (lo marcaste tú)');

  // The link the owner sends, opened where nobody ever logged in.
  const link = page.getByTestId(`feedback-link-${id}`);
  await expect(link).toHaveAttribute('data-url', /\/opinion\//);
  const url = (await link.getAttribute('data-url'))!;
  expect(url).toContain(`/opinion/${id}?t=`);

  const stranger = await browser.newContext();
  try {
    const phone = await stranger.newPage();
    await phone.goto(url, { waitUntil: 'domcontentloaded' });
    await expect(phone.getByRole('heading', { name: 'Hola, Marta Resultado. ¿Te gustó cómo quedó la limpieza?' })).toBeVisible();
    await phone.getByRole('button', { name: 'No del todo' }).click();
    await phone.getByRole('textbox').fill('Faltó el horno por dentro.');
    await phone.getByRole('button', { name: 'Enviar' }).click();
    await expect(phone.getByTestId('feedback-done')).toBeVisible();

    // One character changed is no link at all, and neither is no token.
    const token = new URL(url).searchParams.get('t')!;
    const bent = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    const wrong = await phone.goto(`/opinion/${id}?t=${encodeURIComponent(bent)}`);
    expect(wrong?.status()).toBe(404);
    const bare = await phone.goto(`/opinion/${id}`);
    expect(bare?.status()).toBe(404);
  } finally {
    await stranger.close();
  }

  // The customer said otherwise, and the customer is who it is about.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(card.getByTestId('satisfied')).toHaveText('No le gustó (lo dijo el cliente)');
  await expect(card.getByText('“Faltó el horno por dentro.”')).toBeVisible();
  await expect(card.getByTestId('accepted')).toHaveText('Aceptó (lo marcaste tú)');
});

test('a tap on "Book this clean" under a camera price reaches the dashboard as a wish', async ({ page, request }) => {
  const login = adminLogin();
  test.skip(!login, 'needs ADMIN_EMAIL / ADMIN_PASSWORD');

  await page.goto('/quote/video', { waitUntil: 'domcontentloaded' });
  // Two real photos, drawn here: the upload path decodes them.
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#c8b8a0';
    ctx.fillRect(0, 0, 320, 240);
    ctx.fillStyle = '#556677';
    ctx.fillRect(40, 60, 120, 140);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const analyzed = page.waitForResponse((r) => r.url().endsWith('/api/vision/analyze'));
  await page.locator('input[type="file"]').setInputFiles([
    { name: 'cocina-1.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') },
    { name: 'cocina-2.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') },
  ]);
  const { id } = (await (await analyzed).json()) as { id: string };
  expect(typeof id).toBe('string');

  // A beacon's body is not readable from here; what it did shows on the
  // dashboard below, which is the part that matters.
  const beacon = page.waitForRequest((r) => r.url().endsWith('/api/quote-events') && r.method() === 'POST');
  await page.getByRole('link', { name: /Book this clean/ }).click();
  await beacon;
  await page.waitForURL(/\/book\?service=/);

  await logIn(page, login!);
  await page.goto('/admin/resultados', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId(`outcome-${id}`).getByTestId('accepted')).toHaveText('Quiso agendar (tocó el botón para reservar)');

  // The team filming at /pilot is not a customer being quoted.
  const pilot = await makeQuote(request, { purpose: 'pilot' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId(`outcome-${id}`)).toBeVisible();
  await expect(page.getByTestId(`outcome-${pilot}`)).toHaveCount(0);
});
