import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptJobOffer, createBooking, createJobOffers, getBookingByRef, openOffersForPro } from '../lib/data';
import {
  FREE_CANCEL_HOURS,
  POLICY_VERSION,
  cancelOutcome,
  cleanSignedName,
  endSentence,
  formatFee,
  freeUntilLabel,
  lateFeeCents,
  moveOutcome,
  policyText,
  validNewSlot,
} from '../lib/bookings/policy';
import {
  cancelBooking,
  feeForBooking,
  markNoShow,
  moveBooking,
  saveCard,
  signPolicy,
  textForBooking,
} from '../lib/bookings/actions';
import { changesFor, hashText, latestSignature } from '../lib/bookings/store';
import { bookingToken, verifyBookingToken } from '../lib/reports/link';
import { zonedToInstant } from '../lib/timezone';
import { buildSystemPrompt, fallbackReply } from '../lib/assistant';

/**
 * The cancellation policy a customer signs (owner's decision, 22 dec 2026):
 * free up to 24 hours before; inside them one free change of date; cancelling
 * late, or a cleaner who cannot get in, costs half the lowest quoted price,
 * charged to a card saved at booking or invoiced (lib/bookings/).
 *
 * Every failure here is money taken from somebody, or not taken: a fee charged
 * on a screen that said "free", charged twice, charged without a signature, or
 * a late move that turns into a free late cancellation.
 */

delete process.env.DATABASE_URL;
delete process.env.STRIPE_SECRET_KEY;

/** The booking's wall-clock date and time in Brooklyn, `hours` from now. */
function localSlot(hours: number, now = new Date()): { date: string; time: string } {
  const at = new Date(now.getTime() + hours * 3_600_000);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()}` };
}

let seq = 0;
async function book(hours: number, opts: { quoteLow?: number | null; discount?: number } = {}) {
  const slot = localSlot(hours);
  return createBooking({
    ref: `TST-${Date.now().toString(36)}-${seq++}`,
    serviceSlug: 'house-cleaning',
    serviceName: 'House Cleaning',
    bedrooms: 2,
    bathrooms: 1,
    frequency: 'one_time',
    date: slot.date,
    time: slot.time,
    quoteLow: opts.quoteLow === undefined ? 125 : opts.quoteLow,
    quoteHigh: 160,
    name: 'Ana Pérez',
    email: 'ana@example.com',
    phone: '5550100',
    address: '1 Main St',
    city: 'Brooklyn',
    discount: opts.discount,
  });
}

async function bookSigned(hours: number, opts: { quoteLow?: number | null; discount?: number } = {}) {
  const booking = await book(hours, opts);
  const signed = await signPolicy(booking, { name: 'Ana Pérez', accepted: true, lang: 'es', feeShown: feeForBooking(booking) });
  assert.ok(signed.ok);
  return booking;
}

/** Fakes Stripe for one test: each call is kept; `answer` decides the reply per path. */
async function withStripe<T>(
  answer: (path: string, body: URLSearchParams) => { status?: number; json: object },
  fn: (calls: { path: string; body: URLSearchParams; idempotency: string | null }[]) => Promise<T>,
): Promise<T> {
  const realFetch = globalThis.fetch;
  const calls: { path: string; body: URLSearchParams; idempotency: string | null }[] = [];
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
    const path = String(url).replace('https://api.stripe.com/v1', '').split('?')[0];
    const body = new URLSearchParams(String(init?.body ?? ''));
    calls.push({ path, body, idempotency: init?.headers?.['Idempotency-Key'] ?? null });
    const { status = 200, json } = answer(path, body);
    return new Response(JSON.stringify(json), { status });
  }) as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.STRIPE_SECRET_KEY;
  }
}

// ── The rules ───────────────────────────────────────────────────────────────

test('the fee is half the lowest quoted price, after the promo, and only when there is a price', () => {
  assert.equal(lateFeeCents(125), 6250);
  assert.equal(lateFeeCents(125, 10), 5750);
  assert.equal(lateFeeCents(99), 4950);
  assert.equal(lateFeeCents(null), null);
  assert.equal(lateFeeCents(0), null);
  assert.equal(lateFeeCents(40, 40), null, 'a free cleaning has no fee to take half of');
  assert.equal(formatFee(6250), '$62.50');
  assert.equal(formatFee(6200), '$62');
});

test('cancelling: free up to 24 hours, the fee inside them, and the fee after a late move however far off', () => {
  const base = { status: 'SCHEDULED' as const, lateMoves: 0, signed: true };
  assert.deepEqual(cancelOutcome({ ...base, hoursBefore: FREE_CANCEL_HOURS + 0.01 }), { kind: 'free', why: 'in-time' });
  assert.deepEqual(cancelOutcome({ ...base, hoursBefore: FREE_CANCEL_HOURS - 0.01 }), { kind: 'fee', why: 'late' });
  assert.deepEqual(cancelOutcome({ ...base, hoursBefore: -2 }), { kind: 'fee', why: 'late' });
  // Moved late, then "cancelled early" for the new date: still the fee.
  assert.deepEqual(cancelOutcome({ ...base, hoursBefore: 200, lateMoves: 1 }), { kind: 'fee', why: 'after-late-move' });
  // No signature, no fee: nothing is charged on terms nobody accepted.
  assert.deepEqual(cancelOutcome({ ...base, hoursBefore: 1, signed: false }), { kind: 'free', why: 'unsigned' });
  // A date the code cannot read is never a reason to charge.
  assert.deepEqual(cancelOutcome({ ...base, hoursBefore: null }), { kind: 'free', why: 'unknown-time' });
  for (const status of ['IN_PROGRESS', 'COMPLETED', 'CANCELED'] as const) {
    assert.deepEqual(cancelOutcome({ ...base, status, hoursBefore: 100 }), { kind: 'closed' });
  }
});

test('changing the date: free with notice, once free inside the 24 hours, never after the start', () => {
  const base = { status: 'SCHEDULED' as const, lateMoves: 0, signed: true };
  assert.deepEqual(moveOutcome({ ...base, hoursBefore: 30 }), { kind: 'free', late: false });
  assert.deepEqual(moveOutcome({ ...base, hoursBefore: 5 }), { kind: 'free', late: true });
  assert.deepEqual(moveOutcome({ ...base, hoursBefore: 5, lateMoves: 1 }), { kind: 'no', why: 'late-move-used' });
  assert.deepEqual(moveOutcome({ ...base, hoursBefore: 0 }), { kind: 'no', why: 'started' });
  assert.deepEqual(moveOutcome({ ...base, hoursBefore: 5, signed: false }), { kind: 'free', late: false });
  assert.deepEqual(moveOutcome({ ...base, status: 'CANCELED', hoursBefore: 50 }), { kind: 'no', why: 'closed' });
});

test('a new date is a real slot, in the future, not in 2062', () => {
  const now = new Date('2026-12-22T15:00:00Z');
  assert.deepEqual(validNewSlot('2026-12-28', '10:00 AM', 'Brooklyn', now), { date: '2026-12-28', time: '10:00 AM' });
  assert.equal(validNewSlot('2026-12-28', '10:15 AM', 'Brooklyn', now), null, 'not a slot the form offers');
  assert.equal(validNewSlot('2026-12-21', '10:00 AM', 'Brooklyn', now), null, 'in the past');
  assert.equal(validNewSlot('2027-02-30', '10:00 AM', 'Brooklyn', now), null, 'no such day');
  assert.equal(validNewSlot('2062-01-05', '10:00 AM', 'Brooklyn', now), null);
  assert.equal(validNewSlot(20261228, '10:00 AM', 'Brooklyn', now), null);
});

test('the signed text carries the dollar amount, in the language it was read in', () => {
  const input = { company: 'Klaudy', serviceName: 'House Cleaning', date: '2026-12-28', time: '10:00 AM', city: 'Brooklyn', feeCents: 6250 };
  const es = policyText({ ...input, lang: 'es' });
  const en = policyText({ ...input, lang: 'en' });
  assert.match(es, /\$62\.50/);
  assert.match(en, /\$62\.50/);
  assert.match(es, /24 horas/);
  assert.match(en, /24 hours/);
  assert.match(es, /una vez sin cargo/);
  assert.match(en, /once, free of charge/);
  assert.match(es, /autorizo a Klaudy a cobrar ese cargo a la tarjeta/);
  assert.match(en, /authorize Klaudy to charge that fee to the card/);
  assert.match(es, /House Cleaning, 2026-12-28 a las 10:00 AM, Brooklyn/);
  assert.notEqual(es, en);
  assert.doesNotMatch(policyText({ ...input, lang: 'es', feeCents: null }), /\$/);
  // A name is a signature only if it is a name.
  assert.equal(cleanSignedName('  Ana   Pérez '), 'Ana Pérez');
  assert.equal(cleanSignedName('A'), null);
  assert.equal(cleanSignedName('12345'), null);
  assert.equal(cleanSignedName(undefined), null);
});

test('free until: 24 hours before the start, in the booking’s city time, and one period at the end', () => {
  const label = freeUntilLabel({ date: '2026-12-28', time: '10:00 AM', city: 'Brooklyn' }, 'en');
  assert.match(label ?? '', /Sunday, December 27.*10:00\s?AM/);
  // Spanish times end in a period of their own: "a.m.." is what the page said.
  const es = freeUntilLabel({ date: '2026-12-28', time: '10:00 AM', city: 'Brooklyn' }, 'es')!;
  assert.doesNotMatch(endSentence(`Sin cargo hasta el ${es}`), /\.\.$/);
  assert.equal(endSentence('Free until Sunday'), 'Free until Sunday.');
  assert.equal(endSentence('hasta las 10:00 a.m.'), 'hasta las 10:00 a.m.');
});

// ── Signing ─────────────────────────────────────────────────────────────────

test('a signature keeps the text word for word, its hash, and the amount; signing twice is once', async () => {
  const booking = await book(72);
  assert.deepEqual(
    await signPolicy(booking, { name: 'Ana Pérez', accepted: false, lang: 'es', feeShown: 6250 }),
    { ok: false, error: 'not-accepted' },
  );
  assert.deepEqual(
    await signPolicy(booking, { name: 'x', accepted: true, lang: 'es', feeShown: 6250 }),
    { ok: false, error: 'name' },
  );
  // The screen said another amount: nothing is signed, and the right one comes back.
  assert.deepEqual(
    await signPolicy(booking, { name: 'Ana Pérez', accepted: true, lang: 'es', feeShown: 5000 }),
    { ok: false, error: 'fee-changed', feeCents: 6250 },
  );
  assert.equal(await latestSignature(booking.ref), null);

  const signed = await signPolicy(booking, { name: 'Ana Pérez', accepted: true, lang: 'en', feeShown: 6250, ip: '203.0.113.9' });
  assert.ok(signed.ok && !signed.already);
  const stored = await latestSignature(booking.ref);
  assert.equal(stored?.text, textForBooking(booking, 'en', 6250));
  assert.equal(stored?.textHash, hashText(stored!.text));
  assert.equal(stored?.feeCents, 6250);
  assert.equal(stored?.policyVersion, POLICY_VERSION);
  assert.equal(stored?.lang, 'en');
  assert.equal(stored?.ip, '203.0.113.9');

  const again = await signPolicy(booking, { name: 'Someone Else', accepted: true, lang: 'es', feeShown: 6250 });
  assert.ok(again.ok && again.already);
  assert.equal((await latestSignature(booking.ref))?.signedName, 'Ana Pérez');
});

// ── Cancelling ──────────────────────────────────────────────────────────────

test('cancelling with notice is free, closes the booking, and withdraws the offers', async () => {
  const booking = await bookSigned(72);
  await createJobOffers(booking.ref, ['pro_maria']);
  const result = await cancelBooking(booking.ref, {});
  assert.deepEqual(result, { ok: true, late: false, fee: null });
  assert.equal((await getBookingByRef(booking.ref))?.status, 'CANCELED');
  const kinds = (await changesFor(booking.ref)).map((c) => c.kind);
  assert.deepEqual(kinds, ['cancel']);
  // A cancelled job is not there to claim, however the offer still reads.
  assert.equal((await openOffersForPro('pro_maria')).some((b) => b.ref === booking.ref), false);
  assert.deepEqual(await acceptJobOffer(booking.ref, 'pro_maria'), { ok: false, reason: 'not_found' });
});

test('a late cancel only goes through with the amount the page showed; without Stripe it is owed', async () => {
  const booking = await bookSigned(5);
  assert.deepEqual(await cancelBooking(booking.ref, {}), { ok: false, error: 'confirm-fee', feeCents: 6250 });
  assert.deepEqual(await cancelBooking(booking.ref, { feeShown: 100 }), { ok: false, error: 'confirm-fee', feeCents: 6250 });
  assert.equal((await getBookingByRef(booking.ref))?.status, 'SCHEDULED', 'nothing happened yet');

  const done = await cancelBooking(booking.ref, { feeShown: 6250 });
  assert.deepEqual(done, { ok: true, late: true, fee: { cents: 6250, state: 'owed' } });
  const changes = await changesFor(booking.ref);
  assert.deepEqual(changes.map((c) => c.kind), ['cancel', 'fee_owed']);
  assert.equal(changes[0].late, true);
  assert.ok((changes[0].hoursBefore ?? 0) > 4 && (changes[0].hoursBefore ?? 0) < 6);
  // Cancelled is cancelled.
  assert.deepEqual(await cancelBooking(booking.ref, { feeShown: 6250 }), { ok: false, error: 'closed' });
});

test('without a signature a late cancel is free', async () => {
  const booking = await book(3);
  assert.deepEqual(await cancelBooking(booking.ref, {}), { ok: true, late: false, fee: null });
  assert.deepEqual((await changesFor(booking.ref)).map((c) => c.kind), ['cancel']);
});

test('with a saved card the fee is charged once, off session, to that card, keyed by the booking', async () => {
  const booking = await bookSigned(5);
  await saveCard(booking.ref, { ref: booking.ref, customerId: 'cus_1', paymentMethodId: 'pm_1', label: 'visa 4242' }, 'customer');
  // The same card twice is one record.
  await saveCard(booking.ref, { ref: booking.ref, customerId: 'cus_1', paymentMethodId: 'pm_1', label: 'visa 4242' }, 'system');

  await withStripe(
    (path) => (path === '/payment_intents' ? { json: { id: 'pi_1', status: 'succeeded' } } : { status: 500, json: {} }),
    async (calls) => {
      const done = await cancelBooking(booking.ref, { feeShown: 6250 });
      assert.deepEqual(done, { ok: true, late: true, fee: { cents: 6250, state: 'charged', cardLabel: 'visa 4242' } });
      assert.equal(calls.length, 1);
      const [charge] = calls;
      assert.equal(charge.path, '/payment_intents');
      assert.equal(charge.idempotency, `late_fee_${booking.ref}`);
      assert.equal(charge.body.get('amount'), '6250');
      assert.equal(charge.body.get('customer'), 'cus_1');
      assert.equal(charge.body.get('payment_method'), 'pm_1');
      assert.equal(charge.body.get('off_session'), 'true');
      assert.equal(charge.body.get('confirm'), 'true');
    },
  );
  const kinds = (await changesFor(booking.ref)).map((c) => c.kind);
  assert.deepEqual(kinds, ['card_saved', 'cancel', 'fee_charged']);
});

test('a declined card is followed by an invoice for the same amount, its line on that invoice', async () => {
  const booking = await bookSigned(5);
  await saveCard(booking.ref, { ref: booking.ref, customerId: 'cus_2', paymentMethodId: 'pm_2' }, 'customer');
  await withStripe(
    (path) => {
      if (path === '/payment_intents') return { status: 402, json: { error: { code: 'card_declined', decline_code: 'insufficient_funds' } } };
      if (path === '/invoices') return { json: { id: 'in_1' } };
      if (path === '/invoiceitems') return { json: { id: 'ii_1' } };
      if (path === '/invoices/in_1/finalize') return { json: { id: 'in_1', hosted_invoice_url: 'https://pay.stripe.com/i/in_1' } };
      return { status: 500, json: {} };
    },
    async (calls) => {
      const done = await cancelBooking(booking.ref, { feeShown: 6250 });
      assert.deepEqual(done, { ok: true, late: true, fee: { cents: 6250, state: 'invoiced', invoiceUrl: 'https://pay.stripe.com/i/in_1' } });
      assert.deepEqual(calls.map((c) => c.path), ['/payment_intents', '/invoices', '/invoiceitems', '/invoices/in_1/finalize']);
      const item = calls.find((c) => c.path === '/invoiceitems')!;
      // On the invoice, not loose: recent Stripe versions leave a loose line out.
      assert.equal(item.body.get('invoice'), 'in_1');
      assert.equal(item.body.get('amount'), '6250');
      assert.equal(item.body.get('customer'), 'cus_2');
    },
  );
  const changes = await changesFor(booking.ref);
  assert.deepEqual(changes.map((c) => c.kind), ['card_saved', 'cancel', 'fee_failed', 'fee_invoiced']);
  assert.match(changes[2].detail ?? '', /insufficient_funds/);
});

test('the invoice sent at booking is voided when the booking is cancelled, and a paid one is left to the owner', async () => {
  const { createInvoice, getBookingInvoice } = await import('../lib/data');
  const open = await bookSigned(72);
  await createInvoice({ ref: open.ref, amount: 14200, stripeId: 'in_open', status: 'SENT' });
  await withStripe(
    (path) => (path === '/invoices/in_open/void' ? { json: { id: 'in_open', status: 'void' } } : { status: 500, json: {} }),
    async (calls) => {
      assert.deepEqual(await cancelBooking(open.ref, {}), { ok: true, late: false, fee: null });
      assert.deepEqual(calls.map((c) => [c.path, c.idempotency]), [['/invoices/in_open/void', 'void_in_open']]);
    },
  );
  assert.equal((await getBookingInvoice(open.ref))?.status, 'VOID');
  assert.deepEqual((await changesFor(open.ref)).map((c) => c.kind), ['cancel', 'invoice_voided']);

  // Already paid: nothing is refunded on its own; the owner sees it.
  const paid = await bookSigned(72);
  await createInvoice({ ref: paid.ref, amount: 14200, stripeId: 'in_paid', status: 'PAID' });
  await withStripe(
    () => ({ status: 500, json: {} }),
    async (calls) => {
      await cancelBooking(paid.ref, {});
      assert.equal(calls.length, 0, 'no call to Stripe for a paid invoice');
    },
  );
  assert.equal((await getBookingInvoice(paid.ref))?.status, 'PAID');
  const last = (await changesFor(paid.ref)).at(-1);
  assert.equal(last?.kind, 'refund_due');
  assert.equal(last?.feeCents, 14200);
});

// ── Changing the date ───────────────────────────────────────────────────────

test('one free late move; after it, cancelling costs the fee even with days to go, and a second late move is refused', async () => {
  const booking = await bookSigned(5);
  const later = localSlot(24 * 6);
  const target = { date: later.date, time: '10:00 AM' };
  const moved = await moveBooking(booking.ref, 'customer', target);
  assert.deepEqual(moved, { ok: true, late: true, ...target });
  const after = await getBookingByRef(booking.ref);
  assert.equal(after?.date, target.date);
  assert.equal(after?.time, target.time);
  assert.equal(after?.remind48Sent, false, 'the new day gets its reminders');

  // Days away now, but this booking was already moved late once.
  assert.deepEqual(await cancelBooking(booking.ref, {}), { ok: false, error: 'confirm-fee', feeCents: 6250 });

  // Three hours before the new date (time passed): no second free late move.
  const start = zonedToInstant(target.date, target.time, 'America/New_York')!;
  const near = new Date(start.getTime() - 3 * 3_600_000);
  const again = await moveBooking(booking.ref, 'customer', { date: localSlot(24 * 9).date, time: '12:00 PM' }, near);
  assert.deepEqual(again, { ok: false, error: 'late-move-used' });
  // And at that moment cancelling costs the fee too, as it would any late cancel.
  assert.deepEqual(await cancelBooking(booking.ref, {}, near), { ok: false, error: 'confirm-fee', feeCents: 6250 });
});

test('a move with notice is free and does not use the late one', async () => {
  const booking = await bookSigned(72);
  const target = { date: localSlot(24 * 5).date, time: '02:00 PM' };
  assert.deepEqual(await moveBooking(booking.ref, 'customer', target), { ok: true, late: false, ...target });
  assert.deepEqual(await moveBooking(booking.ref, 'customer', target), { ok: false, error: 'same' });
  assert.deepEqual(await moveBooking(booking.ref, 'customer', { date: target.date, time: '3:00 PM' }), { ok: false, error: 'slot' });
  assert.equal((await changesFor(booking.ref)).filter((c) => c.kind === 'move' && c.late).length, 0);
});

// ── The cleaner could not get in ────────────────────────────────────────────

test('"no pudimos entrar": only signed, only from an hour before, and it takes the signed fee', async () => {
  const unsigned = await book(0.5);
  assert.deepEqual(await markNoShow(unsigned.ref), { ok: false, error: 'unsigned' });

  const early = await bookSigned(30);
  assert.deepEqual(await markNoShow(early.ref), { ok: false, error: 'too-early' });

  const due = await bookSigned(-0.25, { quoteLow: 200, discount: 20 });
  const done = await markNoShow(due.ref);
  assert.deepEqual(done, { ok: true, fee: { cents: 9000, state: 'owed' } });
  assert.equal((await getBookingByRef(due.ref))?.status, 'CANCELED');
  assert.deepEqual((await changesFor(due.ref)).map((c) => c.kind), ['no_show', 'fee_owed']);
});

// ── The customer's link ─────────────────────────────────────────────────────

test('the booking link opens one booking, and is not the report or feedback link', async () => {
  const { reportToken, feedbackToken } = await import('../lib/reports/link');
  const token = bookingToken('HMG-ABC')!;
  assert.ok(verifyBookingToken('HMG-ABC', token));
  assert.equal(verifyBookingToken('HMG-ABD', token), false);
  assert.equal(verifyBookingToken('HMG-ABC', token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A')), false);
  assert.equal(verifyBookingToken('HMG-ABC', reportToken('HMG-ABC')), false);
  assert.equal(verifyBookingToken('HMG-ABC', feedbackToken('HMG-ABC')), false);
  // Still open on the day of a booking made a year ahead.
  assert.ok(verifyBookingToken('HMG-ABC', token, Date.now() + 366 * 86_400_000));
});

// ── The booking form's route ────────────────────────────────────────────────

function bookBody(extra: object = {}) {
  const slot = localSlot(24 * 4);
  return {
    serviceSlug: 'house-cleaning',
    bedrooms: 2,
    bathrooms: 1,
    sqft: 1200,
    frequency: 'one_time',
    date: slot.date,
    time: '10:00 AM',
    name: 'Ana Pérez',
    email: 'ana@example.com',
    phone: '5550100123',
    address: '1 Main St',
    city: 'Brooklyn',
    ...extra,
  };
}

test('/api/book: no signature, no booking; a different amount, sign again; signed, the same text the form showed', async () => {
  const { POST } = await import('../app/api/book/route');
  const { calculateQuote } = await import('../lib/quote');
  const post = (body: object) =>
    POST(new Request('http://localhost/api/book', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

  assert.equal((await post(bookBody())).status, 422);

  const quote = calculateQuote({ serviceSlug: 'house-cleaning', bedrooms: 2, bathrooms: 1, sqft: 1200, frequency: 'one_time', city: 'Brooklyn' })!;
  const fee = lateFeeCents(quote.low);
  const wrong = await post(bookBody({ signature: { name: 'Ana Pérez', accepted: true, lang: 'es', fee: (fee ?? 0) + 100 } }));
  assert.equal(wrong.status, 409);
  assert.deepEqual(await wrong.json().then((d) => [d.error, d.fee]), ['fee_changed', fee]);

  const res = await post(bookBody({ signature: { name: 'Ana Pérez', accepted: true, lang: 'es', fee } }));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.match(data.manageUrl, new RegExp(`^/reserva/${data.bookingId}\\?t=`));
  assert.equal(data.cardUrl, null, 'no Stripe here: the booking stands without a card');

  const stored = await latestSignature(data.bookingId);
  const body = bookBody();
  assert.equal(
    stored?.text,
    policyText({ lang: 'es', company: 'Klaudy', serviceName: 'House Cleaning', date: body.date, time: '10:00 AM', city: 'Brooklyn', feeCents: fee }),
    'word for word what the form builds from the same inputs',
  );
});

test('the customer routes answer 404 to a wrong link, and act on the right one', async () => {
  const booking = await bookSigned(72);
  const { POST: cancel } = await import('../app/api/reserva/[ref]/cancel/route');
  const call = (t: string) =>
    cancel(
      new Request(`http://localhost/api/reserva/${booking.ref}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.20' },
        body: JSON.stringify({ t }),
      }),
      { params: Promise.resolve({ ref: booking.ref }) },
    );
  assert.equal((await call('nope')).status, 404);
  assert.equal((await call(bookingToken('OTHER-REF')!)).status, 404);
  const ok = await call(bookingToken(booking.ref)!);
  assert.equal(ok.status, 200);
  assert.equal((await getBookingByRef(booking.ref))?.status, 'CANCELED');
});

test('the chat knows the policy: it never says a late cancellation is free', () => {
  // Asked "me cobran si cancelo mi cita de mañana?", it used to answer "no
  // cobramos por cancelar" to somebody who had signed that it costs half.
  for (const text of [buildSystemPrompt('web'), buildSystemPrompt('whatsapp'), fallbackReply('I want to cancel tomorrow')]) {
    assert.match(text, new RegExp(`free up to ${FREE_CANCEL_HOURS} hours before`));
    assert.match(text, /costs half the lowest price/);
  }
});
