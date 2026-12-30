import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBooking, createInvoice, getBookingInvoice, updateBookingStatus } from '../lib/data';
import { settleBookingInvoice } from '../lib/bookings/actions';
import { bookingInvoiceAmount, invoiceAfterService } from '../lib/bookings/invoice';
import { lateFeeCents } from '../lib/bookings/policy';
import { BROKEN, FakeStripe, withStripe } from './helpers/stripe';

/**
 * The booking's invoice (owner's decision, 23 dec 2026; lib/bookings/invoice.ts):
 * made when the job is done, not when it is booked — every page promises
 * "You're only charged after the service" — with its line on it, emailed,
 * once, and with the promo the customer was shown.
 *
 * What can go wrong here does not show on screen: an invoice nobody received,
 * two for one cleaning, or "already invoiced" about one that went out at $0.
 */

delete process.env.DATABASE_URL;
delete process.env.STRIPE_SECRET_KEY;

let seq = 0;
function booking(opts: { quoteLow?: number | null; quoteHigh?: number | null; discount?: number } = {}) {
  return createBooking({
    ref: `INV-${Date.now().toString(36)}-${seq++}`,
    serviceSlug: 'house-cleaning',
    serviceName: 'House Cleaning',
    bedrooms: 2,
    bathrooms: 1,
    frequency: 'one_time',
    date: '2027-01-15',
    time: '10:00 AM',
    quoteLow: opts.quoteLow === undefined ? 140 : opts.quoteLow,
    quoteHigh: opts.quoteHigh === undefined ? 180 : opts.quoteHigh,
    name: 'Ana Pérez',
    email: 'ana@example.com',
    phone: '5550100',
    address: '1 Main St',
    city: 'Brooklyn',
    discount: opts.discount,
  });
}

const page = (id: string) => `https://pay.stripe.com/i/${id}`;

test('the amount: the middle of the quote, less the promo the customer saw', () => {
  const base = { serviceSlug: 'house-cleaning' };
  assert.equal(bookingInvoiceAmount({ ...base, quoteLow: 140, quoteHigh: 180, discount: null }), 160);
  assert.equal(bookingInvoiceAmount({ ...base, quoteLow: 140, quoteHigh: 180, discount: 20 }), 140);
  assert.equal(bookingInvoiceAmount({ ...base, quoteLow: 141, quoteHigh: 180, discount: null }), 161);
  assert.equal(bookingInvoiceAmount({ ...base, quoteLow: 40, quoteHigh: 50, discount: 100 }), 0, 'never below zero');
  assert.ok(bookingInvoiceAmount({ ...base, quoteLow: null, quoteHigh: null, discount: null }) > 0, 'no quote: the base price');
});

test('a finished job gets one invoice, with its line on it, and by email', async () => {
  const b = await booking({ discount: 20 });
  const stripe = new FakeStripe();
  await withStripe(stripe, async () => {
    assert.deepEqual(await invoiceAfterService(b), { status: 'sent', amount: 140, hostedUrl: page('in_2'), email: 'sent' });
  });
  assert.deepEqual(stripe.asked, [
    'POST /customers',
    'POST /invoices',
    'GET /invoices/in_2',
    'POST /invoiceitems',
    'POST /invoices/in_2/finalize',
    // An invoice made through the API stays in Stripe until this one.
    'POST /invoices/in_2/send',
  ]);
  const made = stripe.invoices.get('in_2')!;
  assert.deepEqual([made.status, made.total, made.emails], ['open', 14000, 1]);
  assert.equal(stripe.to('/invoices')[0].body.get('collection_method'), 'send_invoice');
  // Every call that makes something carries a key, so a retry is the same
  // invoice and not a second one.
  const posted = stripe.calls.filter((c) => c.method === 'POST');
  assert.ok(posted.every((c) => c.key !== null), posted.map((c) => c.key).join(', '));
  assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: 'in_2', status: 'SENT', amount: 14000 });
});

test('marked done again, or twice at once, it is still one invoice and one email', async () => {
  const b = await booking();
  const stripe = new FakeStripe();
  await withStripe(stripe, async () => {
    const both = await Promise.all([invoiceAfterService(b), invoiceAfterService(b)]);
    assert.ok(both.every((r) => r.status === 'sent'), JSON.stringify(both));
    const before = stripe.calls.length;
    assert.deepEqual(await invoiceAfterService(b), { status: 'exists' });
    assert.deepEqual(stripe.asked.slice(before), ['GET /invoices/in_2'], 'the next "Completed" only looks');
  });
  assert.deepEqual([...stripe.invoices.values()].map((i) => [i.total, i.emails]), [[16000, 1]]);
  assert.equal((await getBookingInvoice(b.ref))?.status, 'SENT');
});

test('without Stripe it is written down to settle by hand, and sent once Stripe is there', async () => {
  const b = await booking();
  assert.deepEqual(await invoiceAfterService(b), { status: 'draft', amount: 160 });
  assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: null, status: 'DRAFT', amount: 16000 });
  assert.deepEqual(await invoiceAfterService(b), { status: 'draft', amount: 160 }, 'still nobody has it');

  // It used to answer "already invoiced" about this one, and the customer was
  // never asked to pay.
  const stripe = new FakeStripe();
  await withStripe(stripe, async () => {
    const sent = await invoiceAfterService(b);
    assert.deepEqual([sent.status, stripe.invoices.get('in_2')?.emails], ['sent', 1]);
  });

  // Paid in cash and written down as paid: there is nothing to send.
  const cash = await booking();
  await createInvoice({ ref: cash.ref, amount: 16000, status: 'PAID' });
  assert.deepEqual(await invoiceAfterService(cash), { status: 'paid' });
  await withStripe(new FakeStripe(() => 'down'), async () => {
    assert.deepEqual(await invoiceAfterService(cash), { status: 'paid' });
  });
});

test('an old invoice that went out empty, or was voided, is replaced by one with the amount', async () => {
  // Before 23 dec it was made at booking and, on a recent Stripe account, at
  // $0: Stripe calls that "paid", and the record said it was already sent.
  for (const [status, record] of [
    ['paid', 'SENT'],
    ['paid', 'PAID'],
    ['void', 'SENT'],
    ['void', 'VOID'],
  ] as const) {
    const b = await booking();
    await createInvoice({ ref: b.ref, amount: 16000, stripeId: 'in_old', status: record });
    const stripe = new FakeStripe();
    stripe.has({ id: 'in_old', status, total: status === 'void' ? 16000 : 0 });
    await withStripe(stripe, async () => {
      assert.deepEqual(
        await invoiceAfterService(b),
        { status: 'sent', amount: 160, hostedUrl: page('in_2'), email: 'sent' },
        `${status} in Stripe, ${record} here`,
      );
    });
    assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: 'in_2', status: 'SENT', amount: 16000 });
  }
});

test('when the replacement fails, the record says there is no invoice, and the next try makes it', async () => {
  const b = await booking();
  await createInvoice({ ref: b.ref, amount: 16000, stripeId: 'in_old', status: 'PAID' });
  let failing = true;
  const stripe = new FakeStripe((call) => (failing && call.method === 'POST' ? 'down' : undefined));
  stripe.has({ id: 'in_old', status: 'paid', total: 0 });
  await withStripe(stripe, async () => {
    assert.deepEqual(await invoiceAfterService(b), { status: 'failed' });
    // Left as PAID, the panel had no button to try again with.
    assert.equal((await getBookingInvoice(b.ref))?.status, 'VOID');
    failing = false;
    assert.deepEqual(await invoiceAfterService(b), { status: 'sent', amount: 160, hostedUrl: page('in_2'), email: 'sent' });
  });
  assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: 'in_2', status: 'SENT', amount: 16000 });
});

test('one from before 23 dec was never emailed, and has no promo on it: another goes out in its place, once', async () => {
  const b = await booking({ discount: 20 });
  // For the full price, and SENT in the record though nothing ever emailed it.
  await createInvoice({ ref: b.ref, amount: 16000, stripeId: 'in_old', status: 'SENT' });
  const stripe = new FakeStripe();
  stripe.has({ id: 'in_old', status: 'open', total: 16000, metadata: {} });
  await withStripe(stripe, async () => {
    assert.deepEqual(await invoiceAfterService(b), { status: 'sent', amount: 140, hostedUrl: page('in_2'), email: 'sent' });
    // Marked done again next week, when Stripe has forgotten every key.
    stripe.aDayLater();
    assert.deepEqual(await invoiceAfterService(b), { status: 'exists' });
  });
  assert.deepEqual(
    [...stripe.invoices.values()].map((i) => [i.id, i.status, i.total, i.emails]),
    [['in_old', 'void', 16000, 0], ['in_2', 'open', 14000, 1]],
  );
  assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: 'in_2', status: 'SENT', amount: 14000 });

  // Paid all the same: what they paid stands, and nothing else is asked.
  const paid = await booking({ discount: 20 });
  await createInvoice({ ref: paid.ref, amount: 16000, stripeId: 'in_old', status: 'SENT' });
  const other = new FakeStripe();
  other.has({ id: 'in_old', status: 'paid', total: 16000, metadata: {} });
  await withStripe(other, async () => assert.deepEqual(await invoiceAfterService(paid), { status: 'paid' }));
  assert.deepEqual(other.asked, ['GET /invoices/in_old']);
});

test('voided with its booking, and the job done after all: a new one, not the voided one again', async () => {
  const b = await booking();
  const stripe = new FakeStripe();
  await withStripe(stripe, async () => {
    await invoiceAfterService(b);
    assert.equal(await settleBookingInvoice(b.ref), true);
    // With the first one's key, Stripe would answer with the first one.
    assert.equal((await invoiceAfterService(b)).status, 'sent');
  });
  assert.deepEqual(
    [...stripe.invoices.values()].map((i) => [i.status, i.total, i.emails]),
    [['void', 16000, 1], ['open', 16000, 1]],
  );
  assert.equal((await getBookingInvoice(b.ref))?.status, 'SENT');
});

test('one the customer already paid is written down as paid, and nothing more is asked of them', async () => {
  const b = await booking();
  // Without the webhook the record still says SENT after they pay.
  await createInvoice({ ref: b.ref, amount: 16000, stripeId: 'in_old', status: 'SENT' });
  const stripe = new FakeStripe();
  stripe.has({ id: 'in_old', status: 'paid', total: 14200 });
  await withStripe(stripe, async () => assert.deepEqual(await invoiceAfterService(b), { status: 'paid' }));
  assert.deepEqual(stripe.asked, ['GET /invoices/in_old']);
  assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: 'in_old', status: 'PAID', amount: 14200 });

  // Paid in a Stripe account that is no longer the one connected.
  const moved = await booking();
  await createInvoice({ ref: moved.ref, amount: 16000, stripeId: 'in_elsewhere', status: 'PAID' });
  const other = new FakeStripe();
  await withStripe(other, async () => assert.deepEqual(await invoiceAfterService(moved), { status: 'paid' }));
  assert.deepEqual(other.asked, ['GET /invoices/in_elsewhere']);
});

test('stopped halfway, the next try finishes that invoice instead of starting another', async () => {
  for (const step of ['/invoiceitems', '/finalize']) {
    for (const fault of ['down', 'lost'] as const) {
      const b = await booking();
      let failing = true;
      const stripe = new FakeStripe((call) => (failing && call.path.endsWith(step) ? fault : undefined));
      await withStripe(stripe, async () => {
        assert.deepEqual(await invoiceAfterService(b), { status: 'failed' });
        assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: 'in_2', status: 'DRAFT', amount: 16000 });
        failing = false;
        const again = await invoiceAfterService(b);
        assert.deepEqual(again, { status: 'sent', amount: 160, hostedUrl: page('in_2'), email: 'sent' }, `${step} ${fault}`);
      });
      assert.deepEqual([...stripe.invoices.values()].map((i) => [i.total, i.emails]), [[16000, 1]], `${step} ${fault}`);
    }
  }
});

test('an error, which Stripe repeats for a day, does not hold the invoice back until tomorrow', async () => {
  const asks = { status: 400, json: { error: { message: 'Add a business name before finalizing invoices' } } };
  for (const step of ['/customers', '/invoices', '/invoiceitems', '/finalize', '/send']) {
    // Stripe failed without doing it, or having done it: it says it can be
    // either. Or it wanted something first, and the owner has done it since.
    for (const [what, fault] of [['not done', BROKEN], ['done', 'broken'], ['refused', asks]] as const) {
      const name = `${step} ${what}`;
      const b = await booking();
      let first = true;
      const stripe = new FakeStripe((call) => {
        if (!first || call.method !== 'POST' || !call.path.endsWith(step)) return undefined;
        first = false;
        return fault;
      });
      const outcome = async () => {
        const said = await invoiceAfterService(b);
        return said.status === 'sent' ? said.email : said.status;
      };
      await withStripe(stripe, async () => {
        assert.equal(await outcome(), 'failed', name);
        assert.equal(await outcome(), 'sent', name);
      });
      const out = [...stripe.invoices.values()].filter((i) => i.status !== 'draft');
      // The worst that is left is the same email twice, or an empty draft that
      // Stripe emails to nobody. Never two invoices, or one with two lines.
      const emails = step === '/send' && fault === 'broken' ? 2 : 1;
      assert.deepEqual(out.map((i) => [i.status, i.total, i.emails]), [['open', 16000, emails]], name);
      assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: out[0].id, status: 'SENT', amount: 16000 }, name);
    }
  }
});

test('two at once, and Stripe saying it failed with a line it did put on: still one line', async () => {
  const b = await booking();
  let first = true;
  const stripe = new FakeStripe((call) => {
    if (!first || call.path !== '/invoiceitems') return undefined;
    first = false;
    return 'broken';
  });
  const said = await withStripe(stripe, () => Promise.all([invoiceAfterService(b), invoiceAfterService(b)]));
  // Whichever got there first is the one Stripe failed.
  assert.deepEqual(said.map((s) => s.status).sort(), ['failed', 'sent']);
  assert.deepEqual([...stripe.invoices.values()].map((i) => [i.status, i.total, i.emails]), [['open', 16000, 1]]);
  assert.equal((await getBookingInvoice(b.ref))?.status, 'SENT');
});

test('an old invoice that Stripe will not take back does not go on reading as sent', async () => {
  // One from before 23 dec, which was never emailed. The page forgets the
  // button after a reload: what is written down has to offer it.
  const b = await booking({ discount: 20 });
  await createInvoice({ ref: b.ref, amount: 16000, stripeId: 'in_old', status: 'SENT' });
  let down = true;
  const stripe = new FakeStripe((call) => (down && call.path.endsWith('/void') ? 'down' : undefined));
  stripe.has({ id: 'in_old', status: 'open', total: 16000, metadata: {} });
  await withStripe(stripe, async () => {
    assert.equal((await invoiceAfterService(b)).status, 'failed');
    assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: 'in_old', status: 'DRAFT', amount: 16000 });
    down = false;
    assert.equal((await invoiceAfterService(b)).status, 'sent');
  });
  assert.equal(stripe.invoices.get('in_old')?.status, 'void');
  const now = await getBookingInvoice(b.ref);
  assert.deepEqual([now?.status, now?.amount], ['SENT', 14000]);
  assert.notEqual(now?.stripeId, 'in_old');
});

test('two at once after an error Stripe keeps repeating are one request, whatever the clock says', async (t) => {
  // Stripe failed without putting the line on, so both find the invoice empty
  // and both ask again: here a minute apart, which a key made from the time
  // would tell apart, and the line would go on twice.
  const b = await booking();
  let first = true;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const stripe = new FakeStripe((call) => {
    if (call.path !== '/invoiceitems') return undefined;
    now += 61_000;
    if (!first) return undefined;
    first = false;
    return BROKEN;
  });
  await withStripe(stripe, async () => {
    assert.equal((await invoiceAfterService(b)).status, 'failed');
    const said = await Promise.all([invoiceAfterService(b), invoiceAfterService(b)]);
    assert.ok(said.every((s) => s.status !== 'failed'), JSON.stringify(said));
  });
  assert.deepEqual([...stripe.invoices.values()].map((i) => [i.status, i.total, i.emails]), [['open', 16000, 1]]);
});

test('however many times it failed today, and wherever, the next try is a new one', async () => {
  const one = [['open', 16000, 1]];
  const out = (stripe: FakeStripe) => [...stripe.invoices.values()].map((i) => [i.status, i.total, i.emails]);

  // First at the customer, then at the invoice.
  const b = await booking();
  let tries = 0;
  const twice = new FakeStripe((call) => {
    if (tries === 1 && call.path === '/customers') return BROKEN;
    if (tries === 2 && call.method === 'POST' && call.path === '/invoices') return BROKEN;
    return undefined;
  });
  const said: string[] = [];
  await withStripe(twice, async () => {
    for (tries = 1; tries <= 3; tries++) said.push((await invoiceAfterService(b)).status);
  });
  assert.deepEqual([said, out(twice)], [['failed', 'failed', 'sent'], one]);

  // The same thing four times, all of them before the owner fixed it.
  const c = await booking();
  let asking = true;
  const asks = { status: 400, json: { error: { message: 'Add a business name before finalizing invoices' } } };
  const stubborn = new FakeStripe((call) => (asking && call.path.endsWith('/finalize') ? asks : undefined));
  await withStripe(stubborn, async () => {
    for (let i = 0; i < 4; i++) assert.equal((await invoiceAfterService(c)).status, 'failed');
    asking = false;
    assert.equal((await invoiceAfterService(c)).status, 'sent');
  });
  assert.deepEqual(out(stubborn), one);

  // And if every key came back as a repeated error, it stops asking.
  const loop = new FakeStripe((call) => (call.path === '/customers' ? { ...BROKEN, replayed: true } : undefined));
  const d = await booking();
  await withStripe(loop, async () => assert.equal((await invoiceAfterService(d)).status, 'failed'));
  assert.equal(loop.calls.length, 21);
});

test('when Stripe cannot be asked what the invoice is, nothing is made', async () => {
  const b = await booking();
  await createInvoice({ ref: b.ref, amount: 16000, stripeId: 'in_old', status: 'SENT' });
  const stripe = new FakeStripe(() => 'down');
  await withStripe(stripe, async () => assert.deepEqual(await invoiceAfterService(b), { status: 'failed' }));
  assert.deepEqual(stripe.asked, ['GET /invoices/in_old']);
  assert.equal((await getBookingInvoice(b.ref))?.status, 'SENT', 'the record stays as it was');
});

test('an email that did not go out is said, with the link, and the next try sends that same invoice', async () => {
  const b = await booking();
  let failing = true;
  const stripe = new FakeStripe((call) => (failing && call.path.endsWith('/send') ? 'down' : undefined));
  await withStripe(stripe, async () => {
    assert.deepEqual(await invoiceAfterService(b), { status: 'sent', amount: 160, hostedUrl: page('in_2'), email: 'failed' });
    assert.equal((await getBookingInvoice(b.ref))?.status, 'DRAFT', 'the customer does not have it');
    failing = false;
    assert.deepEqual(await invoiceAfterService(b), { status: 'sent', amount: 160, hostedUrl: page('in_2'), email: 'sent' });
  });
  assert.deepEqual([...stripe.invoices.values()].map((i) => [i.total, i.emails]), [[16000, 1]]);
  assert.equal((await getBookingInvoice(b.ref))?.status, 'SENT');
});

test('a test key emails nobody, and the panel is told so', async () => {
  const b = await booking();
  await withStripe(new FakeStripe(undefined, false), async () => {
    assert.deepEqual(await invoiceAfterService(b), { status: 'sent', amount: 160, hostedUrl: page('in_2'), email: 'test' });
  });
});

test('booking makes no invoice: the customer pays after the service', async () => {
  process.env.CANCELLATION_SIGNATURE = 'on';
  const { POST } = await import('../app/api/book/route');
  const { calculateQuote } = await import('../lib/quote');
  const quote = calculateQuote({ serviceSlug: 'house-cleaning', bedrooms: 2, bathrooms: 1, sqft: 1200, frequency: 'one_time', city: 'Brooklyn' })!;
  const body = {
    serviceSlug: 'house-cleaning',
    bedrooms: 2,
    bathrooms: 1,
    sqft: 1200,
    frequency: 'one_time',
    date: '2027-01-20',
    time: '10:00 AM',
    name: 'Ana Pérez',
    email: 'ana@example.com',
    phone: '5550100123',
    address: '1 Main St',
    city: 'Brooklyn',
    signature: { name: 'Ana Pérez', accepted: true, lang: 'es', fee: lateFeeCents(quote.low) },
  };
  const stripe = new FakeStripe();
  await withStripe(stripe, async () => {
    const res = await POST(
      new Request('http://localhost/api/book', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    // Stripe is asked only for the card page of the cancellation policy.
    assert.deepEqual(stripe.asked, ['POST /customers', 'POST /checkout/sessions']);
    assert.equal(data.cardUrl, 'https://checkout.stripe.com/c/cs_2');
    assert.equal(await getBookingInvoice(data.bookingId), null);
  });
  delete process.env.CANCELLATION_SIGNATURE;
});

test('an invoice that could not be voided with its booking can be tried again', async () => {
  const { changesFor } = await import('../lib/bookings/store');
  // Stripe unreachable, unreachable at the last step, and failing on its side.
  for (const [at, fault] of [['', 'down'], ['/void', 'down'], ['/void', BROKEN], ['/void', 'broken']] as const) {
    const b = await booking();
    await createInvoice({ ref: b.ref, amount: 16000, stripeId: 'in_open', status: 'SENT' });
    await updateBookingStatus(b.ref, 'CANCELED');
    let failing = true;
    const stripe = new FakeStripe((call) => (failing && call.path.endsWith(at) ? fault : undefined));
    stripe.has({ id: 'in_open', status: 'open', total: 16000 });
    await withStripe(stripe, async () => {
      // Stripe did not void it: the customer can still be asked to pay, and
      // the panel says so instead of "voided".
      assert.equal(await settleBookingInvoice(b.ref), false);
      assert.equal((await getBookingInvoice(b.ref))?.status, 'SENT');
      failing = false;
      assert.equal(await settleBookingInvoice(b.ref), true);
    });
    assert.equal(stripe.invoices.get('in_open')?.status, 'void');
    assert.equal((await getBookingInvoice(b.ref))?.status, 'VOID');
    assert.deepEqual((await changesFor(b.ref)).map((c) => c.kind), ['invoice_voided']);
  }
});
