import type { Lang } from '../capture/lang';
import { site } from '../config/site';
import {
  expireOffers,
  getBookingByRef,
  getBookingInvoice,
  rescheduleBooking,
  updateBookingStatus,
  voidBookingInvoiceRecord,
  type BookingRecord,
} from '../data';
import { bookingChangeEmail, sendEmail, signedPolicyEmail, type FeeNotice } from '../email';
import { bookingPath, bookingToken } from '../reports/link';
import {
  cardFromSetupSession,
  chargeLateFee,
  createCardSetupSession,
  invoiceLateFee,
  stripeEnabled,
  voidInvoice,
  type SavedCardInfo,
} from '../stripe';
import {
  POLICY_VERSION,
  cancelOutcome,
  cleanSignedName,
  formatFee,
  hoursBeforeBooking,
  lateFeeCents,
  moveOutcome,
  noShowChargeable,
  policyText,
  validNewSlot,
  type CancelOutcome,
  type MoveOutcome,
  type PolicyFacts,
} from './policy';
import {
  addBookingChange,
  changesFor,
  feeAlreadyTaken,
  feeState,
  lateMovesUsed,
  latestSignature,
  recordSignature,
  savedCard,
  type ChangeRecord,
  type FeeState,
  type SavedCard,
  type SignatureRecord,
} from './store';

/**
 * What the customer and the owner can do to a booking once it exists: sign
 * the cancellation policy, save the card for the fee, change the date, cancel,
 * and — the owner — say the cleaner could not get in. Every decision is
 * policy.ts; this file only carries it out and writes down what happened.
 *
 * The fee charged is always the one in the signed text. Nothing here
 * recomputes it from the booking later: the customer agreed to that amount.
 */

/**
 * A cleaner can only be "not let in" from shortly before the start: pressed
 * days early by mistake, it would charge a customer who did nothing wrong.
 */
export const NO_SHOW_FROM_HOURS = 1;

/** The fee the policy would state for this booking today. */
export function feeForBooking(b: Pick<BookingRecord, 'quoteLow' | 'discount'>): number | null {
  return lateFeeCents(b.quoteLow, b.discount);
}

/** The exact text the customer signs for this booking, in their language. */
export function textForBooking(
  b: Pick<BookingRecord, 'serviceName' | 'date' | 'time' | 'city'>,
  lang: Lang,
  feeCents: number | null,
): string {
  return policyText({
    lang,
    company: site.name,
    serviceName: b.serviceName,
    date: b.date,
    time: b.time,
    city: b.city,
    feeCents,
  });
}

/** The customer's link to their booking, absolute, or null when links cannot be signed here. */
export function manageUrl(ref: string, origin = site.url): string | null {
  const token = bookingToken(ref);
  return token ? `${origin}${bookingPath(ref, token)}` : null;
}

export interface BookingView {
  booking: BookingRecord;
  signature: SignatureRecord | null;
  changes: ChangeRecord[];
  facts: PolicyFacts;
  cancel: CancelOutcome;
  move: MoveOutcome;
  card: SavedCard | null;
  fee: { state: FeeState; change: ChangeRecord } | null;
}

export async function bookingView(ref: string, now = new Date()): Promise<BookingView | null> {
  const booking = await getBookingByRef(ref);
  if (!booking) return null;
  const [signature, changes] = await Promise.all([latestSignature(ref), changesFor(ref)]);
  const facts: PolicyFacts = {
    status: booking.status,
    hoursBefore: hoursBeforeBooking(booking, now),
    lateMoves: lateMovesUsed(changes),
    signed: signature !== null,
  };
  return {
    booking,
    signature,
    changes,
    facts,
    cancel: cancelOutcome(facts),
    move: moveOutcome(facts),
    card: savedCard(changes),
    fee: feeState(changes),
  };
}

function langOf(view: Pick<BookingView, 'signature'>, fallback: Lang = 'en'): Lang {
  return view.signature?.lang ?? fallback;
}

function hoursRounded(hours: number | null): number | undefined {
  return hours === null ? undefined : Math.round(hours * 100) / 100;
}

// ── Signing ─────────────────────────────────────────────────────────────────

export type SignResult =
  | { ok: true; signature: SignatureRecord; already: boolean }
  | { ok: false; error: 'name' | 'not-accepted' | 'fee-changed' | 'closed'; feeCents?: number | null };

/**
 * Records the signature, if what the customer was shown is what the booking
 * says now. `feeShown` is the amount the form displayed: when it differs
 * (a promo code that applied on the server and not on the screen), nothing is
 * signed and the form shows the new amount to sign again.
 */
export async function signPolicy(
  booking: BookingRecord,
  input: { name: unknown; accepted: unknown; lang: Lang; feeShown: unknown; ip?: string | null; userAgent?: string | null },
): Promise<SignResult> {
  if (input.accepted !== true) return { ok: false, error: 'not-accepted' };
  const name = cleanSignedName(input.name);
  if (!name) return { ok: false, error: 'name' };
  if (booking.status !== 'PENDING' && booking.status !== 'SCHEDULED') return { ok: false, error: 'closed' };

  const fee = feeForBooking(booking);
  const shown = input.feeShown === null ? null : typeof input.feeShown === 'number' ? input.feeShown : Number.NaN;
  if (shown !== fee) return { ok: false, error: 'fee-changed', feeCents: fee };

  // Signing twice is signing once: the first record stands.
  const existing = await latestSignature(booking.ref);
  if (existing && existing.policyVersion === POLICY_VERSION) return { ok: true, signature: existing, already: true };

  const signature = await recordSignature({
    bookingRef: booking.ref,
    policyVersion: POLICY_VERSION,
    lang: input.lang,
    text: textForBooking(booking, input.lang, fee),
    feeCents: fee,
    signedName: name,
    ip: input.ip,
    userAgent: input.userAgent,
  });

  const { subject, html } = signedPolicyEmail({
    lang: signature.lang,
    name: signature.signedName,
    text: signature.text,
    signedAt: signature.createdAt,
    manageUrl: manageUrl(booking.ref),
  });
  await sendEmail({ to: booking.customerEmail, subject, html });
  return { ok: true, signature, already: false };
}

// ── The card ────────────────────────────────────────────────────────────────

/**
 * Stripe's page to save the card, or null when Stripe is not set up (the fee
 * is then owed, and the owner settles it). Nothing is charged on that page.
 */
export async function startCardSetup(booking: BookingRecord, lang: Lang, origin: string): Promise<string | null> {
  if (!stripeEnabled()) return null;
  const token = bookingToken(booking.ref);
  if (!token) return null;
  const signature = await latestSignature(booking.ref);
  const fee = signature?.feeCents ?? feeForBooking(booking);
  const amount = fee !== null ? formatFee(fee) : null;
  const note =
    lang === 'en'
      ? `Nothing is charged now. ${amount ?? 'The late fee'} is charged only if you cancel with less than 24 hours to go, or the cleaner cannot get in.`
      : `No se cobra nada ahora. Solo se cobra ${amount ?? 'el cargo'} si cancelas con menos de 24 horas o si quien va a limpiar no puede entrar.`;
  const session = await createCardSetupSession({
    ref: booking.ref,
    email: booking.customerEmail,
    name: booking.customerName,
    successUrl: `${origin}/api/reserva/${encodeURIComponent(booking.ref)}/card?t=${encodeURIComponent(token)}&session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${origin}${bookingPath(booking.ref, token)}`,
    lang,
    note,
  });
  return session?.url ?? null;
}

/** Records a card Stripe saved for a booking. The same card twice is one record. */
export async function saveCard(ref: string, card: SavedCardInfo, by: 'customer' | 'system'): Promise<boolean> {
  const current = savedCard(await changesFor(ref));
  if (current?.paymentMethodId === card.paymentMethodId) return false;
  await addBookingChange({
    bookingRef: ref,
    kind: 'card_saved',
    by,
    stripeCustomer: card.customerId,
    stripeRef: card.paymentMethodId,
    detail: card.label,
  });
  return true;
}

/** Back from Stripe's page: reads what it saved and keeps it, if it is this booking's. */
export async function finishCardSetup(ref: string, sessionId: string): Promise<boolean> {
  const card = await cardFromSetupSession(sessionId);
  if (!card || card.ref !== ref) return false;
  await saveCard(ref, card, 'customer');
  return true;
}

// ── The fee ─────────────────────────────────────────────────────────────────

/**
 * Takes the late fee once: from the saved card, else (or when the card is
 * declined) by invoice. Without Stripe it is written down as owed.
 */
async function collectLateFee(
  booking: BookingRecord,
  cents: number,
  changes: ChangeRecord[],
  lang: Lang,
): Promise<FeeNotice | null> {
  if (feeAlreadyTaken(changes)) return null;
  const description =
    lang === 'en'
      ? `Late cancellation fee, ${site.name} booking ${booking.ref}`
      : `Cargo por cancelación tardía, reserva ${booking.ref} de ${site.name}`;

  if (!stripeEnabled()) {
    await addBookingChange({
      bookingRef: booking.ref,
      kind: 'fee_owed',
      by: 'system',
      feeCents: cents,
      detail: 'Stripe is not configured',
    });
    return { cents, state: 'owed' };
  }

  const card = savedCard(changes);
  if (card) {
    try {
      const charged = await chargeLateFee({
        ref: booking.ref,
        customerId: card.customerId,
        paymentMethodId: card.paymentMethodId,
        amountCents: cents,
        description,
      });
      if (charged?.ok) {
        await addBookingChange({
          bookingRef: booking.ref,
          kind: 'fee_charged',
          by: 'system',
          feeCents: cents,
          stripeCustomer: card.customerId,
          stripeRef: charged.id,
          detail: card.label,
        });
        return { cents, state: 'charged', cardLabel: card.label };
      }
      await addBookingChange({
        bookingRef: booking.ref,
        kind: 'fee_failed',
        by: 'system',
        feeCents: cents,
        detail: `card: ${charged?.reason ?? 'no answer'}`,
      });
    } catch (err) {
      console.error('[bookings] late fee charge failed', booking.ref, err);
      await addBookingChange({ bookingRef: booking.ref, kind: 'fee_failed', by: 'system', feeCents: cents, detail: 'card: error' });
    }
  }

  try {
    const invoice = await invoiceLateFee({
      ref: booking.ref,
      email: booking.customerEmail,
      name: booking.customerName,
      customerId: card?.customerId,
      amountCents: cents,
      description,
    });
    if (invoice) {
      await addBookingChange({
        bookingRef: booking.ref,
        kind: 'fee_invoiced',
        by: 'system',
        feeCents: cents,
        stripeRef: invoice.id,
        detail: invoice.hostedUrl ?? undefined,
      });
      return { cents, state: 'invoiced', invoiceUrl: invoice.hostedUrl ?? undefined };
    }
  } catch (err) {
    console.error('[bookings] late fee invoice failed', booking.ref, err);
  }
  await addBookingChange({ bookingRef: booking.ref, kind: 'fee_failed', by: 'system', feeCents: cents, detail: 'invoice: error' });
  return { cents, state: 'failed' };
}

/**
 * The invoice sent when the booking was made (lib/automations.ts), once the
 * booking is cancelled: voided if nobody paid it, so Stripe stops asking for
 * the money; written down for the owner if it was already paid. Nothing is
 * refunded on its own — the owner decides, knowing whether a late fee is due.
 */
async function settleBookingInvoice(ref: string): Promise<void> {
  const invoice = await getBookingInvoice(ref).catch(() => null);
  if (!invoice || invoice.status === 'VOID') return;
  if (invoice.status === 'PAID') {
    await addBookingChange({
      bookingRef: ref,
      kind: 'refund_due',
      by: 'system',
      feeCents: invoice.amount,
      stripeRef: invoice.stripeId ?? undefined,
      detail: 'The booking invoice was already paid',
    });
    return;
  }
  try {
    if (invoice.stripeId && invoice.status === 'SENT') {
      if (!(await voidInvoice(invoice.stripeId))) return;
    }
    await voidBookingInvoiceRecord(ref);
    await addBookingChange({ bookingRef: ref, kind: 'invoice_voided', by: 'system', stripeRef: invoice.stripeId ?? undefined });
  } catch (err) {
    console.error('[bookings] booking invoice not voided', ref, err);
  }
}

// ── Changing the date ───────────────────────────────────────────────────────

export type MoveResult =
  | { ok: true; late: boolean; date: string; time: string }
  | { ok: false; error: 'not-found' | 'closed' | 'started' | 'late-move-used' | 'slot' | 'same' };

export async function moveBooking(
  ref: string,
  by: 'customer' | 'owner',
  input: { date: unknown; time: unknown },
  now = new Date(),
): Promise<MoveResult> {
  const view = await bookingView(ref, now);
  if (!view) return { ok: false, error: 'not-found' };
  const { booking, move, facts } = view;
  if (move.kind === 'no') return { ok: false, error: move.why };
  const slot = validNewSlot(input.date, input.time, booking.city, now);
  if (!slot) return { ok: false, error: 'slot' };
  if (slot.date === booking.date && slot.time === booking.time) return { ok: false, error: 'same' };

  await rescheduleBooking(ref, slot.date, slot.time);
  await addBookingChange({
    bookingRef: ref,
    kind: 'move',
    by,
    fromDate: booking.date,
    fromTime: booking.time,
    toDate: slot.date,
    toTime: slot.time,
    hoursBefore: hoursRounded(facts.hoursBefore),
    late: move.late,
  });

  const { notifyAssignedPro } = await import('../dispatch');
  await notifyAssignedPro(booking, { kind: 'moved', ...slot }).catch((err) => console.error('[bookings] pro notice', err));
  const { subject, html } = bookingChangeEmail({
    lang: langOf(view),
    name: booking.customerName,
    ref,
    serviceName: booking.serviceName,
    kind: 'moved',
    date: booking.date,
    time: booking.time,
    newDate: slot.date,
    newTime: slot.time,
    manageUrl: manageUrl(ref),
  });
  await sendEmail({ to: booking.customerEmail, subject, html });
  return { ok: true, late: move.late, ...slot };
}

// ── Cancelling ──────────────────────────────────────────────────────────────

export type CancelResult =
  | { ok: true; late: boolean; fee: FeeNotice | null }
  | { ok: false; error: 'not-found' | 'closed' | 'confirm-fee'; feeCents?: number | null };

/**
 * Cancels the booking. When it costs the fee, the customer must have seen
 * the amount: `feeShown` has to be the signed amount, or nothing happens and
 * the page asks again. A cancellation is never charged on a screen that said
 * something else.
 */
export async function cancelBooking(
  ref: string,
  input: { feeShown?: unknown },
  now = new Date(),
): Promise<CancelResult> {
  const view = await bookingView(ref, now);
  if (!view) return { ok: false, error: 'not-found' };
  const { booking, cancel, facts, signature } = view;
  if (cancel.kind === 'closed') return { ok: false, error: 'closed' };
  const fee = cancel.kind === 'fee' ? (signature?.feeCents ?? null) : null;
  if (cancel.kind === 'fee' && input.feeShown !== fee) return { ok: false, error: 'confirm-fee', feeCents: fee };

  await updateBookingStatus(ref, 'CANCELED');
  await expireOffers(ref);
  await addBookingChange({
    bookingRef: ref,
    kind: 'cancel',
    by: 'customer',
    fromDate: booking.date,
    fromTime: booking.time,
    hoursBefore: hoursRounded(facts.hoursBefore),
    late: cancel.kind === 'fee',
    feeCents: fee ?? undefined,
  });

  const { notifyAssignedPro } = await import('../dispatch');
  await notifyAssignedPro(booking, { kind: 'canceled' }).catch((err) => console.error('[bookings] pro notice', err));

  const lang = langOf(view);
  const notice = fee !== null ? await collectLateFee(booking, fee, view.changes, lang) : null;
  await settleBookingInvoice(ref);
  const { subject, html } = bookingChangeEmail({
    lang,
    name: booking.customerName,
    ref,
    serviceName: booking.serviceName,
    kind: 'canceled',
    date: booking.date,
    time: booking.time,
    fee: notice,
    manageUrl: manageUrl(ref),
  });
  await sendEmail({ to: booking.customerEmail, subject, html });
  return { ok: true, late: cancel.kind === 'fee', fee: notice };
}

// ── The cleaner could not get in ────────────────────────────────────────────

export type NoShowResult =
  | { ok: true; fee: FeeNotice | null }
  | { ok: false; error: 'not-found' | 'unsigned' | 'closed' | 'too-early' | 'no-fee' };

/** The owner's "No pudimos entrar": closes the booking and takes the signed fee. */
export async function markNoShow(ref: string, now = new Date()): Promise<NoShowResult> {
  const view = await bookingView(ref, now);
  if (!view) return { ok: false, error: 'not-found' };
  const { booking, facts, signature } = view;
  if (!signature) return { ok: false, error: 'unsigned' };
  if (!noShowChargeable(facts)) return { ok: false, error: 'closed' };
  if (facts.hoursBefore === null || facts.hoursBefore > NO_SHOW_FROM_HOURS) return { ok: false, error: 'too-early' };
  if (signature.feeCents === null) return { ok: false, error: 'no-fee' };

  await updateBookingStatus(ref, 'CANCELED');
  await expireOffers(ref);
  await addBookingChange({
    bookingRef: ref,
    kind: 'no_show',
    by: 'owner',
    fromDate: booking.date,
    fromTime: booking.time,
    hoursBefore: hoursRounded(facts.hoursBefore),
    late: true,
    feeCents: signature.feeCents,
  });

  const lang = langOf(view);
  const notice = await collectLateFee(booking, signature.feeCents, view.changes, lang);
  await settleBookingInvoice(ref);
  const { subject, html } = bookingChangeEmail({
    lang,
    name: booking.customerName,
    ref,
    serviceName: booking.serviceName,
    kind: 'no_show',
    date: booking.date,
    time: booking.time,
    fee: notice,
    manageUrl: manageUrl(ref),
  });
  await sendEmail({ to: booking.customerEmail, subject, html });
  return { ok: true, fee: notice };
}

/** A late fee invoice was paid (Stripe webhook). */
export async function markFeePaid(ref: string, invoiceId: string): Promise<void> {
  const changes = await changesFor(ref);
  if (changes.some((c) => c.kind === 'fee_paid' && c.stripeRef === invoiceId)) return;
  if (!changes.some((c) => c.kind === 'fee_invoiced' && c.stripeRef === invoiceId)) return;
  const invoiced = changes.find((c) => c.kind === 'fee_invoiced' && c.stripeRef === invoiceId);
  await addBookingChange({ bookingRef: ref, kind: 'fee_paid', by: 'system', feeCents: invoiced?.feeCents, stripeRef: invoiceId });
}
