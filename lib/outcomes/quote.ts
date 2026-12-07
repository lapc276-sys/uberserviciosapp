import { quoteSpread } from '../vision/pricing';
import { sessionSpan, type Session } from '../activity/store';
import type { QuoteEventRecord } from './events';

/**
 * Every camera quote, and what happened next (owner's request, 7 dec 2026,
 * after YC's "build feedback into every core workflow"): did the customer
 * take it, did the job take as long as quoted, was the customer happy.
 *
 * The engine already compared minutes quoted with minutes measured. This
 * closes the loop on the business: a price nobody takes is wrong in a way the
 * timer never sees, and so is a job that fit its hours and left the customer
 * unhappy.
 *
 * Pure: the page gathers the rows, this decides. Every rule is here, in one
 * place, with its reason.
 */

/** One quote, as the dashboard needs it. Read without the analysis payload. */
export interface QuoteRow {
  id: string;
  createdAt: string;
  serviceSlug: string;
  city: string | null;
  predictedMinutes: number;
  confidence: number;
  source: string;
  quoteLow: number;
  quoteHigh: number;
  /** The booking this quote became, when one was made in the app. */
  booking?: { status: string; actualMinutes: number | null; rating: number | null; comment: string | null } | null;
}

export type AcceptedStatus = 'yes' | 'no' | 'intent' | 'unknown';
export type DurationStatus = 'within' | 'longer' | 'shorter' | 'unknown';
export type SatisfiedStatus = 'yes' | 'no' | 'unknown';

export interface QuoteOutcome {
  quote: QuoteRow;
  /** Priced by the stand-in analyzer: shown, never counted. */
  demo: boolean;
  accepted: {
    status: AcceptedStatus;
    from?: 'owner' | 'job' | 'booking' | 'tap';
    note?: string;
    /** The owner said no, and yet a job was timed or booked against this quote. */
    despite?: 'job' | 'booking';
  };
  duration: {
    status: DurationStatus;
    /** Labour minutes measured, comparable with the quote's minutes. */
    measuredMinutes?: number;
    /** measured ÷ quoted. */
    ratio?: number;
    /** The same band the price was quoted with, as a share. */
    band: number;
    basis?: 'door' | 'rooms' | 'booking';
  };
  satisfied: { status: SatisfiedStatus; from?: 'customer' | 'owner' | 'review'; note?: string; rating?: number };
}

export interface OutcomeSummary {
  /** Real quotes; demo ones are left out of every rate. */
  quotes: number;
  demo: number;
  accepted: { yes: number; no: number; intent: number; unknown: number; rate: number | null };
  duration: { measured: number; within: number; longer: number; shorter: number; medianRatio: number | null };
  /** `unknown`: taken quotes nobody has answered for yet — the ones worth asking. */
  satisfied: { yes: number; no: number; unknown: number; rate: number | null };
}

/** Below this many, a rate is an anecdote — the same cut as the timings panel. */
export const FEW_SAMPLES = 5;

/** A review this good or better is a happy customer. */
const HAPPY_RATING = 4;

function latest(events: QuoteEventRecord[], kinds: string[], by?: string): QuoteEventRecord | undefined {
  let found: QuoteEventRecord | undefined;
  for (const e of events) {
    if (!kinds.includes(e.kind) || (by && e.by !== by)) continue;
    if (!found || e.createdAt >= found.createdAt) found = e;
  }
  return found;
}

/**
 * Labour minutes a job really took, comparable with the quote's: door to door
 * (the quote's minutes are billed time, travel inside the home and packing up
 * included), each person's share added up. A job closed late has no honest
 * door-to-door, so its rooms stand in. When fewer people timed the job than
 * worked it, the ones who did are taken as the rest's measure.
 */
function measured(sessions: Session[]): { minutes: number; basis: 'door' | 'rooms' } | null {
  const ended = sessions.filter((s) => s.endedAt);
  if (ended.length === 0) return null;
  let minutes = 0;
  let doors = 0;
  for (const s of ended) {
    if (s.closedLate) {
      minutes += sessionSpan(s).taskMinutes;
    } else {
      minutes += sessionSpan(s).doorToDoorMinutes ?? 0;
      doors += 1;
    }
  }
  const crew = Math.max(1, ...ended.map((s) => s.crewSize || 1));
  if (ended.length < crew) minutes = (minutes * crew) / ended.length;
  if (minutes <= 0) return null;
  return { minutes: Math.round(minutes), basis: doors > 0 ? 'door' : 'rooms' };
}

export function buildOutcome(quote: QuoteRow, sessions: Session[], events: QuoteEventRecord[]): QuoteOutcome {
  const mine = events.filter((e) => e.analysisId === quote.id);
  const jobs = sessions.filter((s) => s.analysisId === quote.id && s.source !== 'test');
  const band = quoteSpread(quote.confidence);

  // ── Did they take it? ────────────────────────────────────────────────────
  // The owner's word first: they spoke to the customer, and only they know
  // that the job went ahead at a lower price than the one quoted. Then what
  // can only happen to a taken quote — a timed job, a booking. A tap on the
  // button to book is wanting to, not having done it, and is said as such.
  //
  // An owner's "no" next to a job that happened is said too, not settled
  // here: the customer may have come back a week later, or the job went
  // ahead at a discount. Either way it is the owner's to look at.
  let accepted: QuoteOutcome['accepted'];
  const mark = latest(mine, ['accepted', 'declined'], 'owner');
  const happened: 'job' | 'booking' | undefined =
    jobs.length > 0 ? 'job' : quote.booking && quote.booking.status !== 'CANCELED' ? 'booking' : undefined;
  if (mark) {
    accepted = { status: mark.kind === 'accepted' ? 'yes' : 'no', from: 'owner', note: mark.note };
    if (mark.kind === 'declined' && happened) accepted.despite = happened;
  } else if (happened) accepted = { status: 'yes', from: happened };
  else if (mine.some((e) => e.kind === 'booking_intent')) accepted = { status: 'intent', from: 'tap' };
  else accepted = { status: 'unknown' };

  // ── Did it take as long as quoted? ───────────────────────────────────────
  // Judged with the band the price was given: inside it, the quote was right
  // as far as it promised to be.
  const timed = measured(jobs);
  const real = timed ?? (quote.booking?.actualMinutes ? { minutes: quote.booking.actualMinutes, basis: 'booking' as const } : null);
  let duration: QuoteOutcome['duration'] = { status: 'unknown', band };
  if (real && quote.predictedMinutes > 0) {
    const ratio = real.minutes / quote.predictedMinutes;
    duration = {
      status: ratio > 1 + band ? 'longer' : ratio < 1 - band ? 'shorter' : 'within',
      measuredMinutes: real.minutes,
      ratio,
      band,
      basis: real.basis,
    };
  }

  // ── Were they happy? ─────────────────────────────────────────────────────
  // The customer's own answer beats anybody's reading of it, the owner's
  // included. A review left in the app counts as the customer's.
  let satisfied: QuoteOutcome['satisfied'];
  const said = latest(mine, ['satisfied', 'unsatisfied'], 'customer');
  const told = latest(mine, ['satisfied', 'unsatisfied'], 'owner');
  const rating = quote.booking?.rating ?? null;
  if (said) satisfied = { status: said.kind === 'satisfied' ? 'yes' : 'no', from: 'customer', note: said.note };
  else if (rating !== null) {
    satisfied = { status: rating >= HAPPY_RATING ? 'yes' : 'no', from: 'review', rating, note: quote.booking?.comment ?? undefined };
  } else if (told) satisfied = { status: told.kind === 'satisfied' ? 'yes' : 'no', from: 'owner', note: told.note };
  else satisfied = { status: 'unknown' };

  return { quote, demo: quote.source === 'heuristic', accepted, duration, satisfied };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarize(outcomes: QuoteOutcome[]): OutcomeSummary {
  const real = outcomes.filter((o) => !o.demo);
  const count = <T extends string>(pick: (o: QuoteOutcome) => T, value: T) => real.filter((o) => pick(o) === value).length;

  const yes = count((o) => o.accepted.status, 'yes');
  const no = count((o) => o.accepted.status, 'no');
  const happy = count((o) => o.satisfied.status, 'yes');
  const unhappy = count((o) => o.satisfied.status, 'no');
  const ratios = real.map((o) => o.duration.ratio).filter((r): r is number => typeof r === 'number');

  return {
    quotes: real.length,
    demo: outcomes.length - real.length,
    accepted: {
      yes,
      no,
      intent: count((o) => o.accepted.status, 'intent'),
      unknown: count((o) => o.accepted.status, 'unknown'),
      // Of the quotes with an answer: an unanswered one is not a no.
      rate: yes + no > 0 ? yes / (yes + no) : null,
    },
    duration: {
      measured: ratios.length,
      within: count((o) => o.duration.status, 'within'),
      longer: count((o) => o.duration.status, 'longer'),
      shorter: count((o) => o.duration.status, 'shorter'),
      medianRatio: median(ratios),
    },
    satisfied: {
      yes: happy,
      no: unhappy,
      // Of the taken ones: a quote nobody accepted has no cleaning to like.
      unknown: real.filter((o) => o.accepted.status === 'yes' && o.satisfied.status === 'unknown').length,
      rate: happy + unhappy > 0 ? happy / (happy + unhappy) : null,
    },
  };
}
