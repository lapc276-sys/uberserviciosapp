import { expect, type Locator, type Page } from '@playwright/test';

/**
 * The open walk, as the specs drive it: start, answer the greeting, pick a
 * space, film it, pick the next one or say that is all.
 *
 * Nobody lists the home up front any more (owner's decision, 29 nov 2026), so
 * every spec that films something goes through the chooser. Kept in one place
 * so the words on the buttons are spelled once.
 */

export type WalkLang = 'es' | 'en';

const WORDS = {
  es: {
    start: /Empezar el recorrido/,
    skipName: 'Prefiero no decirlo',
    continue: 'Continuar',
    done: 'Ya es todo',
    // The big button: starts a sweep waiting at the doorway, ends one, or
    // takes the close-up. The walk waits for it (owner's decision, 30 nov).
    shutter: /^Siguiente|Usar esta toma|Empezar el paneo/,
    review: '¿Está todo?',
  },
  en: {
    start: /Start the walkthrough/,
    skipName: 'I’d rather not say',
    continue: 'Continue',
    done: 'That’s all',
    shutter: /^Next|Use this take|Start the sweep/,
    review: 'Is that everything?',
  },
} as const;

export function words(lang: WalkLang = 'es') {
  return WORDS[lang];
}

/** From the planning screen to the first "¿por dónde empezamos?", with or without a name. */
export async function startWalk(page: Page, { name, lang = 'es' }: { name?: string; lang?: WalkLang } = {}) {
  const t = WORDS[lang];
  await page.getByRole('button', { name: t.start }).click();
  const hello = page.getByTestId('hello');
  await expect(hello).toBeVisible();
  if (name) {
    await hello.getByRole('textbox').fill(name);
    await hello.getByRole('button', { name: t.continue, exact: true }).click();
  } else {
    await hello.getByRole('button', { name: t.skipName }).click();
  }
  await expect(page.getByTestId('choose-space')).toBeVisible();
}

/** Picks a kind of space in the chooser, once the chooser is up. */
export async function choose(page: Page, label: string) {
  const chooser = page.getByTestId('choose-space');
  await expect(chooser).toBeVisible({ timeout: 30_000 });
  await chooser.getByRole('button', { name: label, exact: true }).click();
}

/**
 * Presses the big button once: starts a sweep waiting at the doorway, ends
 * one under way, or takes the close-up.
 */
export async function press(page: Page, lang: WalkLang = 'es') {
  await page.getByRole('button', { name: WORDS[lang].shutter }).click();
}

/** "Ya es todo", once the chooser is up. */
export async function finishWalk(page: Page, lang: WalkLang = 'es') {
  const chooser = page.getByTestId('choose-space');
  await expect(chooser).toBeVisible({ timeout: 30_000 });
  await chooser.getByRole('button', { name: WORDS[lang].done }).click();
}

/**
 * Films the spaces in `spaces`, in order, pressing the shutter at each step
 * (unless `shutter: false`), and says "ya es todo" after the last one. Stops
 * as soon as `until` is visible — the review by default.
 *
 * Driven to a state rather than counting clicks: a step also advances on its
 * own nine-second safety timeout, so a click count and a step count are not the
 * same number once the machine is busy.
 */
export async function walkSpaces(
  page: Page,
  spaces: string[],
  {
    lang = 'es',
    until,
    shutter = true,
    deadlineMs = 180_000,
    onTick,
  }: {
    lang?: WalkLang;
    until?: Locator;
    shutter?: boolean;
    deadlineMs?: number;
    /** Called each round, for specs that answer questions on the way. */
    onTick?: () => Promise<void>;
  } = {},
) {
  const t = WORDS[lang];
  const target = until ?? page.getByText(t.review, { exact: true });
  const queue = [...spaces];
  const deadline = Date.now() + deadlineMs;

  while (!(await target.isVisible().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`never reached ${String(target)}`);
    if (onTick) await onTick();

    const chooser = page.getByTestId('choose-space');
    if (await chooser.isVisible().catch(() => false)) {
      const next = queue[0];
      const button = next
        ? chooser.getByRole('button', { name: next, exact: true })
        : chooser.getByRole('button', { name: t.done });
      const clicked = await button.click({ timeout: 5000 }).then(() => true, () => false);
      if (clicked && next) queue.shift();
      await page.waitForTimeout(300);
      continue;
    }

    if (shutter) {
      const shoot = page.getByRole('button', { name: t.shutter });
      if (await shoot.isVisible().catch(() => false)) await shoot.click({ timeout: 5000 }).catch(() => {});
    }
    await page.waitForTimeout(300);
  }
}
