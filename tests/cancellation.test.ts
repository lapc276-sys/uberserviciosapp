import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptJobOffer,
  assignPro,
  createBooking,
  createInvoice,
  createJobOffers,
  declineJobOffer,
  getBookingByRef,
  getBookingInvoice,
  needsPro,
  openOffersForPro,
  updateBookingStatus,
} from '../lib/data';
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
  checkUnclearFee,
  feeForBooking,
  markFeePaid,
  markNoShow,
  moveBooking,
  saveCard,
  setStatusByOwner,
  signPolicy,
  startCardSetup,
  textForBooking,
} from '../lib/bookings/actions';
import { addBookingChange, changesFor, feeState, hashText, latestSignature } from '../lib/bookings/store';
import { bookingToken, verifyBookingToken } from '../lib/reports/link';
import { zonedToInstant } from '../lib/timezone';
import { buildSystemPrompt, fallbackReply } from '../lib/assistant';
import { FakeStripe, withStripe } from './helpers/stripe';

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
// Off by default (lib/bookings/signing.ts). These tests are about what happens
// to a booking that was signed; the last ones, about it being off.
process.env.CANCELLATION_SIGNATURE = 'on';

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
  // Moved late, then "cancelled early" for the new date: still the fee.
  assert.deepEqual(cancelOutcome({ ...base, hoursBefore: 200, lateMoves: 1 }), { kind: 'fee', why: 'after-late-move' });
  // No signature, no fee: nothing is charged on terms nobody accepted.
  assert.deepEqual(cancelOutcome({ ...base, hoursBefore: 1, signed: false }), { kind: 'free', why: 'unsigned' });
  // A date the code cannot read is never a reason to charge.
  assert.deepEqual(cancelOutcome({ ...base, hoursBefore: null }), { kind: 'free', why: 'unknown-time' });
  for (const status of ['IN_PROGRESS', 'COMPLETED', 'CANCELED'] as const) {
    assert.deepEqual(cancelOutcome({ ...base, status, hoursBefore: 100 }), { kind: 'no', why: 'closed' });
  }
  // Once it was due to start, somebody is cleaning or waiting to be paid:
  // "cancel" would be half the price, or nothing, for a job that was done.
  for (const signed of [true, false]) {
    assert.deepEqual(cancelOutcome({ ...base, signed, hoursBefore: 0 }), { kind: 'no', why: 'started' });
    assert.deepEqual(cancelOutcome({ ...base, signed, hoursBefore: -2 }), { kind: 'no', why: 'started' });
  }
  assert.deepEqual(cancelOutcome({ ...base, lateMoves: 1, hoursBefore: -0.1 }), { kind: 'no', why: 'started' });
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
  const open = async () => needsPro((await getBookingByRef(booking.ref))!);
  assert.equal(await open(), true);
  const result = await cancelBooking(booking.ref, {});
  assert.deepEqual(result, { ok: true, late: false, fee: null });
  assert.equal((await getBookingByRef(booking.ref))?.status, 'CANCELED');
  assert.equal(await open(), false, 'nor offered to anybody from the panel');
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

test('after the cleaning was due to start, the link neither cancels it nor moves it', async () => {
  const booking = await bookSigned(-3);
  assert.deepEqual(await cancelBooking(booking.ref, { feeShown: 6250 }), { ok: false, error: 'started' });
  assert.deepEqual(await moveBooking(booking.ref, 'customer', { date: localSlot(96).date, time: '10:00 AM', lateShown: true }), {
    ok: false,
    error: 'started',
  });
  assert.equal((await getBookingByRef(booking.ref))?.status, 'SCHEDULED');
  assert.deepEqual(await changesFor(booking.ref), []);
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

  const stripe = new FakeStripe();
  await withStripe(stripe, async () => {
    const done = await cancelBooking(booking.ref, { feeShown: 6250 });
    assert.deepEqual(done, { ok: true, late: true, fee: { cents: 6250, state: 'charged', cardLabel: 'visa 4242' } });
  });
  assert.deepEqual(stripe.asked, ['POST /payment_intents']);
  const [charge] = stripe.calls;
  assert.equal(charge.key, `late_fee_${booking.ref}`);
  assert.equal(charge.body.get('amount'), '6250');
  assert.equal(charge.body.get('customer'), 'cus_1');
  assert.equal(charge.body.get('payment_method'), 'pm_1');
  assert.equal(charge.body.get('off_session'), 'true');
  assert.equal(charge.body.get('confirm'), 'true');
  const kinds = (await changesFor(booking.ref)).map((c) => c.kind);
  assert.deepEqual(kinds, ['card_saved', 'cancel', 'fee_charged']);
});

/** A signed booking five hours away, with a card saved for the fee. */
async function lateWithCard() {
  const booking = await bookSigned(5);
  await saveCard(booking.ref, { ref: booking.ref, customerId: 'cus_card', paymentMethodId: 'pm_card', label: 'visa 4242' }, 'customer');
  return booking;
}

const isCharge = (call: { method: string; path: string }) => call.method === 'POST' && call.path === '/payment_intents';

test('a declined card is followed by an invoice for the same amount, its line on it, and emailed', async () => {
  const booking = await lateWithCard();
  const stripe = new FakeStripe((call) => (isCharge(call) ? 'declined' : undefined));
  await withStripe(stripe, async () => {
    const done = await cancelBooking(booking.ref, { feeShown: 6250 });
    assert.deepEqual(done, { ok: true, late: true, fee: { cents: 6250, state: 'invoiced', invoiceUrl: 'https://pay.stripe.com/i/in_2' } });
  });
  // A refusal is an answer: the card is not tried again.
  assert.deepEqual(stripe.asked, [
    'POST /payment_intents',
    'POST /invoices',
    'GET /invoices/in_2',
    'POST /invoiceitems',
    'POST /invoices/in_2/finalize',
    'POST /invoices/in_2/send',
  ]);
  const invoice = stripe.invoices.get('in_2')!;
  assert.deepEqual([invoice.total, invoice.customer, invoice.emails], [6250, 'cus_card', 1]);
  const changes = await changesFor(booking.ref);
  assert.deepEqual(changes.map((c) => c.kind), ['card_saved', 'cancel', 'fee_failed', 'fee_drafted', 'fee_invoiced']);
  assert.match(changes[2].detail ?? '', /insufficient_funds/);
});

test('a fee invoice that stopped halfway is picked up where it was, not charged twice on the same one', async () => {
  const booking = await lateWithCard();
  // The line goes on, and Stripe says it did not.
  let first = true;
  const stripe = new FakeStripe((call) => {
    if (isCharge(call)) return 'declined';
    if (!first || call.path !== '/invoiceitems') return undefined;
    first = false;
    return 'broken';
  });
  await withStripe(stripe, async () => {
    const done = await cancelBooking(booking.ref, { feeShown: 6250 });
    assert.ok(done.ok && done.fee?.state === 'failed');
    await updateBookingStatus(booking.ref, 'SCHEDULED');
    const again = await cancelBooking(booking.ref, { feeShown: 6250 });
    assert.ok(again.ok && again.fee?.state === 'invoiced');
  });
  assert.deepEqual([...stripe.invoices.values()].map((i) => [i.status, i.total, i.emails]), [['open', 6250, 1]]);
});

test('a charge whose answer is lost is asked again with the same key: charged once, and no invoice on top', async () => {
  const booking = await lateWithCard();
  let first = true;
  const stripe = new FakeStripe((call) => {
    if (!isCharge(call) || !first) return undefined;
    first = false;
    return 'lost';
  });
  await withStripe(stripe, async () => {
    const done = await cancelBooking(booking.ref, { feeShown: 6250 });
    assert.deepEqual(done, { ok: true, late: true, fee: { cents: 6250, state: 'charged', cardLabel: 'visa 4242' } });
  });
  assert.deepEqual(stripe.asked, ['POST /payment_intents', 'POST /payment_intents']);
  assert.equal(stripe.calls[0].key, stripe.calls[1].key);
  assert.equal(stripe.intents.length, 1, 'the card was charged once');
  assert.equal(stripe.invoices.size, 0);
});

test('when every answer is lost, Stripe is asked what it has, and that decides', async () => {
  // It went through: charged, and the customer gets no invoice.
  const charged = await lateWithCard();
  const went = new FakeStripe((call) => (isCharge(call) ? 'lost' : undefined));
  await withStripe(went, async () => {
    const done = await cancelBooking(charged.ref, { feeShown: 6250 });
    assert.deepEqual(done, { ok: true, late: true, fee: { cents: 6250, state: 'charged', cardLabel: 'visa 4242' } });
  });
  assert.deepEqual(went.asked, ['POST /payment_intents', 'POST /payment_intents', 'POST /payment_intents', 'GET /payment_intents']);
  assert.deepEqual(went.waits, [500, 1000]);
  assert.equal(went.intents.length, 1);
  assert.equal(went.invoices.size, 0);

  // It was declined: that is a refusal, and an invoice follows.
  const refused = await lateWithCard();
  const said = new FakeStripe((call) => (isCharge(call) ? { status: 500, json: { error: {} } } : undefined));
  said.intents.push({
    id: 'pi_declined',
    status: 'requires_payment_method',
    amount: 6250,
    customer: 'cus_card',
    metadata: { ref: refused.ref, kind: 'late_fee' },
    last_payment_error: { decline_code: 'expired_card' },
  });
  await withStripe(said, async () => {
    const done = await cancelBooking(refused.ref, { feeShown: 6250 });
    assert.ok(done.ok && done.fee?.state === 'invoiced');
  });
  assert.match((await changesFor(refused.ref)).find((c) => c.kind === 'fee_failed')?.detail ?? '', /expired_card/);
});

test('when nobody can say whether the card was charged, nothing more is asked of the customer', async () => {
  for (const [name, stripe] of [
    ['Stripe is down', new FakeStripe(() => 'down')],
    ['Stripe has no charge for it, after three errors', new FakeStripe((call) => (isCharge(call) ? { status: 500, json: {} } : undefined))],
  ] as const) {
    const booking = await lateWithCard();
    await withStripe(stripe, async () => {
      const done = await cancelBooking(booking.ref, { feeShown: 6250 });
      // It used to count as declined, and an invoice for the same fee went out.
      assert.deepEqual(done, { ok: true, late: true, fee: { cents: 6250, state: 'unclear' } }, name);
    });
    assert.ok(!stripe.asked.some((a) => a.includes('invoice')), `${name}: ${stripe.asked.join(', ')}`);
    assert.deepEqual((await changesFor(booking.ref)).map((c) => c.kind), ['card_saved', 'cancel', 'fee_unclear'], name);

    // Reopened by the owner and cancelled late again: still not taken twice.
    await updateBookingStatus(booking.ref, 'SCHEDULED');
    const again = new FakeStripe();
    await withStripe(again, async () => {
      assert.deepEqual(await cancelBooking(booking.ref, { feeShown: 6250 }), { ok: true, late: true, fee: null }, name);
    });
    assert.deepEqual(again.asked, [], name);
  }
});

test('a fee in doubt is settled by asking Stripe, and looking never charges anything', async () => {
  const intent = (status: string) => ({
    id: 'pi_late',
    status,
    amount: 6250,
    customer: 'cus_card',
    metadata: { ref: '', kind: 'late_fee' },
    ...(status === 'succeeded' ? {} : { last_payment_error: { decline_code: 'expired_card' } }),
  });
  for (const [name, has, minutes, said, state] of [
    ['charged', [intent('succeeded')], 1, 'charged', 'charged'],
    ['refused', [intent('requires_payment_method')], 1, 'not-charged', 'failed'],
    ['never there', [], 11, 'not-charged', 'failed'],
    // The charge can still be on its way: "none" is not an answer yet.
    ['none yet', [], 9, 'unknown', 'unclear'],
    ['Stripe is down', null, 11, 'unknown', 'unclear'],
  ] as const) {
    const booking = await lateWithCard();
    await withStripe(new FakeStripe(() => 'down'), async () => {
      const done = await cancelBooking(booking.ref, { feeShown: 6250 });
      assert.ok(done.ok && done.fee?.state === 'unclear');
    });

    const stripe = new FakeStripe(() => (has ? undefined : 'down'));
    for (const i of has ?? []) stripe.intents.push({ ...i, metadata: { ...i.metadata, ref: booking.ref } });
    const at = new Date(Date.now() + minutes * 60_000);
    await withStripe(stripe, async () => assert.equal((await checkUnclearFee(booking.ref, at)).fee, said, name));
    assert.deepEqual(stripe.asked, ['GET /payment_intents'], name);
    const changes = await changesFor(booking.ref);
    assert.equal(feeState(changes)?.state, state, name);
    assert.equal(feeState(changes)?.change.feeCents, 6250, name);

    // On again, and cancelled late again. Known not to have been charged, it is
    // charged now; charged or still in doubt, never a second time.
    await updateBookingStatus(booking.ref, 'SCHEDULED');
    const again = new FakeStripe();
    await withStripe(again, async () => {
      const done = await cancelBooking(booking.ref, { feeShown: 6250 });
      assert.equal(done.ok && done.fee?.state, state === 'failed' ? 'charged' : undefined, name);
    });
    assert.equal(again.intents.length, state === 'failed' ? 1 : 0, name);
  }

  // Nothing in doubt, nothing to ask.
  const booking = await bookSigned(72);
  const stripe = new FakeStripe();
  await withStripe(stripe, async () => assert.equal((await checkUnclearFee(booking.ref)).fee, 'settled'));
  assert.deepEqual(stripe.asked, []);
});

/** The row a late cancellation starts with, and nothing after it: the server stopped there, or is still at it. */
const halfway = (ref: string) => addBookingChange({ bookingRef: ref, kind: 'cancel', by: 'customer', late: true, feeCents: 6250 });
const lateFeeOf = (ref: string, customer = 'cus_card') => ({
  id: 'pi_late',
  status: 'succeeded',
  amount: 6250,
  customer,
  metadata: { ref, kind: 'late_fee' },
});
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

test('a late cancellation the server never finished is in doubt, not "no fee"', async () => {
  const booking = await lateWithCard();
  await halfway(booking.ref);
  assert.equal(feeState(await changesFor(booking.ref))?.state, 'unclear');
  // Reopened and cancelled late again: the card may already have been charged.
  const stripe = new FakeStripe();
  await withStripe(stripe, async () => {
    assert.deepEqual(await cancelBooking(booking.ref, { feeShown: 6250 }), { ok: true, late: true, fee: null });
  });
  assert.deepEqual(stripe.asked, []);

  // The same after a first time that ended in nothing: that word is about the
  // first one, and this one may have charged the card.
  const second = await lateWithCard();
  await addBookingChange({ bookingRef: second.ref, kind: 'fee_failed', by: 'system', feeCents: 6250 });
  await halfway(second.ref);
  assert.equal(feeState(await changesFor(second.ref))?.state, 'unclear');
  // But after one that was charged, a later cancellation asks for nothing.
  const charged = await lateWithCard();
  await addBookingChange({ bookingRef: charged.ref, kind: 'fee_charged', by: 'system', feeCents: 6250 });
  await halfway(charged.ref);
  assert.equal(feeState(await changesFor(charged.ref))?.state, 'charged');
});

test('a fee in doubt is looked for where it was charged, not under a card saved since', async () => {
  const newCard = { customerId: 'cus_new', paymentMethodId: 'pm_new', label: 'amex 1005' };
  // The answer was lost, or the server stopped before writing anything.
  const lost = await lateWithCard();
  await withStripe(new FakeStripe(() => 'down'), async () => {
    await cancelBooking(lost.ref, { feeShown: 6250 });
  });
  const stopped = await lateWithCard();
  await halfway(stopped.ref);

  for (const { ref } of [lost, stopped]) {
    // A day later Stripe gives the booking another customer for its new card.
    await updateBookingStatus(ref, 'SCHEDULED');
    await saveCard(ref, { ref, ...newCard }, 'customer');
    // Cancelled late again, which asks for nothing while the first is in doubt.
    await cancelBooking(ref, { feeShown: 6250 });
    const stripe = new FakeStripe();
    stripe.intents.push(lateFeeOf(ref));
    await withStripe(stripe, async () => assert.equal((await checkUnclearFee(ref, later(11))).fee, 'charged'));
    assert.equal(stripe.to('/payment_intents')[0].query.get('customer'), 'cus_card');
    const row = feeState(await changesFor(ref))!.change;
    assert.deepEqual([row.stripeCustomer, row.detail], ['cus_card', 'visa 4242'], 'the card that was charged');
  }
});

test('a refusal of an earlier cancellation is not the answer to a later one', async () => {
  // The first time the bank said no, and the invoice did not go out either; or
  // the server stopped there, and the owner looked in Stripe.
  const written = await lateWithCard();
  const looked = await lateWithCard();
  await halfway(looked.ref);

  for (const [name, { ref }] of [['written down', written], ['looked up', looked]] as const) {
    let bank: 'declined' | 'down' = 'declined';
    const stripe = new FakeStripe((call) => (isCharge(call) ? bank : call.path === '/invoices' ? 'down' : undefined));
    await withStripe(stripe, async () => {
      if (ref === written.ref) {
        const first = await cancelBooking(ref, { feeShown: 6250 });
        assert.ok(first.ok && first.fee?.state === 'failed', name);
      } else {
        stripe.intents.push({ ...lateFeeOf(ref), id: 'pi_old', status: 'requires_payment_method' });
        assert.equal((await checkUnclearFee(ref, later(11))).fee, 'not-charged', name);
      }

      // On again, and cancelled late another day. This time no answer gets
      // through, and all Stripe has is the old refusal.
      await updateBookingStatus(ref, 'SCHEDULED');
      stripe.aDayLater();
      bank = 'down';
      const before = stripe.calls.length;
      const second = await cancelBooking(ref, { feeShown: 6250 });
      assert.ok(second.ok && second.fee?.state === 'unclear', `${name}: ${JSON.stringify(second)}`);
      assert.ok(!stripe.asked.slice(before).some((a) => a.includes('invoice')), `${name}: no invoice on top of a charge that may go through`);
      assert.equal((await checkUnclearFee(ref, later(1))).fee, 'unknown', name);

      // It had gone through. Or the owner tried the old one again in Stripe,
      // and that went through: paid is paid, whatever was written about it.
      if (ref === written.ref) stripe.intents.push({ ...lateFeeOf(ref), id: 'pi_new' });
      else stripe.intents[0].status = 'succeeded';
      assert.equal((await checkUnclearFee(ref, later(1))).fee, 'charged', name);
      assert.equal(feeState(await changesFor(ref))?.change.stripeRef, ref === written.ref ? 'pi_new' : 'pi_old', name);
    });
  }
});

test('looking does not get ahead of a cancellation that is still running', async () => {
  const booking = await lateWithCard();
  await halfway(booking.ref);
  const stripe = new FakeStripe();
  stripe.intents.push(lateFeeOf(booking.ref));
  const kinds = async () => (await changesFor(booking.ref)).map((c) => c.kind);
  await withStripe(stripe, async () => {
    // Charged already, but the cancellation is about to say so itself, and to
    // write to the customer.
    assert.equal((await checkUnclearFee(booking.ref, later(9))).fee, 'unknown');
    assert.deepEqual([stripe.asked, await kinds()], [[], ['card_saved', 'cancel']]);

    // Two people press it at once: the other one writes it down while Stripe
    // is answering this one.
    const toStripe = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      await addBookingChange({ bookingRef: booking.ref, kind: 'fee_charged', by: 'owner', feeCents: 6250, stripeRef: 'pi_late' });
      return toStripe(...args);
    }) as typeof fetch;
    assert.equal((await checkUnclearFee(booking.ref, later(11))).fee, 'settled');
  });
  assert.deepEqual(await kinds(), ['card_saved', 'cancel', 'fee_charged']);
});

test('without a card a fee in doubt can be settled too: by its invoice, or by there being none', async () => {
  for (const [name, invoice, said, state] of [
    ['stopped before the invoice', null, 'not-charged', 'failed'],
    ['stopped before it went out', { status: 'draft', total: 0 }, 'not-charged', 'failed'],
    ['it went out', { status: 'open', total: 6250 }, 'invoiced', 'invoiced'],
    ['and was paid', { status: 'paid', total: 6250 }, 'paid', 'paid'],
  ] as const) {
    const booking = await bookSigned(5);
    await halfway(booking.ref);
    const stripe = new FakeStripe();
    if (invoice) {
      stripe.has({ id: 'in_fee', ...invoice, metadata: { kind: 'late_fee' } });
      await addBookingChange({ bookingRef: booking.ref, kind: 'fee_drafted', by: 'system', feeCents: 6250, stripeRef: 'in_fee' });
    }
    await withStripe(stripe, async () => {
      assert.equal((await checkUnclearFee(booking.ref, later(9))).fee, 'unknown', name);
      assert.deepEqual(stripe.asked, [], name);
      assert.equal((await checkUnclearFee(booking.ref, later(11))).fee, said, name);
    });
    assert.deepEqual(stripe.asked, invoice ? ['GET /invoices/in_fee'] : [], name);
    const fee = feeState(await changesFor(booking.ref));
    assert.equal(fee?.state, state, name);
    // The customer's page and email link to it.
    if (state === 'invoiced') assert.equal(fee?.change.detail, 'https://pay.stripe.com/i/in_fee');
  }
});

test('without Stripe, a cancellation that stopped halfway leaves a fee to collect, not one in doubt for ever', async () => {
  const booking = await bookSigned(5);
  await halfway(booking.ref);
  assert.equal((await checkUnclearFee(booking.ref, later(9))).fee, 'unknown', 'it may still be running');
  assert.equal((await checkUnclearFee(booking.ref, later(11))).fee, 'owed');
  assert.equal(feeState(await changesFor(booking.ref))?.state, 'owed');

  // Any sign that Stripe was there then, and only Stripe can say.
  const saved = await lateWithCard();
  await halfway(saved.ref);
  const drafted = await bookSigned(5);
  await halfway(drafted.ref);
  await addBookingChange({ bookingRef: drafted.ref, kind: 'fee_drafted', by: 'system', feeCents: 6250, stripeRef: 'in_fee' });
  const lost = await bookSigned(5);
  await halfway(lost.ref);
  await addBookingChange({ bookingRef: lost.ref, kind: 'fee_unclear', by: 'system', feeCents: 6250, stripeCustomer: 'cus_card' });
  for (const { ref } of [saved, drafted, lost]) {
    assert.equal((await checkUnclearFee(ref, later(11))).fee, 'unknown');
    assert.equal(feeState(await changesFor(ref))?.state, 'unclear');
  }
});

test('the fee’s invoice is written down before it can reach anybody, so a payment always finds it', async () => {
  const booking = await bookSigned(5);
  let drafted: string[] = [];
  const stripe = new FakeStripe();
  await withStripe(stripe, async () => {
    const toStripe = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).endsWith('/finalize')) drafted = (await changesFor(booking.ref)).map((c) => c.kind);
      return toStripe(...args);
    }) as typeof fetch;
    await cancelBooking(booking.ref, { feeShown: 6250 });
  });
  assert.deepEqual(drafted, ['cancel', 'fee_drafted']);

  // The server stopped after it went out, and the customer paid it.
  const stopped = await bookSigned(5);
  await halfway(stopped.ref);
  await addBookingChange({ bookingRef: stopped.ref, kind: 'fee_drafted', by: 'system', feeCents: 6250, stripeRef: 'in_fee' });
  await markFeePaid(stopped.ref, 'in_other');
  assert.equal(feeState(await changesFor(stopped.ref))?.state, 'unclear', 'some other invoice');
  await markFeePaid(stopped.ref, 'in_fee');
  await markFeePaid(stopped.ref, 'in_fee');
  assert.deepEqual((await changesFor(stopped.ref)).map((c) => c.kind), ['cancel', 'fee_drafted', 'fee_paid']);
});

test('the booking’s invoice is taken back when it is cancelled, by what Stripe has and not by the record', async () => {
  const cancelWith = async (inStripe: Parameters<FakeStripe['has']>[0], record: 'DRAFT' | 'SENT' | 'PAID') => {
    const booking = await bookSigned(72);
    await createInvoice({ ref: booking.ref, amount: 14200, stripeId: inStripe.id, status: record });
    const stripe = new FakeStripe();
    stripe.has(inStripe);
    await withStripe(stripe, async () => {
      assert.deepEqual(await cancelBooking(booking.ref, {}), { ok: true, late: false, fee: null });
    });
    const last = (await changesFor(booking.ref)).at(-1);
    return { stripe, record: (await getBookingInvoice(booking.ref))?.status, last };
  };

  const open = await cancelWith({ id: 'in_open', status: 'open', total: 14200 }, 'SENT');
  assert.equal(open.stripe.invoices.get('in_open')?.status, 'void');
  assert.deepEqual([open.record, open.last?.kind], ['VOID', 'invoice_voided']);

  const draft = await cancelWith({ id: 'in_draft', status: 'draft', total: 0 }, 'DRAFT');
  assert.equal(draft.stripe.invoices.has('in_draft'), false, 'a draft is deleted: it cannot be voided');
  assert.deepEqual([draft.record, draft.last?.kind], ['VOID', 'invoice_voided']);

  // Paid, whatever the record says: nothing is refunded on its own, and the
  // owner sees it.
  for (const record of ['SENT', 'PAID'] as const) {
    const paid = await cancelWith({ id: 'in_paid', status: 'paid', total: 14200 }, record);
    assert.deepEqual(paid.stripe.asked, ['GET /invoices/in_paid']);
    assert.deepEqual([paid.record, paid.last?.kind, paid.last?.feeCents], ['PAID', 'refund_due', 14200]);
  }

  // Stripe has never heard of it. Paid here means it was paid in another
  // account: that money is still owed back. Never paid, there is nothing to say.
  for (const [record, left, kind] of [
    ['PAID', 'PAID', 'refund_due'],
    ['SENT', 'VOID', 'invoice_voided'],
  ] as const) {
    const booking = await bookSigned(72);
    await createInvoice({ ref: booking.ref, amount: 14200, stripeId: 'in_elsewhere', status: record });
    await withStripe(new FakeStripe(), () => cancelBooking(booking.ref, {}));
    assert.equal((await getBookingInvoice(booking.ref))?.status, left);
    assert.deepEqual((await changesFor(booking.ref)).map((c) => c.kind), ['cancel', kind]);
  }

  // Made empty before 23 dec: "paid" to Stripe, and nobody paid anything.
  const empty = await cancelWith({ id: 'in_empty', status: 'paid', total: 0 }, 'PAID');
  assert.deepEqual([empty.record, empty.last?.kind], ['VOID', 'invoice_voided']);
});

// ── The owner's panel ───────────────────────────────────────────────────────

test('cancelled from the panel: no fee, no offers left, no invoice left, and the customer’s link says so', async () => {
  // Five hours away and signed: from the customer's link this would cost $62.50.
  const booking = await lateWithCard();
  await createJobOffers(booking.ref, ['pro_maria']);
  await createInvoice({ ref: booking.ref, amount: 14200, stripeId: 'in_open', status: 'SENT' });
  const stripe = new FakeStripe();
  stripe.has({ id: 'in_open', status: 'open', total: 14200 });
  await withStripe(stripe, () => setStatusByOwner(booking, 'CANCELED'));

  assert.equal((await getBookingByRef(booking.ref))?.status, 'CANCELED');
  assert.equal(stripe.intents.length, 0, 'the card is not touched');
  assert.equal(stripe.invoices.get('in_open')?.status, 'void');
  assert.deepEqual(await acceptJobOffer(booking.ref, 'pro_maria'), { ok: false, reason: 'not_found' });
  const changes = await changesFor(booking.ref);
  assert.deepEqual(changes.map((c) => [c.kind, c.by]), [
    ['card_saved', 'customer'],
    ['cancel', 'owner'],
    ['invoice_voided', 'system'],
  ]);
  assert.equal(feeState(changes), null, 'no fee, and none in doubt');
  assert.deepEqual(await cancelBooking(booking.ref, { feeShown: 6250 }), { ok: false, error: 'closed' });

  // The offers do not come back with the booking: it is offered again. To the
  // same people, and they were texted a job whose link said it was not theirs.
  await setStatusByOwner((await getBookingByRef(booking.ref))!, 'SCHEDULED');
  const open = async () => (await openOffersForPro('pro_maria')).some((b) => b.ref === booking.ref);
  assert.equal(await open(), false);
  await createJobOffers(booking.ref, ['pro_maria', 'pro_carlos']);
  assert.equal(await open(), true);
  // Said no, and offered it once more.
  await declineJobOffer(booking.ref, 'pro_maria');
  assert.deepEqual(await acceptJobOffer(booking.ref, 'pro_maria'), { ok: false, reason: 'not_offered' });
  await createJobOffers(booking.ref, ['pro_maria']);
  assert.deepEqual(await acceptJobOffer(booking.ref, 'pro_maria'), { ok: true });
  // Taken: another round does not give it to somebody else.
  await createJobOffers(booking.ref, ['pro_carlos']);
  assert.deepEqual(await acceptJobOffer(booking.ref, 'pro_carlos'), { ok: false, reason: 'already_claimed' });
});

test('whoever had the job is told it is off, and told when it is on again', async () => {
  const sms: string[] = [];
  const { log } = console;
  console.log = (...args: unknown[]) => void sms.push(args.join(' '));
  try {
    const booking = await book(48);
    await assignPro(booking.ref, 'pro_maria', 'Maria G.');
    const at = async () => (await getBookingByRef(booking.ref))!;
    const last = async (status: 'CANCELED' | 'SCHEDULED' | 'IN_PROGRESS') => {
      sms.length = 0;
      await setStatusByOwner(await at(), status);
      return sms.filter((line) => line.startsWith('[sms]')).join('\n');
    };
    assert.match(await last('CANCELED'), /\+15550101001: Klaudy: Cancelled — .*You don't need to go\./);
    // Set to what it already is: nothing happens twice.
    assert.equal(await last('CANCELED'), '');
    assert.match(await last('SCHEDULED'), /\+15550101001: Klaudy: Back on — /);
    assert.equal(await last('IN_PROGRESS'), '');
    assert.deepEqual((await changesFor(booking.ref)).map((c) => c.kind), ['cancel', 'reopen']);

    // A job already behind us is nobody's news.
    const past = await book(-30);
    await assignPro(past.ref, 'pro_maria', 'Maria G.');
    sms.length = 0;
    await setStatusByOwner((await getBookingByRef(past.ref))!, 'CANCELED');
    assert.equal(sms.filter((line) => line.startsWith('[sms]')).length, 0);
  } finally {
    console.log = log;
  }
});

// ── Changing the date ───────────────────────────────────────────────────────

test('one free late move; after it, cancelling costs the fee even with days to go, and a second late move is refused', async () => {
  const booking = await bookSigned(5);
  const later = localSlot(24 * 6);
  const target = { date: later.date, time: '10:00 AM' };
  // A page open since yesterday still says "free until": the change gives up
  // the free cancellation, so it waits until the page has said so.
  assert.deepEqual(await moveBooking(booking.ref, 'customer', target), { ok: false, error: 'confirm-late' });
  assert.equal((await getBookingByRef(booking.ref))?.date, booking.date, 'nothing moved');
  const moved = await moveBooking(booking.ref, 'customer', { ...target, lateShown: true });
  assert.deepEqual(moved, { ok: true, late: true, ...target });
  const [change] = await changesFor(booking.ref);
  assert.deepEqual([change.fromDate, change.fromTime, change.toDate, change.toTime], [booking.date, booking.time, target.date, target.time]);
  const after = await getBookingByRef(booking.ref);
  assert.equal(after?.date, target.date);
  assert.equal(after?.time, target.time);
  assert.equal(after?.remind48Sent, false, 'the new day gets its reminders');

  // Days away now, but this booking was already moved late once.
  assert.deepEqual(await cancelBooking(booking.ref, {}), { ok: false, error: 'confirm-fee', feeCents: 6250 });

  // Three hours before the new date (time passed): no second free late move.
  const start = zonedToInstant(target.date, target.time, 'America/New_York')!;
  const near = new Date(start.getTime() - 3 * 3_600_000);
  const again = await moveBooking(booking.ref, 'customer', { date: localSlot(24 * 9).date, time: '12:00 PM', lateShown: true }, near);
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
  // One character in the middle. The last one of a signature carries spare
  // bits, and changing only those is the same signature.
  const at = Math.floor(token.length / 2);
  assert.equal(verifyBookingToken('HMG-ABC', token.slice(0, at) + (token[at] === 'A' ? 'B' : 'A') + token.slice(at + 1)), false);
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

  const unsigned = await post(bookBody());
  assert.deepEqual([unsigned.status, (await unsigned.json()).error], [422, 'signature_required']);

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

// ── The switch ──────────────────────────────────────────────────────────────

test('off, which is how it starts: nobody is asked to sign, nothing costs a fee, and the chat does not say it does', async (t) => {
  const { signingEnabled } = await import('../lib/bookings/signing');
  t.after(() => {
    process.env.CANCELLATION_SIGNATURE = 'on';
  });
  for (const value of [undefined, '', 'off', 'yes', 'true', '1']) {
    if (value === undefined) delete process.env.CANCELLATION_SIGNATURE;
    else process.env.CANCELLATION_SIGNATURE = value;
    assert.equal(signingEnabled(), false, `only "on" turns it on, not ${JSON.stringify(value)}`);
  }
  process.env.CANCELLATION_SIGNATURE = ' On ';
  assert.equal(signingEnabled(), true);
  delete process.env.CANCELLATION_SIGNATURE;

  const { POST } = await import('../app/api/book/route');
  const stripe = new FakeStripe();
  await withStripe(stripe, async () => {
    const res = await POST(
      new Request('http://localhost/api/book', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // A page from when it was on still sends one: it is not kept.
        body: JSON.stringify(bookBody({ signature: { name: 'Ana Pérez', accepted: true, lang: 'es', fee: 1 } })),
      }),
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.cardUrl, null);
    assert.ok(data.manageUrl, 'they still change or cancel from their link');
    assert.equal(await latestSignature(data.bookingId), null);

    // Nor from the booking page, by signing or by saving a card for a fee
    // that does not exist.
    const { POST: sign } = await import('../app/api/reserva/[ref]/sign/route');
    const asked = await sign(
      new Request(`http://localhost/api/reserva/${data.bookingId}/sign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.21' },
        body: JSON.stringify({ t: bookingToken(data.bookingId), name: 'Ana Pérez', accepted: true, lang: 'es', fee: 1 }),
      }),
      { params: Promise.resolve({ ref: data.bookingId }) },
    );
    assert.deepEqual([asked.status, (await asked.json()).error], [409, 'signing-off']);
    assert.equal(await latestSignature(data.bookingId), null);
    const booking = (await getBookingByRef(data.bookingId))!;
    assert.equal(await startCardSetup(booking, 'es', 'http://localhost'), null);
  });
  assert.deepEqual(stripe.asked, [], 'and Stripe is not asked for anything');

  for (const text of [buildSystemPrompt('web'), fallbackReply('I want to cancel tomorrow')]) {
    assert.match(text, new RegExp(`free up to ${FREE_CANCEL_HOURS} hours before`));
    assert.doesNotMatch(text, /half the lowest price|once for free/);
  }
});

test('a booking signed while it was on keeps what was signed when it goes off', async (t) => {
  const booking = await bookSigned(5);
  delete process.env.CANCELLATION_SIGNATURE;
  t.after(() => {
    process.env.CANCELLATION_SIGNATURE = 'on';
  });
  assert.deepEqual(await cancelBooking(booking.ref, {}), { ok: false, error: 'confirm-fee', feeCents: 6250 });
});
