import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The business has no phone, email or WhatsApp until somebody sets them
 * (lib/config/site.ts), and a customer who booked got a text that ended
 * "Reply or call null." Nothing a customer reads may print an empty setting.
 */

for (const key of ['DATABASE_URL', 'TWILIO_ACCOUNT_SID', 'OPENAI_API_KEY']) delete process.env[key];
// Blank and not absent: that is what somebody who copies .env.example has.
for (const key of ['NEXT_PUBLIC_CONTACT_PHONE', 'NEXT_PUBLIC_CONTACT_EMAIL', 'NEXT_PUBLIC_WHATSAPP', 'RESEND_FROM']) process.env[key] = '';
process.env.RESEND_API_KEY = 're_fake';

test('with nothing set, nobody is told to call null', async () => {
  const { site } = await import('../lib/config/site');
  assert.deepEqual([site.phone, site.email, site.whatsapp], [null, null, null], 'blank is not set');
  const { reachUs } = await import('../lib/contact');
  const { buildSystemPrompt, fallbackReply } = await import('../lib/assistant');
  const { reminderEmail, sendEmail } = await import('../lib/email');
  const { runBookingAutomations } = await import('../lib/automations');

  // What was texted and emailed, as the customer would get it.
  const texts: string[] = [];
  const mails: Record<string, unknown>[] = [];
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    mails.push(JSON.parse(String(init?.body)));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  console.log = (...args: unknown[]) => void texts.push(args.join(' '));
  try {
    await runBookingAutomations({
      bookingId: 'HMG-1',
      serviceSlug: 'house-cleaning',
      name: 'Ana Pérez',
      email: 'ana@example.com',
      phone: '5550100123',
      address: '1 Main St',
      city: 'Brooklyn',
      date: '2027-01-15',
      time: '10:00 AM',
      frequency: 'one_time',
      quote: null,
    });
    await sendEmail({ to: 'ana@example.com', subject: 'x', html: 'x' });
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }

  const sms = texts.find((t) => t.includes('[sms]') && t.includes('booked!'))!;
  assert.match(sms, /We'll remind you before\.$/);
  assert.equal(mails.length, 2);
  for (const mail of mails) {
    assert.ok(!('reply_to' in mail), 'no address, so no field');
    assert.match(String(mail.from), /^\S.* <\S+@\S+>$/, 'and always a sender: Resend refuses the email without one');
  }

  const reminder = reminderEmail({ name: 'Ana', serviceName: 'House Cleaning', date: '2027-01-15', time: '10:00 AM', when: '24h' });
  const read = [
    ...texts,
    ...mails.map((m) => String(m.html)),
    reminder.html,
    reachUs(),
    buildSystemPrompt('web'),
    buildSystemPrompt('whatsapp'),
    fallbackReply('hello'),
    fallbackReply('I want to cancel tomorrow'),
  ];
  for (const text of read) assert.doesNotMatch(text, /\b(null|undefined)\b/, text.slice(0, 120));
});
