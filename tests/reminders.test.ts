import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The reminder two days before (app/api/cron/reminders): it says until when
 * changing or cancelling is free, and only when that is true. After a late
 * change of date, cancelling costs the fee however far off the new date is,
 * and "free until Monday" would be a lie that ends in a charge.
 */

delete process.env.DATABASE_URL;
delete process.env.CRON_SECRET;
// Before anything reads them: the email module looks once, when it loads.
process.env.RESEND_API_KEY = 're_fake';
process.env.CANCELLATION_SIGNATURE = 'on';

/** Forty-eight hours from now, on the clock in Brooklyn. */
function inTwoDays(): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(new Date(Date.now() + 48 * 3_600_000));
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()}` };
}

test('two days before, it says until when cancelling is free — and not after a late change of date', async () => {
  const { createBooking } = await import('../lib/data');
  const { feeForBooking, signPolicy } = await import('../lib/bookings/actions');
  const { addBookingChange } = await import('../lib/bookings/store');
  const { GET } = await import('../app/api/cron/reminders/route');

  const sent: { to: string; html: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    assert.equal(String(url), 'https://api.resend.com/emails');
    const { to, html } = JSON.parse(String(init?.body));
    sent.push({ to: to[0], html });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  try {
    const book = async (who: string, signed: boolean) => {
      const booking = await createBooking({
        ref: `REM-${who}`,
        serviceSlug: 'house-cleaning',
        serviceName: 'House Cleaning',
        bedrooms: 2,
        bathrooms: 1,
        frequency: 'one_time',
        ...inTwoDays(),
        quoteLow: 125,
        quoteHigh: 160,
        name: 'Ana Pérez',
        email: `${who}@example.com`,
        phone: '5550100',
        address: '1 Main St',
        city: 'Brooklyn',
      });
      if (signed) {
        const done = await signPolicy(booking, { name: 'Ana Pérez', accepted: true, lang: 'en', feeShown: feeForBooking(booking) });
        assert.ok(done.ok);
      }
      return booking;
    };
    await book('on-time', true);
    const moved = await book('moved-late', true);
    await addBookingChange({ bookingRef: moved.ref, kind: 'move', by: 'customer', late: true });
    await book('unsigned', false);

    sent.length = 0;
    const res = await GET(new Request('http://localhost/api/cron/reminders'));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).remind48, 3);

    const to = (who: string) => sent.find((m) => m.to === `${who}@example.com`)!.html;
    assert.match(to('on-time'), /cancel free of charge until/);
    assert.doesNotMatch(to('moved-late'), /free/i, 'it costs the fee now');
    assert.match(to('moved-late'), /My booking/, 'and the link still says what');
    // Free whatever the hour: a deadline would be a false one.
    assert.doesNotMatch(to('unsigned'), /until/i);

    // Once each: the cron runs every hour.
    sent.length = 0;
    await GET(new Request('http://localhost/api/cron/reminders'));
    assert.deepEqual(sent, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});
