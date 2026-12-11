import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '../lib/activity/store';
import type { QuoteRow } from '../lib/outcomes/quote';
import type { QuoteEventRecord } from '../lib/outcomes/events';

/**
 * Cotización → resultado: did the customer take the price, did the job take
 * as long as quoted, were they happy — and who said so. The rules live in
 * lib/outcomes/quote.ts; these pin them down, together with the customer's
 * link and the public route that writes what the customer says.
 */

delete process.env.DATABASE_URL;

const load = () => import('../lib/outcomes/quote');

function quote(over: Partial<QuoteRow> = {}): QuoteRow {
  return {
    id: 'vis_q1',
    createdAt: '2026-12-01T15:00:00.000Z',
    serviceSlug: 'house-cleaning',
    city: 'Brooklyn',
    predictedMinutes: 120,
    // Confidence 0.5: the price was quoted ±19%.
    confidence: 0.5,
    source: 'vision-llm',
    quoteLow: 150,
    quoteHigh: 190,
    booking: null,
    ...over,
  };
}

let n = 0;
function event(kind: QuoteEventRecord['kind'], by: QuoteEventRecord['by'], over: Partial<QuoteEventRecord> = {}): QuoteEventRecord {
  n += 1;
  return {
    id: `qe_${n}`,
    analysisId: 'vis_q1',
    kind,
    by,
    createdAt: new Date(Date.UTC(2026, 11, 2, 10, n)).toISOString(),
    ...over,
  };
}

/** A finished job: arrived, one room for `rooms` minutes, left `door` minutes after arriving. */
function job(door: number, rooms: number, over: Partial<Session> = {}): Session {
  const start = Date.UTC(2026, 11, 3, 14, 0);
  return {
    id: `s_${door}_${rooms}_${Math.random()}`,
    loggedBy: 'ana',
    analysisId: 'vis_q1',
    source: 'field',
    crewSize: 1,
    startedAt: new Date(start).toISOString(),
    endedAt: new Date(start + door * 60_000).toISOString(),
    segments: [
      {
        id: 'seg1',
        roomType: 'kitchen',
        startedAt: new Date(start + 5 * 60_000).toISOString(),
        endedAt: new Date(start + (5 + rooms) * 60_000).toISOString(),
        minutes: rooms,
      },
    ],
    quality: [],
    ...over,
  };
}

// ── Did they take it? ────────────────────────────────────────────────────────

test('acceptance: the owner first, then a job, then a booking, then a tap — and a tap is only a wish', async () => {
  const { buildOutcome } = await load();

  assert.deepEqual(buildOutcome(quote(), [], []).accepted, { status: 'unknown' });

  const tapped = buildOutcome(quote(), [], [event('booking_intent', 'customer')]);
  assert.equal(tapped.accepted.status, 'intent', 'a tap on Agendar is not a yes');
  assert.equal(tapped.accepted.from, 'tap');

  const booked = buildOutcome(quote({ booking: { status: 'CONFIRMED', actualMinutes: null, rating: null, comment: null } }), [], []);
  assert.deepEqual(booked.accepted, { status: 'yes', from: 'booking' });

  const canceled = buildOutcome(quote({ booking: { status: 'CANCELED', actualMinutes: null, rating: null, comment: null } }), [], []);
  assert.equal(canceled.accepted.status, 'unknown', 'a canceled booking is not a taken quote');

  const timed = buildOutcome(quote(), [job(130, 100)], [event('booking_intent', 'customer')]);
  assert.deepEqual(timed.accepted, { status: 'yes', from: 'job' });

  const owner = buildOutcome(quote(), [], [event('booking_intent', 'customer'), event('declined', 'owner', { note: 'caro' })]);
  assert.deepEqual(owner.accepted, { status: 'no', from: 'owner', note: 'caro' });
});

test('acceptance: the owner can change their mind, and only the owner can say it', async () => {
  const { buildOutcome } = await load();

  const changed = buildOutcome(quote(), [], [event('declined', 'owner'), event('accepted', 'owner')]);
  assert.equal(changed.accepted.status, 'yes', 'the latest mark wins; the first one stays in the history');

  // A customer row saying "accepted" (which the public route refuses to
  // write anyway) is not read as one.
  const forged = buildOutcome(quote(), [], [event('accepted', 'customer')]);
  assert.equal(forged.accepted.status, 'unknown');

  // Another quote's events are not this one's.
  const other = buildOutcome(quote(), [], [event('accepted', 'owner', { analysisId: 'vis_other' })]);
  assert.equal(other.accepted.status, 'unknown');
});

test('an owner\'s "no" next to a job that happened is shown, not silently believed', async () => {
  const { buildOutcome } = await load();
  const o = buildOutcome(quote(), [job(130, 100)], [event('declined', 'owner')]);
  assert.equal(o.accepted.status, 'no', 'the owner may know it went ahead at a discount');
  assert.equal(o.accepted.despite, 'job');

  const yes = buildOutcome(quote(), [job(130, 100)], [event('accepted', 'owner')]);
  assert.equal(yes.accepted.despite, undefined, 'nothing to flag when they agree');
});

// ── Did it take as long as quoted? ───────────────────────────────────────────

test('duration is door to door, judged with the same band the price was quoted with', async () => {
  const { buildOutcome } = await load();
  const { quoteSpread } = await import('../lib/vision/pricing');
  const band = quoteSpread(0.5);

  // 130 door to door against 120 quoted: +8%, inside ±19%. The rooms alone
  // (100) are not what was billed.
  const within = buildOutcome(quote(), [job(130, 100)], []).duration;
  assert.equal(within.status, 'within');
  assert.equal(within.measuredMinutes, 130);
  assert.equal(within.basis, 'door');
  assert.equal(within.band, band);

  assert.equal(buildOutcome(quote(), [job(160, 140)], []).duration.status, 'longer');
  assert.equal(buildOutcome(quote(), [job(80, 60)], []).duration.status, 'shorter');

  // A sure quote has a narrow band: the same 130 minutes is now too long.
  const sure = buildOutcome(quote({ confidence: 1 }), [job(135, 100)], []).duration;
  assert.equal(sure.band, quoteSpread(1));
  assert.equal(sure.status, 'longer');
});

test('duration: a crew adds up, a missing timer is scaled, a late close uses its rooms, a test is not a job', async () => {
  const { buildOutcome } = await load();

  // Two people, both timed, 70 min door to door each: 140 labour minutes.
  const pair = buildOutcome(quote(), [job(70, 60, { crewSize: 2 }), job(70, 55, { crewSize: 2, loggedBy: 'luis' })], []).duration;
  assert.equal(pair.measuredMinutes, 140);

  // Two people, one timed: the one who did is taken as the measure of both.
  const half = buildOutcome(quote(), [job(70, 60, { crewSize: 2 })], []).duration;
  assert.equal(half.measuredMinutes, 140);

  // Closed the next day: door to door would be twenty hours; the rooms stand in.
  const late = buildOutcome(quote(), [job(1200, 110, { closedLate: true })], []).duration;
  assert.equal(late.measuredMinutes, 110);
  assert.equal(late.basis, 'rooms');

  const practice = buildOutcome(quote(), [job(130, 100, { source: 'test' })], []);
  assert.equal(practice.duration.status, 'unknown', 'source "test" is never data');
  assert.equal(practice.accepted.status, 'unknown', 'nor does it take the quote');

  const running = buildOutcome(quote(), [job(130, 100, { endedAt: undefined })], []);
  assert.equal(running.duration.status, 'unknown', 'a job still running has no length yet');

  const fromBooking = buildOutcome(quote({ booking: { status: 'COMPLETED', actualMinutes: 125, rating: null, comment: null } }), [], []);
  assert.equal(fromBooking.duration.basis, 'booking');
  assert.equal(fromBooking.duration.status, 'within');
});

/** A finished job starting `days` after the first one, `minute` minutes into that day (UTC). */
function visit(door: number, rooms: number, days: number, over: Partial<Session> = {}, minute = 14 * 60): Session {
  const start = Date.UTC(2026, 11, 3 + days, 0, minute);
  return job(door, rooms, {
    startedAt: new Date(start).toISOString(),
    endedAt: new Date(start + door * 60_000).toISOString(),
    ...over,
  });
}

test('a quote timed on two visits is judged by the latest one, never by their sum', async () => {
  const { buildOutcome } = await load();
  // A weekly customer, timed two Mondays running against the same quote.
  const d = buildOutcome(quote(), [visit(120, 100, 0), visit(150, 120, 7)], []).duration;
  assert.equal(d.measuredMinutes, 150, 'the latest visit, not 270');
  assert.equal(d.visits, 2);
  assert.equal(d.status, 'longer');

  // One visit timed by two people, the second arriving half an hour after the
  // first left: still one visit, and the crew adds up.
  const crew = buildOutcome(
    quote(),
    [visit(60, 50, 0, { crewSize: 2 }), visit(60, 50, 0, { crewSize: 2, loggedBy: 'luis' }, 15 * 60 + 30)],
    [],
  ).duration;
  assert.equal(crew.measuredMinutes, 120);
  assert.equal(crew.visits, undefined, 'one visit is not worth saying');

  // Two hours after the first left: another visit, judged alone.
  const apart = buildOutcome(quote(), [visit(60, 50, 0), visit(90, 70, 0, {}, 17 * 60)], []).duration;
  assert.equal(apart.measuredMinutes, 90);
  assert.equal(apart.visits, 2);
});

test('a late close next to a door-to-door is scaled by its overhead, not mixed in as a stopwatch', async () => {
  const { buildOutcome } = await load();
  // A tapped «Me voy»: 200 door to door over 160 of rooms (overhead ×1.25).
  // B was closed late with 140 of rooms: about 175 door to door.
  const d = buildOutcome(
    quote({ predictedMinutes: 400 }),
    [visit(200, 160, 0, { crewSize: 2 }), visit(140, 140, 0, { crewSize: 2, loggedBy: 'luis', closedLate: true })],
    [],
  ).duration;
  assert.equal(d.measuredMinutes, 375);
  assert.equal(d.basis, 'door');
  assert.equal(d.status, 'within', 'not «duró menos» because one person forgot to tap «Me voy»');
});

// ── Were they happy? ─────────────────────────────────────────────────────────

test('satisfaction: the customer\'s own answer beats a review, and a review beats the owner', async () => {
  const { buildOutcome } = await load();
  const reviewed = (rating: number) =>
    quote({ booking: { status: 'COMPLETED', actualMinutes: null, rating, comment: 'Muy bien' } });

  assert.deepEqual(buildOutcome(quote(), [], []).satisfied, { status: 'unknown' });

  const owner = buildOutcome(quote(), [], [event('satisfied', 'owner')]);
  assert.deepEqual(owner.satisfied, { status: 'yes', from: 'owner', note: undefined });

  const four = buildOutcome(reviewed(4), [], [event('unsatisfied', 'owner')]);
  assert.equal(four.satisfied.status, 'yes', 'four stars is happy, whatever the owner read into it');
  assert.equal(four.satisfied.from, 'review');
  assert.equal(four.satisfied.rating, 4);
  assert.equal(buildOutcome(reviewed(3), [], []).satisfied.status, 'no');

  const said = buildOutcome(reviewed(5), [], [event('unsatisfied', 'customer', { note: 'Faltó el horno' }), event('satisfied', 'owner')]);
  assert.deepEqual(said.satisfied, { status: 'no', from: 'customer', note: 'Faltó el horno' });
});

// ── The tiles ────────────────────────────────────────────────────────────────

test('the summary leaves demo quotes out, and an unanswered quote is not a no', async () => {
  const { buildOutcome, summarize } = await load();
  const outcomes = [
    buildOutcome(quote({ id: 'a' }), [job(130, 100, { analysisId: 'a' })], [event('satisfied', 'customer', { analysisId: 'a' })]),
    buildOutcome(quote({ id: 'b' }), [], [event('declined', 'owner', { analysisId: 'b' })]),
    buildOutcome(quote({ id: 'c' }), [], [event('booking_intent', 'customer', { analysisId: 'c' })]),
    buildOutcome(quote({ id: 'd' }), [], []),
    buildOutcome(quote({ id: 'e' }), [job(160, 140, { analysisId: 'e' })], [event('unsatisfied', 'customer', { analysisId: 'e' })]),
    // The stand-in analyzer: seen on the page, never counted.
    buildOutcome(quote({ id: 'f', source: 'heuristic' }), [], [event('accepted', 'owner', { analysisId: 'f' })]),
    // Taken, and nobody has asked yet: the one worth asking.
    buildOutcome(quote({ id: 'g' }), [], [event('accepted', 'owner', { analysisId: 'g' })]),
  ];
  assert.equal(outcomes[5].demo, true);

  const s = summarize(outcomes);
  assert.equal(s.quotes, 6);
  assert.equal(s.demo, 1);
  assert.deepEqual(
    { yes: s.accepted.yes, no: s.accepted.no, intent: s.accepted.intent, unknown: s.accepted.unknown },
    { yes: 3, no: 1, intent: 1, unknown: 1 },
  );
  assert.equal(s.accepted.rate, 3 / 4, 'of the answered ones only');
  assert.equal(s.duration.measured, 2);
  assert.equal(s.duration.within, 1);
  assert.equal(s.duration.longer, 1);
  // 130/120 and 160/120: the median of two is their mean.
  assert.ok(Math.abs((s.duration.medianRatio ?? 0) - (130 / 120 + 160 / 120) / 2) < 1e-9);
  assert.equal(s.satisfied.rate, 0.5);
  // Declined, wished-for and unanswered quotes had no cleaning to like.
  assert.equal(s.satisfied.unknown, 1);

  const empty = summarize([]);
  assert.equal(empty.accepted.rate, null, 'no answers is no rate, not 0%');
  assert.equal(empty.duration.medianRatio, null);
});

// ── What people write ────────────────────────────────────────────────────────

test('notes are kept as written, minus control characters, and capped', async () => {
  const { cleanNote, isKind, NOTE_MAX, CUSTOMER_KINDS, OWNER_KINDS } = await import('../lib/outcomes/events');
  assert.equal(cleanNote('  Faltó\u0000 el   horno  '), 'Faltó el horno');
  assert.equal(cleanNote('uno\n\n\n\ndos'), 'uno\n\ndos');
  assert.equal(cleanNote('   '), undefined);
  assert.equal(cleanNote(42), undefined);
  assert.equal(cleanNote('x'.repeat(NOTE_MAX + 50))?.length, NOTE_MAX);

  assert.equal(isKind('accepted', OWNER_KINDS), true);
  assert.equal(isKind('accepted', CUSTOMER_KINDS), false, 'a customer cannot mark their own quote taken');
  assert.equal(isKind('booking_intent', OWNER_KINDS), false, 'an owner cannot fake a tap');
  assert.equal(isKind('pilot'), false);
});

// ── The customer's link ──────────────────────────────────────────────────────

test('the customer\'s link answers for that quote only, and is no key to the report', async () => {
  const env = process.env as Record<string, string | undefined>;
  const saved = { secret: env.AUTH_SECRET, env: env.NODE_ENV };
  env.AUTH_SECRET = 'outcomes-test-secret-that-is-long-enough-to-use';
  try {
    const link = await import('../lib/reports/link');
    const now = Date.UTC(2026, 11, 7);

    const t = link.feedbackToken('vis_a', now);
    assert.ok(t);
    assert.equal(link.verifyFeedbackToken('vis_a', t, now), true);
    assert.equal(link.verifyFeedbackToken('vis_b', t, now), false, 'another quote');
    assert.equal(link.verifyReportToken('vis_a', t, now), false, 'the customer cannot open the crew report');

    const r = link.reportToken('vis_a', now);
    assert.equal(link.verifyFeedbackToken('vis_a', r, now), false, 'the crew cannot answer for the customer');

    // Some answer the next week; nobody answers in three months.
    assert.equal(link.verifyFeedbackToken('vis_a', t, now + 59 * 86_400_000), true);
    assert.equal(link.verifyFeedbackToken('vis_a', t, now + 61 * 86_400_000), false);

    assert.equal(link.feedbackPath('vis_a', 'x.y'), '/opinion/vis_a?t=x.y');

    // Report links sent before feedback links existed still open: the
    // report's key is derived exactly as it was.
    const expires = Math.floor(now / 1000) + 30 * 86_400;
    const k = createHmac('sha256', env.AUTH_SECRET).update('klaudy/report-link/v1').digest();
    const old = `${expires.toString(36)}.${createHmac('sha256', k).update(`vis_a\n${expires}`).digest('base64url')}`;
    assert.equal(link.verifyReportToken('vis_a', old, now), true);

    // Production without a secret: no links, rather than links signed with
    // the key that is in the repository.
    delete env.AUTH_SECRET;
    env.NODE_ENV = 'production';
    assert.equal(link.feedbackToken('vis_a', now), null);
    assert.equal(link.linksEnabled(), false);
  } finally {
    if (saved.secret === undefined) delete env.AUTH_SECRET;
    else env.AUTH_SECRET = saved.secret;
    env.NODE_ENV = saved.env;
  }
});

// ── The public route ─────────────────────────────────────────────────────────

async function storeQuote(purpose?: 'pilot'): Promise<string> {
  const { saveVisionAnalysis } = await import('../lib/data');
  // Ids without a database are a timestamp: one per millisecond.
  await new Promise((r) => setTimeout(r, 3));
  return saveVisionAnalysis({
    serviceSlug: 'house-cleaning',
    city: 'Brooklyn',
    frameCount: 4,
    analysis: { rooms: [{}], totalMinutes: 120, condition: 'average', confidence: 0.6, source: 'vision-llm' },
    quote: { low: 150, high: 190 },
    ...(purpose ? { purpose } : {}),
  });
}

function post(body: unknown): Request {
  return new Request('http://localhost/api/quote-events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
    body: JSON.stringify(body),
  });
}

test('the public route: a tap counts once, an answer needs the customer\'s link, and "accepted" is not the customer\'s to say', async () => {
  const env = process.env as Record<string, string | undefined>;
  const savedSecret = env.AUTH_SECRET;
  env.AUTH_SECRET = 'outcomes-route-secret-that-is-long-enough-to-use';
  try {
    const { POST } = await import('../app/api/quote-events/route');
    const { listQuoteEvents } = await import('../lib/outcomes/events');
    const { feedbackToken, reportToken } = await import('../lib/reports/link');
    const id = await storeQuote();

    // Tapped twice in a row: one wish.
    assert.equal((await POST(post({ analysisId: id, kind: 'booking_intent' }))).status, 204);
    assert.equal((await POST(post({ analysisId: id, kind: 'booking_intent' }))).status, 204);
    // A quote that does not exist: nothing written, and nothing to tell.
    assert.equal((await POST(post({ analysisId: 'vis_nope', kind: 'booking_intent' }))).status, 204);

    assert.equal((await POST(post({ analysisId: id, kind: 'accepted' }))).status, 422);

    assert.equal((await POST(post({ analysisId: id, kind: 'unsatisfied' }))).status, 404, 'no link');
    assert.equal((await POST(post({ analysisId: id, kind: 'unsatisfied', t: reportToken(id) }))).status, 404, 'the crew link');
    const ok = await POST(post({ analysisId: id, kind: 'unsatisfied', t: feedbackToken(id), note: ' Faltó\u0007 el horno ' }));
    assert.equal(ok.status, 200);

    const events = await listQuoteEvents([id, 'vis_nope']);
    assert.deepEqual(
      events.map((e) => [e.analysisId, e.kind, e.by, e.note]),
      [
        [id, 'booking_intent', 'customer', undefined],
        [id, 'unsatisfied', 'customer', 'Faltó el horno'],
      ],
    );
  } finally {
    if (savedSecret === undefined) delete env.AUTH_SECRET;
    else env.AUTH_SECRET = savedSecret;
  }
});

test('the team\'s own captures at /pilot are not quotes on the dashboard', async () => {
  const { getQuoteRows, visionAnalysisExists } = await import('../lib/data');
  const customer = await storeQuote();
  const pilot = await storeQuote('pilot');

  const ids = (await getQuoteRows()).map((r) => r.id);
  assert.ok(ids.includes(customer));
  assert.ok(!ids.includes(pilot));
  assert.equal(await visionAnalysisExists(pilot), true, 'still stored, still the pilot\'s');
  assert.equal(await visionAnalysisExists('vis_' + 'x'.repeat(80)), false);

  const row = (await getQuoteRows()).find((r) => r.id === customer)!;
  assert.deepEqual(
    { minutes: row.predictedMinutes, low: row.quoteLow, high: row.quoteHigh, city: row.city, booking: row.booking },
    { minutes: 120, low: 150, high: 190, city: 'Brooklyn', booking: null },
  );
});

// ── And it never reaches a price ─────────────────────────────────────────────

test('nothing that prices reads what customers said about earlier prices', () => {
  // Whether a customer took a quote, or liked the job, must never move the
  // next price they get: that is pricing on personal data (CLAUDE.md, the
  // Algorithmic Pricing Disclosure Act). If acceptance ever informs a city's
  // rate, it is the owner's decision, made on totals, not an import here.
  const roots = ['lib/vision', 'lib/capture', 'lib/live', 'app/api/vision', 'app/api/v1', 'app/api/public'];
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(name) && /lib\/outcomes|@\/lib\/outcomes|\.\.\/outcomes/.test(readFileSync(path, 'utf8'))) {
        offenders.push(path);
      }
    }
  };
  for (const root of roots) walk(root);
  assert.deepEqual(offenders, []);
});
