import { getService } from '../config/services';
import { createInvoice, getBookingInvoice, voidBookingInvoiceRecord, type BookingRecord } from '../data';
import { completeInvoice, issueInvoice, readInvoice, stripeEnabled, type IssuedInvoice } from '../stripe';

/**
 * The invoice for a booking, sent once the job is done (owner's decision,
 * 23 dec 2026). Every page tells the customer "You're only charged after the
 * service"; the invoice used to go out the minute they booked, due the next
 * day — and, on a Stripe account created recently, empty, because its line was
 * made before the invoice (lib/stripe.ts says why).
 *
 * The card saved at booking is not used for this: the customer authorized it
 * for the late-cancellation fee only (lib/bookings/policy.ts).
 */

/** Days the customer has to pay it. */
const DUE_DAYS = 1;

/**
 * What the job is invoiced for, in dollars: the middle of the quoted range,
 * as before, less the promo the customer was shown. Without a quote, the
 * service's base price.
 */
export function bookingInvoiceAmount(b: Pick<BookingRecord, 'quoteLow' | 'quoteHigh' | 'discount' | 'serviceSlug'>): number {
  const base =
    b.quoteLow !== null && b.quoteHigh !== null
      ? Math.round((b.quoteLow + b.quoteHigh) / 2)
      : (getService(b.serviceSlug)?.pricing.base ?? 0);
  return Math.max(0, base - Math.max(0, b.discount ?? 0));
}

export type AfterServiceInvoice =
  /** Made. When Stripe could not email it (`email`), the owner has the link to send. */
  | { status: 'sent'; amount: number; hostedUrl: string | null; email: IssuedInvoice['email'] }
  /** No Stripe: written down, to be settled by hand. */
  | { status: 'draft'; amount: number }
  /** Already with the customer, already paid, nothing to charge, or it did not work and can be tried again. */
  | { status: 'exists' | 'paid' | 'nothing' | 'failed' };

/**
 * Invoices a finished job, once. Marking it done twice, a double click or the
 * owner's "try again" all end in one invoice in the customer's inbox.
 *
 * It asks Stripe what the invoice really is instead of trusting the record,
 * because the record alone was wrong in both directions: a booking made before
 * 23 dec has one that went out empty, at $0, and one made while Stripe was not
 * set up has a draft nobody ever received. Both used to count as "already
 * invoiced", and the customer was never asked to pay.
 *
 * In the record, DRAFT is "the customer does not have it yet": without Stripe,
 * stopped halfway, or made and not emailed. SENT is only written once Stripe
 * took the email.
 */
export async function invoiceAfterService(b: BookingRecord): Promise<AfterServiceInvoice> {
  const cents = Math.round(bookingInvoiceAmount(b) * 100);
  const line = `${b.serviceName} — Klaudy booking ${b.ref}`;
  try {
    const record = await getBookingInvoice(b.ref);

    if (!stripeEnabled()) {
      if (record?.status === 'PAID') return { status: 'paid' };
      if (record?.status === 'SENT') return { status: 'exists' };
      if (cents <= 0) return { status: 'nothing' };
      if (process.env.NODE_ENV !== 'production') console.log(`[stripe] (dry-run) invoice for ${b.ref}: $${cents / 100}`);
      await createInvoice({ ref: b.ref, amount: cents, status: 'DRAFT' });
      return { status: 'draft', amount: cents / 100 };
    }

    if (record?.status === 'PAID' && !record.stripeId) return { status: 'paid' };
    if (record?.stripeId && record.status !== 'VOID') {
      const made = await readInvoice(record.stripeId);
      // Paid, and this Stripe account has never heard of it: it was paid in
      // another one. Nobody is asked to pay twice on a guess.
      if (!made && record.status === 'PAID') return { status: 'paid' };
      if (made && made.status !== 'void' && (made.totalCents > 0 || made.status === 'draft')) {
        const total = made.totalCents || cents;
        if (made.status === 'paid') {
          await createInvoice({ ref: b.ref, amount: total, stripeId: made.id, status: 'PAID' });
          return { status: 'paid' };
        }
        // The customer has it. Not emailed again: a reminder is the owner's to
        // send, not something a second click does. One without a `kind` is from
        // before 23 dec, and it says SENT, but nothing ever emailed it.
        if (record.status !== 'DRAFT' && made.status !== 'draft' && made.kind) return { status: 'exists' };
        return finish(b.ref, total, await completeInvoice({ cents: total, line }, made));
      }
    }

    if (cents <= 0) return { status: 'nothing' };
    // The old one is no good. Written down before the new one is made: if that
    // fails, the panel says there is no invoice, and offers to try again.
    if (record?.stripeId && record.status !== 'VOID') await voidBookingInvoiceRecord(b.ref);
    const issued = await issueInvoice({
      // One that was voided, or went out empty, is replaced by a new one: with
      // the old key Stripe would answer with the old invoice.
      key: record?.stripeId ? `${b.ref}_after_${record.stripeId}` : b.ref,
      kind: 'booking',
      ref: b.ref,
      email: b.customerEmail,
      name: b.customerName,
      cents,
      dueDays: DUE_DAYS,
      line,
      onDraft: (id) => createInvoice({ ref: b.ref, amount: cents, stripeId: id, status: 'DRAFT' }),
    });
    return issued ? finish(b.ref, cents, issued) : { status: 'failed' };
  } catch (err) {
    console.error('[bookings] invoice after service failed', b.ref, err);
    return { status: 'failed' };
  }
}

async function finish(ref: string, cents: number, invoice: IssuedInvoice): Promise<AfterServiceInvoice> {
  await createInvoice({ ref, amount: cents, stripeId: invoice.id, status: invoice.email === 'failed' ? 'DRAFT' : 'SENT' });
  return { status: 'sent', amount: cents / 100, hostedUrl: invoice.hostedUrl, email: invoice.email };
}
