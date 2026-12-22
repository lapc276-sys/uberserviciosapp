import { test, expect } from '@playwright/test';

/**
 * The cancellation policy in the browser (owner's decision, 22 dec 2026;
 * lib/bookings/). The rules and the money are in tests/cancellation.test.ts;
 * this checks what only a screen can show:
 *
 *   - the booking form will not confirm until the policy is signed: the text
 *     with the amount in dollars, a typed name and a tick;
 *   - the text switches language, and the language read is the one stored;
 *   - the link on the confirmation opens the customer's own booking, which
 *     says what cancelling costs before the button that does it;
 *   - a link with one character changed is a 404.
 */

function isoDaysAhead(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().split('T')[0];
}

test('the booking is signed in the form, and its link changes it or cancels it, saying what it costs first', async ({ page }) => {
  test.setTimeout(120_000);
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

  // A Spanish phone reads the policy in Spanish, with this booking's amount.
  const policy = page.getByTestId('policy-signature');
  const text = page.getByTestId('policy-text');
  await expect(text).toContainText('Política de cancelación');
  await expect(text).toContainText(/el cargo es de \$\d+/);

  const confirm = page.getByRole('button', { name: /Confirm booking/ });
  await expect(confirm).toBeDisabled();
  await policy.getByLabel(/Escribe tu nombre completo/).fill('Ana Pérez');
  await expect(confirm).toBeDisabled();
  await policy.getByRole('checkbox').check();
  await expect(confirm).toBeEnabled();

  // Read in English instead: that is the version signed.
  await policy.getByRole('button', { name: 'Read in English' }).click();
  await expect(text).toContainText('Cancellation policy');
  await expect(text).toContainText(/the fee is \$\d+/);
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

  // One character changed in the link: the booking does not exist.
  const url = new URL(page.url());
  const token = url.searchParams.get('t')!;
  const broken = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
  const res = await page.goto(`${url.pathname}?t=${encodeURIComponent(broken)}`);
  expect(res?.status()).toBe(404);
});
