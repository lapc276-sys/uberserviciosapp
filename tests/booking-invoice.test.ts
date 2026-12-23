import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBooking, getBookingInvoice } from '../lib/data';
import { bookingInvoiceAmount, invoiceAfterService } from '../lib/bookings/invoice';
import { createInvoiceForBooking } from '../lib/stripe';
import { lateFeeCents } from '../lib/bookings/policy';

/**
 * The booking's invoice (owner's decision, 23 dec 2026; lib/bookings/invoice.ts):
 * made when the job is done, not when it is booked — every page promises
 * "You're only charged after the service" — with its line on it, once, and
 * with the promo the customer was shown.
 */

delete process.env.DATABASE_URL;
delete process.env.STRIPE_SECRET_KEY;

type Call = { path: string; body: URLSearchParams; idempotency: string | null };

async function withStripe<T>(answer: (path: string) => object, fn: (calls: Call[]) => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  const calls: Call[] = [];
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
    const path = String(url).replace('https://api.stripe.com/v1', '').split('?')[0];
    calls.push({ path, body: new URLSearchParams(String(init?.body ?? '')), idempotency: init?.headers?.['Idempotency-Key'] ?? null });
    return new Response(JSON.stringify(answer(path)), { status: 200 });
  }) as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.STRIPE_SECRET_KEY;
  }
}

const STRIPE = (path: string): object => {
  if (path === '/customers') return { id: 'cus_1' };
  if (path === '/invoices') return { id: 'in_1' };
  if (path === '/invoiceitems') return { id: 'ii_1' };
  if (path === '/invoices/in_1/finalize') return { id: 'in_1', hosted_invoice_url: 'https://pay.stripe.com/i/in_1' };
  if (path === '/checkout/sessions') return { id: 'cs_1', url: 'https://checkout.stripe.com/c/cs_1' };
  return {};
};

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

test('the line is created on the invoice, not loose before it: a loose line leaves a $0 invoice', async () => {
  await withStripe(STRIPE, async (calls) => {
    const result = await createInvoiceForBooking({ ref: 'HMG-1', email: 'a@b.co', name: 'Ana', serviceName: 'House Cleaning', amount: 160 });
    assert.deepEqual(result, { invoiceId: 'in_1', hostedUrl: 'https://pay.stripe.com/i/in_1', amount: 16000 });
    assert.deepEqual(calls.map((c) => c.path), ['/customers', '/invoices', '/invoiceitems', '/invoices/in_1/finalize']);
    const item = calls[2];
    assert.equal(item.body.get('invoice'), 'in_1');
    assert.equal(item.body.get('amount'), '16000');
    assert.equal(calls[1].body.get('collection_method'), 'send_invoice');
    // Keyed by the booking: a retry is the same invoice, not a second one.
    assert.deepEqual(calls.map((c) => c.idempotency), [
      'booking_customer_HMG-1',
      'booking_invoice_HMG-1',
      'booking_item_HMG-1',
      'booking_finalize_HMG-1',
    ]);
  });
});

test('the amount: the middle of the quote, less the promo the customer saw', () => {
  const base = { serviceSlug: 'house-cleaning' };
  assert.equal(bookingInvoiceAmount({ ...base, quoteLow: 140, quoteHigh: 180, discount: null }), 160);
  assert.equal(bookingInvoiceAmount({ ...base, quoteLow: 140, quoteHigh: 180, discount: 20 }), 140);
  assert.equal(bookingInvoiceAmount({ ...base, quoteLow: 141, quoteHigh: 180, discount: null }), 161);
  assert.equal(bookingInvoiceAmount({ ...base, quoteLow: 40, quoteHigh: 50, discount: 100 }), 0, 'never below zero');
  assert.ok(bookingInvoiceAmount({ ...base, quoteLow: null, quoteHigh: null, discount: null }) > 0, 'no quote: the base price');
});

test('a finished job is invoiced once, however many times it is marked done', async () => {
  const b = await booking({ discount: 20 });
  await withStripe(STRIPE, async (calls) => {
    const first = await invoiceAfterService(b);
    assert.deepEqual(first, { status: 'sent', amount: 140, hostedUrl: 'https://pay.stripe.com/i/in_1' });
    const count = calls.length;
    assert.deepEqual(await invoiceAfterService(b), { status: 'exists' });
    assert.equal(calls.length, count, 'the second "Completed" does not call Stripe');
  });
  assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: 'in_1', status: 'SENT', amount: 14000 });
});

test('without Stripe the invoice is a draft to settle by hand', async () => {
  const b = await booking();
  assert.deepEqual(await invoiceAfterService(b), { status: 'draft', amount: 160, hostedUrl: null });
  assert.deepEqual(await getBookingInvoice(b.ref), { stripeId: null, status: 'DRAFT', amount: 16000 });
});

test('booking makes no invoice: the customer pays after the service', async () => {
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
  await withStripe(STRIPE, async (calls) => {
    const res = await POST(
      new Request('http://localhost/api/book', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    // Stripe is asked only for the card page of the cancellation policy.
    assert.ok(!calls.some((c) => c.path.startsWith('/invoice')), calls.map((c) => c.path).join(', '));
    assert.equal(data.cardUrl, 'https://checkout.stripe.com/c/cs_1');
    assert.equal(await getBookingInvoice(data.bookingId), null);
  });
});
