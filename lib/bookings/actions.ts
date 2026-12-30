import type { Lang } from '../capture/lang';
import { site } from '../config/site';
import {
  createInvoice,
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
  findLateFee,
  invoiceLateFee,
  readInvoice,
  stripeEnabled,
  withdrawInvoice,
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
  type BookingState,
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
  type NewChange,
  type SavedCard,
  type SignatureRecord,
} from './store';

/**
 * What the customer and the owner can do to a booking once it exists: sign
 * the cancellation policy, save the card for the fee, change the date, cancel,
 * and — the owner — close it, or say the cleaner could not get in. Every
 * decision is policy.ts; this file only carries it out and writes down what
 * happened.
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

/**
 * One of the things that follow once a booking is saved with its new status.
 * One that fails is logged and the rest still happen: the booking already says
 * cancelled, so nobody gets to press it again, and a cleaner must not travel
 * because a row could not be written.
 */
async function attempt<T>(ref: string, what: string, step: () => Promise<T>): Promise<T | null> {
  try {
    return await step();
  } catch (err) {
    console.error(`[bookings] ${what}`, ref, err);
    return null;
  }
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
 * is then owed, and the owner settles it) or nothing was signed: the card is
 * for the fee in the signed text, and without one there is no fee. Nothing is
 * charged on that page.
 */
export async function startCardSetup(booking: BookingRecord, lang: Lang, origin: string): Promise<string | null> {
  if (!stripeEnabled()) return null;
  const token = bookingToken(booking.ref);
  if (!token) return null;
  const signature = await latestSignature(booking.ref);
  if (!signature) return null;
  const amount = signature.feeCents !== null ? formatFee(signature.feeCents) : null;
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
 *
 * An invoice follows a refusal, and only a refusal. When nobody knows whether
 * the card was charged, nothing more is asked of the customer: it is written
 * down as unclear, and the owner looks in Stripe.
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
    const charge = (await chargeLateFee({
      ref: booking.ref,
      customerId: card.customerId,
      paymentMethodId: card.paymentMethodId,
      amountCents: cents,
      description,
      refusedBefore: refusedTries(changes),
    })) ?? { status: 'refused' as const, reason: 'Stripe is not configured' };
    if (charge.status === 'charged') {
      await addBookingChange({
        bookingRef: booking.ref,
        kind: 'fee_charged',
        by: 'system',
        feeCents: cents,
        stripeCustomer: card.customerId,
        stripeRef: charge.id,
        detail: card.label,
      });
      return { cents, state: 'charged', cardLabel: card.label };
    }
    await addBookingChange({
      bookingRef: booking.ref,
      kind: charge.status === 'unknown' ? 'fee_unclear' : 'fee_failed',
      by: 'system',
      feeCents: cents,
      stripeCustomer: card.customerId,
      stripeRef: charge.status === 'refused' ? charge.id : undefined,
      detail: `card: ${charge.reason}`,
    });
    if (charge.status === 'unknown') return { cents, state: 'unclear' };
  }

  try {
    const invoice = await invoiceLateFee({
      ref: booking.ref,
      email: booking.customerEmail,
      name: booking.customerName,
      customerId: card?.customerId,
      amountCents: cents,
      description,
      onDraft: async (stripeRef) => {
        await addBookingChange({ bookingRef: booking.ref, kind: 'fee_drafted', by: 'system', feeCents: cents, stripeRef });
      },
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
 * How long collecting a fee can take, with room to spare: the server gives up
 * on a request after a minute. Asked sooner, "Stripe has none" could mean "not
 * yet".
 */
const FEE_SETTLED_MS = 10 * 60_000;

/** What «Mirar en Stripe» found. `unknown`: still nobody can say. `settled`: there was nothing in doubt. */
export type FeeFound = 'charged' | 'invoiced' | 'paid' | 'owed' | 'not-charged' | 'unknown' | 'settled';

export interface FeeCheck {
  fee: FeeFound;
  /** Whether the customer was written to about it. False: the owner has to tell them. */
  told?: boolean;
}

type FeeRow = Pick<NewChange, 'stripeCustomer' | 'stripeRef' | 'detail'> & {
  kind: 'fee_charged' | 'fee_invoiced' | 'fee_paid' | 'fee_owed' | 'fee_failed';
};

const FEE_FOUND: Record<FeeRow['kind'], FeeFound> = {
  fee_charged: 'charged',
  fee_invoiced: 'invoiced',
  fee_paid: 'paid',
  fee_owed: 'owed',
  fee_failed: 'not-charged',
};

/** The tries Stripe refused in earlier cancellations of this booking. They say nothing about a later one. */
function refusedTries(changes: ChangeRecord[]): string[] {
  return changes.flatMap((c) => (c.kind === 'fee_failed' && c.stripeRef ? [c.stripeRef] : []));
}

/** What Stripe has for the fee this row left in doubt, as the row that settles it. Null when it has nothing. */
async function feeInStripe(ref: string, doubt: ChangeRecord, changes: ChangeRecord[]): Promise<FeeRow | null> {
  if (doubt.kind === 'fee_drafted') {
    const invoice = doubt.stripeRef ? await readInvoice(doubt.stripeRef) : null;
    if (invoice?.status === 'paid') return { kind: 'fee_paid', stripeRef: invoice.id };
    if (invoice?.status === 'open') return { kind: 'fee_invoiced', stripeRef: invoice.id, detail: invoice.hostedUrl ?? undefined };
    // Still a draft: Stripe emails those to nobody.
    return null;
  }
  // The card on file when it happened. One saved since can belong to another
  // Stripe customer, who was never charged.
  const card = savedCard(changes.slice(0, changes.indexOf(doubt)));
  const stripeCustomer = doubt.stripeCustomer ?? card?.customerId;
  const charge = stripeCustomer ? await findLateFee(ref, stripeCustomer, refusedTries(changes)) : null;
  if (charge?.status === 'charged') return { kind: 'fee_charged', stripeCustomer, stripeRef: charge.id, detail: card?.label };
  if (charge?.status === 'refused') return { kind: 'fee_failed', stripeCustomer, stripeRef: charge.id, detail: `card: ${charge.reason}` };
  return null;
}

/**
 * What became of a fee in doubt (`unclear`): the owner's «Mirar en Stripe». It
 * asks, writes down the answer and never charges. The customer was told they
 * would hear, so they are written to as well.
 */
export async function checkUnclearFee(ref: string, now = new Date()): Promise<FeeCheck> {
  const view = await bookingView(ref, now);
  if (view?.fee?.state !== 'unclear') return { fee: 'settled' };
  const { booking, changes } = view;
  const doubt = view.fee.change;
  const { feeCents: cents } = doubt;
  if (cents === undefined) return { fee: 'unknown' };

  // Only `fee_unclear` says the cancellation is done with the fee. With any
  // other row it may be collecting it right now, and it writes its own answer.
  const over = now.getTime() - Date.parse(doubt.createdAt) >= FEE_SETTLED_MS;
  if (!over && doubt.kind !== 'fee_unclear') return { fee: 'unknown' };
  let row: FeeRow;
  if (stripeEnabled()) {
    const found = await attempt(ref, 'could not look up the late fee', async () => ({ row: await feeInStripe(ref, doubt, changes) }));
    if (!found || (!found.row && !over)) return { fee: 'unknown' };
    row = found.row ?? { kind: 'fee_failed', detail: 'Stripe has nothing for it' };
  } else {
    // It was there then, and cannot be asked now. If it never was, nobody can
    // have charged anything: it is owed, as collectLateFee would have said.
    if (view.card || doubt.kind === 'fee_unclear' || doubt.kind === 'fee_drafted') return { fee: 'unknown' };
    row = { kind: 'fee_owed', detail: 'Stripe is not configured' };
  }

  // Pressed twice: the first one has answered, and written to the customer.
  if (feeState(await changesFor(ref))?.change.id !== doubt.id) return { fee: 'settled' };
  await addBookingChange({ bookingRef: ref, by: 'owner', feeCents: cents, ...row });

  const fee = FEE_FOUND[row.kind];
  // Who paid it knows.
  if (row.kind === 'fee_paid') return { fee };
  // On again: "your cleaning is cancelled" is not what to write now.
  if (booking.status !== 'CANCELED') return { fee, told: false };
  const noShow = [...changes].reverse().find((c) => c.kind === 'cancel' || c.kind === 'no_show')?.kind === 'no_show';
  const { subject, html } = bookingChangeEmail({
    lang: langOf(view),
    name: booking.customerName,
    ref,
    serviceName: booking.serviceName,
    kind: noShow ? 'no_show' : 'canceled',
    date: booking.date,
    time: booking.time,
    fee:
      row.kind === 'fee_charged'
        ? { cents, state: 'charged', cardLabel: row.detail }
        : row.kind === 'fee_invoiced'
          ? { cents, state: 'invoiced', invoiceUrl: row.detail }
          : { cents, state: row.kind === 'fee_owed' ? 'owed' : 'failed' },
    manageUrl: manageUrl(ref),
  });
  return { fee, told: (await sendEmail({ to: booking.customerEmail, subject, html })) === 'sent' };
}

/**
 * The booking's invoice (invoice.ts), once the booking is cancelled: taken back
 * if nobody paid it, so Stripe stops asking for the money; written down for
 * the owner if it was already paid. Nothing is refunded on its own — the owner
 * decides, knowing whether a late fee is due.
 *
 * False when Stripe could not be asked or said no: the customer can still be
 * asked to pay for a cleaning that will not happen, and the panel offers to
 * try again.
 */
export async function settleBookingInvoice(ref: string): Promise<boolean> {
  try {
    const invoice = await getBookingInvoice(ref);
    if (!invoice || invoice.status === 'VOID') return true;
    // Asked, not assumed. Without the webhook the record still says SENT after
    // the customer paid; and an old invoice that went out empty says PAID,
    // because Stripe closes a $0 invoice as paid.
    let paid = invoice.status === 'PAID';
    if (invoice.stripeId && (stripeEnabled() || !paid)) {
      const left = await withdrawInvoice(invoice.stripeId);
      // One this Stripe account has never heard of was made in another: what
      // is written down is all there is to go by.
      if (left !== 'missing') paid = left === 'paid';
    }
    if (paid) {
      if (invoice.status !== 'PAID') {
        await createInvoice({ ref, amount: invoice.amount, stripeId: invoice.stripeId ?? undefined, status: 'PAID' });
      }
      await addBookingChange({
        bookingRef: ref,
        kind: 'refund_due',
        by: 'system',
        feeCents: invoice.amount,
        stripeRef: invoice.stripeId ?? undefined,
        detail: 'The booking invoice was already paid',
      });
      return true;
    }
    await voidBookingInvoiceRecord(ref);
    await addBookingChange({ bookingRef: ref, kind: 'invoice_voided', by: 'system', stripeRef: invoice.stripeId ?? undefined });
    return true;
  } catch (err) {
    console.error('[bookings] booking invoice not withdrawn', ref, err);
    return false;
  }
}

// ── Changing the date ───────────────────────────────────────────────────────

export type MoveResult =
  | { ok: true; late: boolean; date: string; time: string }
  | { ok: false; error: 'not-found' | 'closed' | 'started' | 'late-move-used' | 'confirm-late' | 'slot' | 'same' };

/**
 * Changes the date. Inside the 24 hours the change is free and takes something
 * away — the booking can no longer be cancelled free — so it only goes
 * through if the page said that (`lateShown`). A page left open since
 * yesterday still says "free until", and nobody gives up a right on a screen
 * that did not mention it.
 */
export async function moveBooking(
  ref: string,
  by: 'customer' | 'owner',
  input: { date: unknown; time: unknown; lateShown?: unknown },
  now = new Date(),
): Promise<MoveResult> {
  const view = await bookingView(ref, now);
  if (!view) return { ok: false, error: 'not-found' };
  const { booking, move, facts } = view;
  if (move.kind === 'no') return { ok: false, error: move.why };
  if (move.late && by === 'customer' && input.lateShown !== true) return { ok: false, error: 'confirm-late' };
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
  await attempt(ref, 'pro notice', () => notifyAssignedPro(booking, { kind: 'moved', ...slot }));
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
  | { ok: false; error: 'not-found' | 'closed' | 'started' | 'confirm-fee'; feeCents?: number | null };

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
  if (cancel.kind === 'no') return { ok: false, error: cancel.why };
  const fee = cancel.kind === 'fee' ? (signature?.feeCents ?? null) : null;
  if (cancel.kind === 'fee' && input.feeShown !== fee) return { ok: false, error: 'confirm-fee', feeCents: fee };

  await updateBookingStatus(ref, 'CANCELED');
  await attempt(ref, 'offers not withdrawn', () => expireOffers(ref));
  // Before anything that waits for somebody else's server: if this one is
  // stopped meanwhile, the row is all that says there was a fee.
  const written = await attempt(ref, 'change not written down', () =>
    addBookingChange({
      bookingRef: ref,
      kind: 'cancel',
      by: 'customer',
      fromDate: booking.date,
      fromTime: booking.time,
      hoursBefore: hoursRounded(facts.hoursBefore),
      late: cancel.kind === 'fee',
      feeCents: fee ?? undefined,
    }),
  );
  const { notifyAssignedPro } = await import('../dispatch');
  await attempt(ref, 'pro notice', () => notifyAssignedPro(booking, { kind: 'canceled', by: 'customer' }));

  const lang = langOf(view);
  // Without the row, no charge: nothing would say what it was for.
  const notice = fee !== null && written ? await collectLateFee(booking, fee, view.changes, lang) : null;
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

/** How long after its start a job can still have somebody late for it, or inside. */
const PRO_MAY_BE_THERE_HOURS = 4;

/** Whether whoever had the job knows, and who that is. */
export interface ProNotice {
  name: string | null;
  told: boolean;
}

/**
 * The owner sets a booking's status from the panel. Two of them are more than
 * a word in a column:
 *
 *   - CANCELED does what any cancellation does: nobody can still claim the
 *     job, whoever had it is told, and an invoice nobody paid is taken back.
 *     It never costs a fee. That is for a customer who cancels late
 *     (cancelBooking) or leaves the cleaner outside (markNoShow), and this
 *     says neither.
 *   - Back from CANCELED, whoever was told not to go is told it is on again.
 *
 * Answers whether they really were told, for the panel to say who has to be
 * called. Null when there is nobody to tell.
 */
export async function setStatusByOwner(booking: BookingRecord, status: BookingState, now = new Date()): Promise<ProNotice | null> {
  const { ref } = booking;
  if (booking.status === status) return null;
  await updateBookingStatus(ref, status);
  const reopened = booking.status === 'CANCELED' && (status === 'PENDING' || status === 'SCHEDULED');
  if (status !== 'CANCELED' && !reopened) return null;

  const hours = hoursBeforeBooking(booking, now);
  if (!reopened) await attempt(ref, 'offers not withdrawn', () => expireOffers(ref));
  await attempt(ref, 'change not written down', () =>
    addBookingChange({
      bookingRef: ref,
      kind: reopened ? 'reopen' : 'cancel',
      by: 'owner',
      fromDate: booking.date,
      fromTime: booking.time,
      hoursBefore: hoursRounded(hours),
    }),
  );

  let pro: ProNotice | null = null;
  const over = booking.status === 'COMPLETED' || (hours !== null && hours <= -PRO_MAY_BE_THERE_HOURS);
  if (booking.proId && !over) {
    const { notifyAssignedPro } = await import('../dispatch');
    const told = await attempt(ref, 'pro notice', () =>
      notifyAssignedPro(booking, reopened ? { kind: 'reopened' } : { kind: 'canceled', by: 'owner' }),
    );
    pro = { name: booking.proName, told: Boolean(told) };
  }
  if (!reopened) await settleBookingInvoice(ref);
  return pro;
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
  await attempt(ref, 'offers not withdrawn', () => expireOffers(ref));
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
  // Drafted is enough: the server may have stopped after the invoice went out.
  const invoiced = changes.find((c) => (c.kind === 'fee_drafted' || c.kind === 'fee_invoiced') && c.stripeRef === invoiceId);
  if (!invoiced) return;
  await addBookingChange({ bookingRef: ref, kind: 'fee_paid', by: 'system', feeCents: invoiced.feeCents, stripeRef: invoiceId });
}
