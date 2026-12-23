import { getService } from '../config/services';
import { createInvoice, getBookingInvoice, type BookingRecord } from '../data';
import { createInvoiceForBooking } from '../stripe';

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
  | { status: 'sent' | 'draft'; amount: number; hostedUrl: string | null }
  | { status: 'exists' | 'failed' | 'nothing' };

/**
 * Invoices a finished job, once. A second "Completed" (re-marked, a double
 * click) finds the invoice already there; Stripe's idempotency keys cover the
 * race between the two.
 */
export async function invoiceAfterService(b: BookingRecord): Promise<AfterServiceInvoice> {
  if (await getBookingInvoice(b.ref)) return { status: 'exists' };
  const amount = bookingInvoiceAmount(b);
  if (amount <= 0) return { status: 'nothing' };
  try {
    const stripeInvoice = await createInvoiceForBooking({
      ref: b.ref,
      email: b.customerEmail,
      name: b.customerName,
      serviceName: b.serviceName,
      amount,
    });
    await createInvoice({
      ref: b.ref,
      amount: stripeInvoice?.amount ?? amount * 100,
      stripeId: stripeInvoice?.invoiceId,
      status: stripeInvoice ? 'SENT' : 'DRAFT',
    });
    return { status: stripeInvoice ? 'sent' : 'draft', amount, hostedUrl: stripeInvoice?.hostedUrl ?? null };
  } catch (err) {
    console.error('[bookings] invoice after service failed', b.ref, err);
    return { status: 'failed' };
  }
}
