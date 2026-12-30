import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';

/**
 * The cancellation policy in the browser (owner's decision, 22 dec 2026;
 * lib/bookings/). The rules and the money are in tests/cancellation.test.ts;
 * this checks what only a screen can show:
 *
 *   - the booking form will not confirm until the policy is signed: the text
 *     with the amount in dollars, a typed name and a tick, and a tick that
 *     does not outlive the text it was for;
 *   - the text switches language, and the language read is the one stored;
 *   - the link on the confirmation opens the customer's own booking, which
 *     says what cancelling costs before the button that does it;
 *   - a page left open since before somebody else changed the booking shows
 *     what is true now, instead of sending the same old terms for ever;
 *   - a link with one character changed is a 404;
 *   - with the signature off, which is how it starts, nobody signs anything
 *     and no page mentions a fee;
 *   - the owner's panel says what came of each invoice, and cancelling there
 *     is cancelling everywhere.
 *
 * Two servers, because the switch is the server's: playwright.config.ts
 * starts one as it comes and one with CANCELLATION_SIGNATURE=on. The panel
 * needs the admin login (ADMIN_EMAIL / ADMIN_PASSWORD, environment or
 * .env.local), and is skipped without it.
 */

const SIGNING = process.env.SIGNED_BASE_URL ?? 'http://localhost:3001';

function isoDaysAhead(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().split('T')[0];
}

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

/** The booking form, filled in up to its last step. */
async function fillTheForm(page: Page) {
  // The site scrolls smoothly (globals.css). A click after Playwright scrolls
  // lands on whatever slid under the pointer — the sticky header, the promo
  // field — so these pages scroll instantly here. People are not affected.
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = 'html { scroll-behavior: auto !important; }';
      document.head.appendChild(style);
    });
  });
  await page.goto('/book?service=house-cleaning', { waitUntil: 'domcontentloaded' });

  const next = page.getByRole('button', { name: /^Continue/ });
  await next.click();
  await next.click();
  await page.locator('input[type="date"]').fill(isoDaysAhead(5));
  await next.click();

  await page.getByLabel('Full name').fill('Ana Pérez');
  await page.getByLabel('Email').fill('ana@example.com');
  await page.getByLabel('Phone').fill('5550100123');
  await page.getByLabel('Address').fill('1 Main St');
}

/** A booking made by the form's own API, signed when the server asks for it. */
async function makeBooking(request: APIRequestContext): Promise<{ ref: string; link: string }> {
  const booking = {
    serviceSlug: 'house-cleaning',
    bedrooms: 2,
    bathrooms: 1,
    sqft: 1200,
    frequency: 'one_time',
    date: isoDaysAhead(6),
    time: '10:00 AM',
    name: 'Ana Pérez',
    email: 'ana@example.com',
    phone: '5550100123',
    address: '1 Main St',
    city: 'Brooklyn',
  };
  const signed = (fee: number | null) => ({ ...booking, signature: { name: 'Ana Pérez', accepted: true, lang: 'en', fee } });
  let res = await request.post('/api/book', { data: booking });
  if (res.status() === 422) {
    // A wrong amount is refused, and the right one comes back to be signed.
    const { fee } = await (await request.post('/api/book', { data: signed(1) })).json();
    res = await request.post('/api/book', { data: signed(fee) });
  }
  expect(res.status()).toBe(200);
  const data = await res.json();
  return { ref: data.bookingId, link: data.manageUrl };
}

test.describe('with the signature on', () => {
  test.use({ baseURL: SIGNING });

  test('the booking is signed in the form, and its link changes it or cancels it, saying what it costs first', async ({ page }) => {
    test.setTimeout(120_000);
    await fillTheForm(page);

    // A Spanish phone reads the policy in Spanish, with this booking's amount.
    const policy = page.getByTestId('policy-signature');
    const text = page.getByTestId('policy-text');
    const tick = policy.getByRole('checkbox');
    await expect(text).toContainText('Política de cancelación');
    await expect(text).toContainText(/el cargo es de \$\d+/);

    const confirm = page.getByRole('button', { name: /Confirm booking/ });
    await expect(confirm).toBeDisabled();
    await policy.getByLabel(/Escribe tu nombre completo/).fill('Ana Pérez');
    await expect(confirm).toBeDisabled();
    await tick.check();
    await expect(confirm).toBeEnabled();

    // Back to choose another time: the text is another one, and the tick was
    // for the old one.
    await expect(text).toContainText('10:00 AM');
    await page.getByRole('button', { name: 'Back' }).click();
    await page.getByRole('button', { name: '12:00 PM' }).click();
    await page.getByRole('button', { name: /^Continue/ }).click();
    await expect(text).toContainText('12:00 PM');
    await expect(tick).not.toBeChecked();
    await expect(confirm).toBeDisabled();
    await tick.check();

    // Read in English instead: that is the version signed. Same terms, so the
    // tick stays.
    await policy.getByRole('button', { name: 'Read in English' }).click();
    await expect(text).toContainText('Cancellation policy');
    await expect(text).toContainText(/the fee is \$\d+/);
    await expect(tick).toBeChecked();
    await confirm.click();

    await expect(page.getByText(/You’re booked!/)).toBeVisible({ timeout: 30_000 });
    await page.getByRole('link', { name: /Change the date or cancel/ }).click();

    // The customer's booking: what they signed, and the cost before each button.
    await expect(page.getByTestId('my-booking')).toBeVisible();
    await expect(page.getByTestId('signed')).toContainText('“Ana Pérez”');
    await page.getByRole('button', { name: 'See what I signed' }).click();
    await expect(page.getByTestId('signed')).toContainText('Cancellation policy');
    await expect(page.getByTestId('move-terms')).toContainText(/^Free until /);
    await expect(page.getByTestId('cancel-terms')).toContainText(/^Cancelling is free until /);

    // Change the date: free with notice, and the page shows the new one.
    await page.locator('[data-testid="move"] input[type="date"]').fill(isoDaysAhead(8));
    await page.locator('[data-testid="move"] select').selectOption('02:00 PM');
    await page.getByRole('button', { name: 'Change the date' }).click();
    await expect(page.getByText('Date changed. We emailed you the confirmation.')).toBeVisible();
    await expect(page.getByTestId('my-booking')).toContainText(`${isoDaysAhead(8)} at 02:00 PM`);

    // Cancel: asked once more, then done.
    await page.getByRole('button', { name: 'Cancel the booking' }).click();
    await expect(page.getByText('Cancel the booking?')).toBeVisible();
    await page.getByRole('button', { name: 'Yes, cancel' }).click();
    await expect(page.getByTestId('booking-status')).toHaveText('Cancelled');
    await expect(page.getByTestId('cancel')).toHaveCount(0);

    // One character changed in the link: the booking does not exist. In the
    // middle: the last one of a signature carries spare bits, and changing only
    // those is the same signature.
    const url = new URL(page.url());
    const token = url.searchParams.get('t')!;
    const at = Math.floor(token.length / 2);
    const broken = token.slice(0, at) + (token[at] === 'A' ? 'B' : 'A') + token.slice(at + 1);
    const res = await page.goto(`${url.pathname}?t=${encodeURIComponent(broken)}`);
    expect(res?.status()).toBe(404);
  });

  test('a page left open says what is true now when the server says no', async ({ page, request }) => {
    const { ref, link } = await makeBooking(request);
    await page.goto(link);
    await expect(page.getByTestId('booking-status')).toHaveText('Confirmed');

    // Cancelled from another phone, with this page still open.
    const t = new URL(link, SIGNING).searchParams.get('t');
    expect((await request.post(`/api/reserva/${ref}/cancel`, { data: { t } })).status()).toBe(200);

    await page.locator('[data-testid="move"] input[type="date"]').fill(isoDaysAhead(9));
    await page.getByRole('button', { name: 'Change the date' }).click();
    // By its words: Next.js keeps an empty alert of its own on every page.
    await expect(page.getByText('This booking can no longer be changed here.')).toBeVisible();
    await expect(page.getByTestId('booking-status')).toHaveText('Cancelled');
    await expect(page.getByTestId('move')).toHaveCount(0);
  });

  test('the terms, the questions and the form say what a late cancellation costs', async ({ request }) => {
    expect(await (await request.get('/terms')).text()).toContain('costs a fee of half the lowest price in your quote');
    expect(await (await request.get('/faq')).text()).toContain('costs half of your quote');
  });
});

test.describe('with the signature off, which is how it starts', () => {
  test('nobody signs anything, and no page mentions a fee', async ({ page, request }) => {
    test.setTimeout(120_000);
    await fillTheForm(page);
    await expect(page.getByTestId('policy-signature')).toHaveCount(0);
    await expect(page.getByText(/Free cancellation up to 24h before\s*\./)).toBeVisible();

    await page.getByRole('button', { name: /Confirm booking/ }).click();
    await expect(page.getByText(/You’re booked!/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/save a card/)).toHaveCount(0);
    await page.getByRole('link', { name: /Change the date or cancel/ }).click();

    // A Spanish phone, and nothing signed: the page speaks Spanish, and has
    // nothing to sign and no card to save.
    await expect(page.getByTestId('cancel-terms')).toHaveText('Cancelar no tiene cargo.');
    await expect(page.getByTestId('policy-signature')).toHaveCount(0);
    await expect(page.getByTestId('card')).toHaveCount(0);

    for (const path of ['/terms', '/faq']) {
      const text = await (await request.get(path)).text();
      expect(text, path).toContain('24 hours before your appointment');
      expect(text, path).not.toMatch(/costs a fee|costs half|late-cancellation fee|sign it when you book/);
    }
  });

  test('the panel says what came of the invoice, and cancelling there cancels it for everybody', async ({ page }) => {
    const login = adminLogin();
    test.skip(!login, 'needs ADMIN_EMAIL / ADMIN_PASSWORD');
    test.setTimeout(120_000);
    const done = await makeBooking(page.request);
    const off = await makeBooking(page.request);
    const gone = await makeBooking(page.request);
    expect((await page.request.post('/api/auth/login', { data: login! })).status()).toBe(200);

    await page.goto('/admin/bookings', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('signing-off')).toContainText('CANCELLATION_SIGNATURE=on');
    const row = (ref: string) => page.locator('tr', { hasText: ref });
    const patch = (ref: string, data: object) => page.request.patch(`/api/admin/bookings/${ref}`, { data });

    // Done, with no Stripe here: it is written down, and the owner is told it
    // is theirs to collect. It used to say nothing at all.
    await row(done.ref).getByRole('combobox').selectOption('COMPLETED');
    const invoice = page.getByTestId(`invoice-${done.ref}`);
    await expect(invoice.getByRole('status')).toHaveText(/^Factura de \$\d+ anotada\. Stripe no está configurado: cóbrala a mano\./);
    await expect(invoice).toContainText(/Factura sin mandar · \$\d+/);
    await invoice.getByRole('button', { name: 'Mandar la factura' }).click();
    await expect(invoice.getByRole('status')).toContainText('cóbrala a mano');

    // Somebody has the job. From a page that does not know it yet, it is not
    // given to somebody else as well.
    await row(off.ref).getByRole('button', { name: 'Assign' }).click();
    await expect(row(off.ref).getByRole('button', { name: 'Assign' })).toHaveCount(0);
    expect((await patch(off.ref, { action: 'force-assign' })).status()).toBe(409);

    // The customer cancelled while this page was open. Offered again, the
    // cleaners would be texted a job that is not going to happen.
    const t = new URL(gone.link, 'http://localhost').searchParams.get('t');
    expect((await page.request.post(`/api/reserva/${gone.ref}/cancel`, { data: { t } })).status()).toBe(200);
    await row(gone.ref).getByRole('button', { name: 'Re-offer' }).click();
    await expect(page.getByTestId(`invoice-${gone.ref}`).getByRole('status')).toContainText('ya no busca a nadie');
    await expect(row(gone.ref).getByRole('button', { name: /Re-offer|Assign/ })).toHaveCount(0);

    // Cancelling asks first, and says who will not hear about it.
    const asked: string[] = [];
    let answer = false;
    page.on('dialog', (dialog) => {
      asked.push(dialog.message());
      return answer ? dialog.accept() : dialog.dismiss();
    });
    await row(off.ref).getByRole('combobox').selectOption('CANCELED');
    await expect(row(off.ref).getByRole('combobox')).toHaveValue('SCHEDULED');
    answer = true;
    await row(off.ref).getByRole('combobox').selectOption('CANCELED');
    await expect(page.getByTestId(`policy-${off.ref}`)).toContainText('cancelada desde el panel');
    await expect(row(off.ref).getByRole('combobox')).toHaveValue('CANCELED');
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain('No se cobra ningún cargo');
    expect(asked[0]).toContain('avísale tú');
    // What happened to the text is said once it has happened. No SMS is set up
    // here, so nobody told the cleaner, and somebody has to.
    expect(asked[0]).toContain('le mandamos un SMS y te decimos si salió');
    await expect(page.getByTestId(`invoice-${off.ref}`).getByRole('status')).toHaveText(/^A \S.+ no se le mandó ningún SMS: avísale tú\./);

    // What the route will not do, whatever the page asks.
    expect((await patch(off.ref, { action: 'send-invoice' })).status()).toBe(409);
    expect((await patch(done.ref, { action: 'void-invoice' })).status()).toBe(409);
    expect((await patch('HMG-NOBODY', { status: 'CANCELED' })).status()).toBe(404);
    const fee = await patch(off.ref, { action: 'check-fee' });
    expect([fee.status(), (await fee.json()).fee]).toEqual([200, 'settled']);

    await page.goto(off.link);
    await expect(page.getByTestId('booking-status')).toHaveText('Cancelada');
  });
});
