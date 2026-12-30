import type { Lang } from '../capture/lang';
import { timezoneForCity } from '../config/cities';
import { hoursUntil, zonedToInstant } from '../timezone';

/**
 * The cancellation policy a customer signs when they book (owner's decision,
 * 22 dec 2026: "mucha gente cancela a último momento").
 *
 *   - Up to 24 hours before: cancel or change the date, free. The site always
 *     promised this; now it is signed.
 *   - Inside 24 hours: the date can be changed once, free. Cancelling costs the
 *     late fee, and so does a cleaner who arrives on time and cannot get in.
 *   - Once the date was changed inside the 24 hours, the booking can no longer
 *     be cancelled free, however far off the new date is. Otherwise a late
 *     move followed by an early cancel would be exactly the free late
 *     cancellation the policy exists to stop. The signed text says so.
 *   - The fee is half the lowest price quoted, after any promo, before tax,
 *     and the amount in dollars is written into what the customer signs. A fee
 *     somebody cannot see before agreeing to it is the one a bank reverses.
 *   - Without a signature there is no fee: an older booking, or one made
 *     another way, cancels free. Nothing is charged on terms nobody accepted.
 *
 *   - Once the start time has passed, the customer can no longer cancel from
 *     their link. By then somebody is cleaning, or has finished and is waiting
 *     to be paid: "cancel" would mean half the price for a job that was done.
 *     The owner still can.
 *
 * Same for every customer, always: the fee comes from the booking's price,
 * never from who the customer is or what they did before (the pricing rule in
 * CLAUDE.md). And it is not legal advice: a lawyer reads it before it is the
 * text a customer signs in production, and until then nobody is asked to sign
 * it (signing.ts).
 *
 * Pure functions and plain data, so the booking form can show exactly the
 * text the server will store.
 */

/** Owner's decision: the window the site always promised. */
export const FREE_CANCEL_HOURS = 24;
/** Owner's decision, 22 dec 2026: half the lowest quoted price. */
export const LATE_FEE_SHARE = 0.5;
/** Owner's decision, 22 dec 2026: one free change of date inside the 24 hours. */
export const FREE_LATE_MOVES = 1;
/**
 * The version of the text below. Change it whenever the wording changes: what
 * a customer signed is stored word for word, and a new version means asking
 * for a new signature, never editing an old one.
 */
export const POLICY_VERSION = 'cancel-2026-12-22';
/** Typo protection for a new date (year 2062), not a policy: the booking form has no limit either. */
export const MAX_MOVE_DAYS = 365;

/** The slots the booking form offers. A moved booking lands on one of them too. */
export const BOOKING_TIMES = ['08:00 AM', '10:00 AM', '12:00 PM', '02:00 PM', '04:00 PM'] as const;

export type BookingState = 'PENDING' | 'SCHEDULED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELED';

/** A booking can still be changed while nobody has started on it. */
const OPEN: readonly BookingState[] = ['PENDING', 'SCHEDULED'];

/**
 * The late fee in cents, or null when there is no price to take half of.
 * Half the lowest quoted price after the promo, before tax, rounded to the
 * cent.
 */
export function lateFeeCents(quoteLow: number | null | undefined, discount?: number | null): number | null {
  if (typeof quoteLow !== 'number' || !Number.isFinite(quoteLow) || quoteLow <= 0) return null;
  const price = Math.max(0, quoteLow - Math.max(0, discount ?? 0));
  const cents = Math.round(price * LATE_FEE_SHARE * 100);
  return cents > 0 ? cents : null;
}

/** "$62" or "$62.50". */
export function formatFee(cents: number): string {
  const whole = cents % 100 === 0;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(cents / 100);
}

export interface PolicyTextInput {
  lang: Lang;
  company: string;
  serviceName: string;
  /** The booking's date and slot as booked: "2026-12-28", "10:00 AM". */
  date: string;
  time: string;
  feeCents: number | null;
  city: string;
}

/**
 * The text the customer reads and signs, with this booking's amount in it.
 * Stored word for word with the signature, so changing this function never
 * changes what anybody already agreed to — bump POLICY_VERSION when it changes.
 *
 * Built from what the booking form already knows before the booking exists
 * (no booking number: that is made when it is confirmed), so the form shows
 * the very text the server stores. The record keeps the booking number.
 */
export function policyText(p: PolicyTextInput): string {
  const fee = p.feeCents !== null ? formatFee(p.feeCents) : null;
  if (p.lang === 'en') {
    return [
      `Cancellation policy — ${p.company}`,
      `${p.serviceName}, ${p.date} at ${p.time}, ${p.city}`,
      '',
      `1. You can cancel or change the date free of charge up to ${FREE_CANCEL_HOURS} hours before the cleaning is due to start.`,
      `2. With less than ${FREE_CANCEL_HOURS} hours to go, you can change the date once, free of charge. After that change, the booking can no longer be cancelled free of charge.`,
      `3. If you cancel with less than ${FREE_CANCEL_HOURS} hours to go, or the cleaner arrives on time and cannot get in, the fee is ${
        fee ? `${fee}: half` : 'half'
      } the lowest price in your quote.`,
      `4. To cancel or change the date, use your booking link or write to ${p.company}. The ${FREE_CANCEL_HOURS} hours are counted in ${p.city} local time.`,
      '',
      `By typing my name I accept this policy and authorize ${p.company} to charge that fee to the card I save for this booking. If there is no card or the charge fails, I will receive an invoice for the same amount.`,
    ].join('\n');
  }
  return [
    `Política de cancelación — ${p.company}`,
    `${p.serviceName}, ${p.date} a las ${p.time}, ${p.city}`,
    '',
    `1. Puedes cancelar o cambiar la fecha sin cargo hasta ${FREE_CANCEL_HOURS} horas antes de la hora de la limpieza.`,
    `2. Con menos de ${FREE_CANCEL_HOURS} horas, puedes cambiar la fecha una vez sin cargo. Después de ese cambio, la reserva ya no se puede cancelar sin cargo.`,
    `3. Si cancelas con menos de ${FREE_CANCEL_HOURS} horas, o si quien va a limpiar llega a la hora y no puede entrar, el cargo es ${
      fee ? `de ${fee}: la mitad` : 'la mitad'
    } del precio más bajo de tu cotización.`,
    `4. Para cancelar o cambiar la fecha, usa el enlace de tu reserva o escribe a ${p.company}. Las ${FREE_CANCEL_HOURS} horas se cuentan con la hora local de ${p.city}.`,
    '',
    `Al escribir mi nombre acepto esta política y autorizo a ${p.company} a cobrar ese cargo a la tarjeta que guarde para esta reserva. Si no hay tarjeta o el cobro no pasa, me llegará una factura por la misma cantidad.`,
  ].join('\n');
}

/** A typed name that can stand as a signature: two letters at least, one line, not absurdly long. */
export function cleanSignedName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 120) return null;
  return /\p{L}.*\p{L}/u.test(name) ? name : null;
}

export interface PolicyFacts {
  status: BookingState;
  /** Hours from now until the cleaning starts; null when the date cannot be read. */
  hoursBefore: number | null;
  /** Date changes already made inside the 24 hours. */
  lateMoves: number;
  /** Whether the customer signed the policy for this booking. */
  signed: boolean;
}

export type CancelOutcome =
  | { kind: 'free'; why: 'in-time' | 'unsigned' | 'unknown-time' }
  | { kind: 'fee'; why: 'late' | 'after-late-move' }
  | { kind: 'no'; why: 'closed' | 'started' };

/** Whether the customer can cancel now, and what it would cost. */
export function cancelOutcome(f: PolicyFacts): CancelOutcome {
  if (!OPEN.includes(f.status)) return { kind: 'no', why: 'closed' };
  if (f.hoursBefore !== null && f.hoursBefore <= 0) return { kind: 'no', why: 'started' };
  if (!f.signed) return { kind: 'free', why: 'unsigned' };
  if (f.lateMoves > 0) return { kind: 'fee', why: 'after-late-move' };
  // A date the code cannot read is a data problem, never a reason to charge.
  if (f.hoursBefore === null) return { kind: 'free', why: 'unknown-time' };
  if (f.hoursBefore >= FREE_CANCEL_HOURS) return { kind: 'free', why: 'in-time' };
  return { kind: 'fee', why: 'late' };
}

export type MoveOutcome =
  | { kind: 'free'; late: boolean }
  | { kind: 'no'; why: 'closed' | 'started' | 'late-move-used' };

/** Whether the date can be changed now, and whether doing so uses the one late change. */
export function moveOutcome(f: PolicyFacts): MoveOutcome {
  if (!OPEN.includes(f.status)) return { kind: 'no', why: 'closed' };
  if (f.hoursBefore === null || f.hoursBefore <= 0) return { kind: 'no', why: 'started' };
  if (f.hoursBefore >= FREE_CANCEL_HOURS || !f.signed) return { kind: 'free', late: false };
  if (f.lateMoves < FREE_LATE_MOVES) return { kind: 'free', late: true };
  return { kind: 'no', why: 'late-move-used' };
}

/** Whether a cleaner who could not get in can be charged for: only a signed, open booking. */
export function noShowChargeable(f: Pick<PolicyFacts, 'status' | 'signed'>): boolean {
  return f.signed && (f.status === 'SCHEDULED' || f.status === 'IN_PROGRESS');
}

/** Hours until this booking starts, in its own city's time. */
export function hoursBeforeBooking(b: { date: string; time: string; city: string }, now = new Date()): number | null {
  return hoursUntil(b.date, b.time, timezoneForCity(b.city), now);
}

/** A date and slot a booking can move to: a real slot, in the future, not years out. */
export function validNewSlot(
  date: unknown,
  time: unknown,
  city: string,
  now = new Date(),
): { date: string; time: string } | null {
  if (typeof date !== 'string' || typeof time !== 'string') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !(BOOKING_TIMES as readonly string[]).includes(time)) return null;
  const [y, m, d] = date.split('-').map(Number);
  const asDate = new Date(Date.UTC(y, m - 1, d));
  if (asDate.getUTCFullYear() !== y || asDate.getUTCMonth() !== m - 1 || asDate.getUTCDate() !== d) return null;
  const hours = hoursUntil(date, time, timezoneForCity(city), now);
  if (hours === null || hours <= 0 || hours > MAX_MOVE_DAYS * 24) return null;
  return { date, time };
}

/**
 * Ends a sentence that may already end in a period: Spanish times do
 * ("10:00 a.m."), and "a.m.." is what the page said before this.
 */
export function endSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** "lunes 28 de diciembre, 10:00 a. m.": the last moment to cancel free, in the booking's city time. */
export function freeUntilLabel(b: { date: string; time: string; city: string }, lang: Lang): string | null {
  const tz = timezoneForCity(b.city);
  const start = zonedToInstant(b.date, b.time, tz);
  if (!start) return null;
  const until = new Date(start.getTime() - FREE_CANCEL_HOURS * 3_600_000);
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'es-US', {
    timeZone: tz,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: 'numeric',
    minute: '2-digit',
  }).format(until);
}
