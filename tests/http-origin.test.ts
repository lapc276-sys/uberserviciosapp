import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestOrigin } from '../lib/http-origin';

/**
 * Sending somebody back to the site after a login link or Stripe's card page.
 * Behind a proxy the server's own address is 0.0.0.0:3000 (Replit), and that
 * is where a customer who had just saved their card used to land.
 */

delete process.env.DATABASE_URL;
delete process.env.STRIPE_SECRET_KEY;

const from = (url: string, headers: Record<string, string> = {}) => requestOrigin(new Request(url, { headers }));

test('the address the person used, not the one the server listens on', () => {
  const listening = 'http://0.0.0.0:3000/pros/auth';
  assert.equal(from(listening, { 'x-forwarded-host': 'app.example.com', 'x-forwarded-proto': 'https' }), 'https://app.example.com');
  // A chain of proxies: the first one is the one the browser talked to.
  assert.equal(
    from(listening, { 'x-forwarded-host': 'app.example.com, 10.0.0.4', 'x-forwarded-proto': 'https,http' }),
    'https://app.example.com',
  );
  assert.equal(from(listening, { host: 'app.example.com', 'x-forwarded-proto': 'https' }), 'https://app.example.com');
  // A laptop, with no proxy at all.
  assert.equal(from('http://localhost:3000/x', { host: 'localhost:3000' }), 'http://localhost:3000');
  assert.equal(from('http://localhost:3000/x'), 'http://localhost:3000');
});

test('a host that is not a host is not used', () => {
  for (const bad of ['app.example.com/@evil.test', 'evil.test\\@x', 'a b', 'javascript:alert(1)', '']) {
    assert.equal(from('http://localhost:3000/x', { 'x-forwarded-host': bad, host: 'localhost:3000' }), 'http://localhost:3000', bad);
  }
  assert.equal(
    from('http://localhost:3000/x', { host: 'app.example.com', 'x-forwarded-proto': 'javascript' }),
    'http://app.example.com',
  );
});

const PROXIED = { 'x-forwarded-host': 'app.example.com', 'x-forwarded-proto': 'https' };

test('a pro’s login link ends on the site, signed in', async () => {
  const { createMagicToken } = await import('../lib/pro-auth');
  const { GET } = await import('../app/api/pros/auth/verify/route');
  const open = (token: string) =>
    GET(new Request(`http://0.0.0.0:3000/api/pros/auth/verify?token=${encodeURIComponent(token)}`, { headers: PROXIED }));

  const token = await createMagicToken('maria@homigo.com');
  const first = await open(token);
  assert.equal(first.headers.get('location'), 'https://app.example.com/pros');
  assert.ok(first.headers.get('set-cookie'));
  // Once: the second time it is a login page, on the site too.
  assert.equal((await open(token)).headers.get('location'), 'https://app.example.com/pros/login?error=used');
  assert.equal((await open('nope')).headers.get('location'), 'https://app.example.com/pros/login?error=invalid');
});

test('back from Stripe’s card page, the customer lands on their booking', async () => {
  const { createBooking } = await import('../lib/data');
  const { bookingToken } = await import('../lib/reports/link');
  const { GET } = await import('../app/api/reserva/[ref]/card/route');
  const { ref } = await createBooking({
    ref: 'ORIGIN-1',
    serviceSlug: 'house-cleaning',
    serviceName: 'House Cleaning',
    bedrooms: 1,
    bathrooms: 1,
    frequency: 'one_time',
    date: '2027-01-15',
    time: '10:00 AM',
    quoteLow: 100,
    quoteHigh: 120,
    name: 'Ana Pérez',
    email: 'ana@example.com',
    phone: '5550100',
    address: '1 Main St',
    city: 'Brooklyn',
  });
  const token = bookingToken(ref)!;
  const res = await GET(
    new Request(`http://0.0.0.0:3000/api/reserva/${ref}/card?t=${encodeURIComponent(token)}&session_id=cs_1`, { headers: PROXIED }),
    { params: Promise.resolve({ ref }) },
  );
  assert.equal(res.status, 303);
  const to = new URL(res.headers.get('location')!);
  assert.equal(to.origin, 'https://app.example.com');
  assert.equal(to.pathname, `/reserva/${ref}`);
  // No Stripe here, so nothing was saved, and the page is told so.
  assert.equal(to.searchParams.get('card'), 'failed');
});
