import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { choose, finishWalk, startWalk, walkSpaces } from './helpers/walk';

/**
 * The job report, in a browser: what the company and the cleaner read before
 * saying yes to a job.
 *
 * What only a browser can check: that the page does not exist for anybody
 * without an admin session or a link made for that report; that the link the
 * admin hands out opens it in a browser that has never logged in, and opens
 * nothing else; that what the customer said in the walkthrough — the name,
 * the dog, the broken cabinet, what they typed — actually arrives on it; and
 * that nothing on it is money or a minute count per room.
 *
 * Runs on the demo analyzer (no OPENAI_API_KEY). The admin parts need
 * ADMIN_EMAIL / ADMIN_PASSWORD (environment or .env.local) and are skipped
 * without them.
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

const NAME = 'Zoe Informe';

async function makeAnalysis(request: APIRequestContext, name = NAME): Promise<string> {
  const res = await request.post('/api/vision/analyze', {
    data: {
      frames: [jpeg(), jpeg(), jpeg(), jpeg(), jpeg(), jpeg()],
      serviceSlug: 'house-cleaning',
      city: 'Brooklyn',
      brief: {
        name,
        request: 'Los zócalos del pasillo, por favor.',
        visit: { kids: true, pets: 'dog', frequency: 'monthly', tools: 'bring' },
        lang: 'es',
      },
    },
  });
  expect(res.status()).toBe(200);
  const body = await res.json();
  // The customer's words are stored, not echoed back to the browser.
  expect(JSON.stringify(body)).not.toContain(NAME);
  expect(typeof body.id).toBe('string');
  return body.id as string;
}

test('without an admin session or its own link, a report does not exist', async ({ request }) => {
  const id = await makeAnalysis(request);
  for (const path of [`/informe/${id}`, `/informe/${id}?t=`, `/informe/${id}?t=abc.def`, `/informe/${id}?t=zzzzzz.${'A'.repeat(43)}`]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(404);
    expect(await res.text()).not.toContain(NAME);
  }
});

test('the admin opens the report and hands out a link that opens it, and only it', async ({ page, browser, request }) => {
  const login = adminLogin();
  test.skip(!login, 'needs ADMIN_EMAIL and ADMIN_PASSWORD');

  const id = await makeAnalysis(request);
  const other = await makeAnalysis(request, 'Otra Persona');
  await logIn(page, login!);

  // From the analyses table, where the company finds it.
  await page.goto('/admin/vision', { waitUntil: 'domcontentloaded' });
  await page.locator(`a[href="/informe/${id}"]`).click();
  const report = page.getByTestId('job-report');
  await expect(report).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Limpieza de casa' })).toBeVisible();
  await expect(report.getByText(`Cliente: ${NAME}`)).toBeVisible();
  await expect(page.getByTestId('report-demo')).toBeVisible();
  await expect(page.getByTestId('report-hours')).toContainText(/Unas \d/);
  await expect(page.getByTestId('report-summary')).toContainText(/trabajo/);
  await expect(page.getByTestId('report-request')).toHaveText('Los zócalos del pasillo, por favor.');
  const household = page.getByTestId('report-household');
  await expect(household).toContainText('Mascotas');
  await expect(household).toContainText('Perro');
  await expect(household).toContainText('Hay que llevarlos');

  // No money, and no minutes on any room: rooms are ranked, never timed.
  expect(await report.innerText()).not.toMatch(/\$|USD/);
  const rooms = page.getByTestId('report-room');
  expect(await rooms.count()).toBeGreaterThan(0);
  for (const text of await rooms.allInnerTexts()) expect(text).not.toMatch(/\bmin\b/);
  // The plan opens without its clock.
  const plan = page.getByText(/Ver el plan del trabajo/);
  if (await plan.count()) {
    await plan.click();
    await expect(page.getByText('Plan del trabajo', { exact: true })).toBeVisible();
    await expect(page.getByText(/con las manos/)).toHaveCount(0);
  }

  // The link for the team.
  const url = await page.getByTestId('team-link-url').inputValue();
  expect(url).toMatch(new RegExp(`/informe/${id}\\?t=[0-9a-z]+\\.[A-Za-z0-9_-]+$`));

  // A browser that has never logged in: the report opens, with nothing to hand on.
  const fresh = await browser.newContext();
  try {
    const crew = await fresh.newPage();
    const res = await crew.goto(url);
    expect(res?.status()).toBe(200);
    await expect(crew.getByTestId('job-report')).toBeVisible();
    await expect(crew.getByText(`Cliente: ${NAME}`)).toBeVisible();
    await expect(crew.getByTestId('team-link')).toHaveCount(0);
    await expect(crew.getByText('Volver a los análisis')).toHaveCount(0);
    await expect(crew.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
    await expect(crew.locator('meta[name="referrer"]')).toHaveAttribute('content', 'no-referrer');

    // The same token on another report opens nothing.
    const token = new URL(url).searchParams.get('t')!;
    const elsewhere = await crew.goto(new URL(`/informe/${other}?t=${encodeURIComponent(token)}`, url).toString());
    expect(elsewhere?.status()).toBe(404);
    // Nor does a token with one character changed.
    const bent = token.slice(0, -5) + (token.at(-5) === 'a' ? 'b' : 'a') + token.slice(-4);
    const tampered = await crew.goto(new URL(`/informe/${id}?t=${encodeURIComponent(bent)}`, url).toString());
    expect(tampered?.status()).toBe(404);
  } finally {
    await fresh.close();
  }
});

/** The scout, stubbed: a broken cabinet and an oven, as in conversation.spec. */
const SCOUT = {
  remark: 'La cocina está bastante bien.',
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

test('what the customer says in the walkthrough arrives on the report', async ({ page }) => {
  const login = adminLogin();
  test.skip(!login, 'needs ADMIN_EMAIL and ADMIN_PASSWORD');
  test.setTimeout(240_000);

  await page.route('**/api/vision/scout', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SCOUT) }),
  );

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Usa la cámara|Use your camera/ }).click();
  await expect(page.getByText('Recorrido en video')).toBeVisible();

  await startWalk(page, { name: 'Ana' });
  await choose(page, 'Cocina');
  await walkSpaces(page, [], { until: page.getByText(/Antes de seguir/) });
  await page.getByRole('button', { name: 'Sí', exact: true }).nth(0).click();
  await page.getByRole('button', { name: 'Sí', exact: true }).nth(1).click();
  await page.getByRole('button', { name: /^Seguir/ }).click();
  await finishWalk(page);
  await page.getByRole('button', { name: /^Continuar/ }).click();

  await expect(page.getByText('Ya casi está')).toBeVisible();
  await page.getByRole('button', { name: 'Sí, hay niños', exact: true }).click();
  await page.getByRole('button', { name: 'Gato', exact: true }).click();
  await page.getByRole('button', { name: 'Cada semana', exact: true }).click();
  await page.getByRole('button', { name: /^Seguir/ }).click();

  await expect(page.getByText('¿Qué tan a fondo lo quieres?')).toBeVisible();
  await page.getByRole('textbox', { name: /enfoquemos/ }).fill('Las juntas de la ducha.');
  const analyzed = page.waitForResponse((r) => r.url().includes('/api/vision/analyze') && r.request().method() === 'POST');
  await page.getByRole('button', { name: /Por encima/ }).click();
  const res = await analyzed;
  expect(res.status()).toBe(200);
  const { id } = (await res.json()) as { id: string };
  expect(id).toBeTruthy();

  await logIn(page, login!);
  await page.goto(`/informe/${id}`, { waitUntil: 'domcontentloaded' });
  const report = page.getByTestId('job-report');
  await expect(report).toBeVisible();
  await expect(report.getByText('Cliente: Ana')).toBeVisible();
  await expect(page.getByTestId('report-request')).toHaveText('Las juntas de la ducha.');
  const household = page.getByTestId('report-household');
  await expect(household).toContainText('Niños en casa');
  await expect(household).toContainText('Gato');
  await expect(household).toContainText('Cada semana');
  // The broken cabinet is a lead for the company, never part of the clean.
  await expect(page.getByTestId('report-repairs')).toContainText(/gabinete o cajón roto/i);
  // The yes to the oven is on the report: as the crew's instruction where the
  // final look saw an oven, or flagged as not in the hours where it did not.
  await expect(report.getByText(/Limpia el horno por dentro/).first()).toBeVisible();
});
