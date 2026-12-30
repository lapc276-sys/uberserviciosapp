import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeStripe, withStripe } from './helpers/stripe';

/**
 * Who is told when a booking stops happening, with the texts and the emails
 * really going out (to a pretend Twilio and a pretend Resend).
 *
 * The panel used to promise "Maria gets a text" before anything was sent. With
 * no phone on file, a job already started or Twilio saying no, nobody got one,
 * and she travelled to a cancelled job. So the panel now says what happened,
 * and these are the ways it can happen.
 */

delete process.env.DATABASE_URL;
// Before anything reads them: both modules look once, when they load.
process.env.TWILIO_ACCOUNT_SID = 'AC_fake';
process.env.TWILIO_AUTH_TOKEN = 'fake';
process.env.TWILIO_PHONE_NUMBER = '+15550100000';
process.env.RESEND_API_KEY = 're_fake';
process.env.CANCELLATION_SIGNATURE = 'on';

const load = async () => ({
  ...(await import('../lib/data')),
  ...(await import('../lib/bookings/actions')),
  ...(await import('../lib/bookings/store')),
});

/** The booking's wall-clock date and time in Brooklyn, `hours` from now. */
function localSlot(hours: number): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(new Date(Date.now() + hours * 3_600_000));
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()}` };
}

let seq = 0;
async function book(hours: number, assigned: string | null = 'pro_maria') {
  const { assignPro, createBooking, getBookingByRef } = await load();
  const { ref } = await createBooking({
    ref: `NTC-${Date.now().toString(36)}-${seq++}`,
    serviceSlug: 'house-cleaning',
    serviceName: 'House Cleaning',
    bedrooms: 2,
    bathrooms: 1,
    frequency: 'one_time',
    ...localSlot(hours),
    quoteLow: 125,
    quoteHigh: 160,
    name: 'Ana Pérez',
    email: 'ana@example.com',
    phone: '5550100',
    address: '1 Main St',
    city: 'Brooklyn',
  });
  if (assigned) await assignPro(ref, assigned, 'Maria G.');
  return (await getBookingByRef(ref))!;
}

/** Runs `fn` with everything it sends caught here, and Stripe answered by `stripe`. */
async function sending<T>(fn: () => Promise<T>, opts: { stripe?: FakeStripe; twilio?: number; onText?: () => Promise<void> } = {}) {
  const texts: { to: string; body: string }[] = [];
  const mails: { to: string; subject: string; html: string }[] = [];
  const answer = await withStripe(opts.stripe ?? new FakeStripe(), async () => {
    const toStripe = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: { body?: unknown; signal?: unknown }) => {
      const { hostname } = new URL(String(url));
      // One that never answers would hold the cancellation until the server
      // kills it, half done.
      assert.ok(init?.signal instanceof AbortSignal, `${hostname} is given no time limit`);
      if (hostname === 'api.twilio.com') {
        await opts.onText?.();
        const body = new URLSearchParams(String(init?.body));
        texts.push({ to: body.get('To')!, body: body.get('Body')! });
        return new Response('{}', { status: opts.twilio ?? 201 });
      }
      if (hostname === 'api.resend.com') {
        const { to, subject, html } = JSON.parse(String(init?.body));
        mails.push({ to: to[0], subject, html });
        return new Response('{}', { status: 200 });
      }
      return toStripe(url as string, init as RequestInit);
    }) as typeof fetch;
    return fn();
  });
  return { answer, texts, mails };
}

test('the panel hears whether whoever had the job was really told', async () => {
  const { setStatusByOwner, getBookingByRef } = await load();

  const ahead = await book(48);
  const told = await sending(() => setStatusByOwner(ahead, 'CANCELED'));
  assert.deepEqual(told.answer, { name: 'Maria G.', told: true });
  assert.deepEqual(told.texts.map((t) => t.to), ['+15550101001']);
  assert.match(told.texts[0].body, /Cancelled — .*You don't need to go\./);
  const on = await sending(async () => setStatusByOwner((await getBookingByRef(ahead.ref))!, 'SCHEDULED'));
  assert.equal(on.answer?.told, true);
  assert.match(on.texts[0].body, /Back on — /);

  // Twilio says no: somebody has to call.
  const refused = await sending(async () => setStatusByOwner(await book(48), 'CANCELED'), { twilio: 400 });
  assert.deepEqual(refused.answer, { name: 'Maria G.', told: false });

  // Running late for it, or already inside: it is still their news.
  const late = await sending(async () => setStatusByOwner(await book(-1), 'CANCELED'));
  assert.deepEqual([late.answer?.told, late.texts.length], [true, 1]);

  // Over, or nobody had it: nobody to tell, and nothing to say about it.
  for (const booking of [await book(-5), await book(48, null), { ...(await book(-1)), status: 'COMPLETED' as const }]) {
    const quiet = await sending(() => setStatusByOwner(booking, 'CANCELED'));
    assert.deepEqual([quiet.answer, quiet.texts.length], [null, 0]);
  }
});

test('a row that cannot be written stops neither the text nor the invoice', async () => {
  const { setStatusByOwner, createInvoice, getBookingByRef, getBookingInvoice, changesFor } = await load();
  const booking = await book(48);
  await createInvoice({ ref: booking.ref, amount: 14200, stripeId: 'in_open', status: 'SENT' });
  const stripe = new FakeStripe();
  stripe.has({ id: 'in_open', status: 'open', total: 14200 });
  // The second look at the date is the one that writes the row down.
  let looks = 0;
  const flaky = Object.defineProperty({ ...booking }, 'date', {
    get() {
      if (++looks === 2) throw new Error('connection lost');
      return booking.date;
    },
  });
  const { answer, texts } = await sending(() => setStatusByOwner(flaky, 'CANCELED'), { stripe });
  // The booking says cancelled, so pressing it again does nothing: whatever did
  // not happen now would never happen.
  assert.equal((await getBookingByRef(booking.ref))?.status, 'CANCELED');
  assert.deepEqual([answer?.told, texts.length], [true, 1]);
  assert.equal(stripe.invoices.get('in_open')?.status, 'void');
  assert.equal((await getBookingInvoice(booking.ref))?.status, 'VOID');
  assert.deepEqual((await changesFor(booking.ref)).map((c) => c.kind), ['invoice_voided'], 'the row that failed is the one missing');
});

test('a late cancellation is written down before anybody is told: the server may stop while it waits', async () => {
  const { cancelBooking, changesFor, feeForBooking, feeState, signPolicy } = await load();
  const booking = await book(5);
  await signPolicy(booking, { name: 'Ana Pérez', accepted: true, lang: 'es', feeShown: feeForBooking(booking) });
  let fee: string | undefined;
  const { texts } = await sending(() => cancelBooking(booking.ref, { feeShown: 6250 }), {
    onText: async () => {
      fee = feeState(await changesFor(booking.ref))?.state;
    },
  });
  assert.equal(texts.length, 1);
  assert.equal(fee, 'unclear', 'stopped here, the panel says there is a fee to look at');
});

test('the customer hears what became of a fee in doubt: they were told they would', async () => {
  const { cancelBooking, checkUnclearFee, feeForBooking, saveCard, signPolicy, updateBookingStatus } = await load();
  const inDoubt = async () => {
    const booking = await book(5, null);
    await signPolicy(booking, { name: 'Ana Pérez', accepted: true, lang: 'es', feeShown: feeForBooking(booking) });
    await saveCard(booking.ref, { ref: booking.ref, customerId: 'cus_card', paymentMethodId: 'pm_card', label: 'visa 4242' }, 'customer');
    const { mails } = await sending(() => cancelBooking(booking.ref, { feeShown: 6250 }), { stripe: new FakeStripe(() => 'down') });
    assert.match(mails[0].html, /Estamos comprobando si se cobró a tu tarjeta.*te escribimos/);
    return booking.ref;
  };
  const charged = (ref: string) => {
    const stripe = new FakeStripe();
    stripe.intents.push({ id: 'pi_late', status: 'succeeded', amount: 6250, customer: 'cus_card', metadata: { ref, kind: 'late_fee' } });
    return stripe;
  };

  const paid = await inDoubt();
  const yes = await sending(() => checkUnclearFee(paid), { stripe: charged(paid) });
  assert.deepEqual([yes.answer, yes.mails.map((m) => m.to)], [{ fee: 'charged', told: true }, ['ana@example.com']]);
  assert.match(yes.mails[0].html, /Se cobró el cargo de \$62\.50 a tu tarjeta \(visa 4242\)/);

  const unpaid = await inDoubt();
  const no = await sending(() => checkUnclearFee(unpaid, new Date(Date.now() + 11 * 60_000)));
  assert.deepEqual(no.answer, { fee: 'not-charged', told: true });
  assert.match(no.mails[0].html, /El cargo es de \$62\.50\. Te contactaremos para cobrarlo\./);

  // Nothing new to say, and nothing said.
  const still = await inDoubt();
  assert.deepEqual((await sending(() => checkUnclearFee(still))).mails, []);

  // The booking is on again: no email that says it is cancelled, so the panel
  // says that nobody has told them.
  await updateBookingStatus(still, 'SCHEDULED');
  const on = await sending(() => checkUnclearFee(still), { stripe: charged(still) });
  assert.deepEqual([on.answer, on.mails], [{ fee: 'charged', told: false }, []]);
});
