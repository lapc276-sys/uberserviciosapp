import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { SESSION_COOKIE, verifySessionToken, can } from '@/lib/auth';
import { getBookingByRef, needsPro } from '@/lib/data';
import { forceAssign, offerJob } from '@/lib/dispatch';
import type { ProNotice } from '@/lib/bookings/actions';
import type { AfterServiceInvoice } from '@/lib/bookings/invoice';

export const runtime = 'nodejs';
// Finishing a job pays the pro and makes the invoice: several calls to Stripe.
export const maxDuration = 60;

const schema = z.object({
  status: z.enum(['PENDING', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELED']).optional(),
  /**
   * `re-offer` sends a fresh offer round to available pros.
   * `force-assign` overrides the marketplace and hard-assigns the best pro —
   * for when an offer round goes unclaimed and the customer needs coverage.
   * `send-invoice` tries again the invoice of a finished job that has none,
   * and `void-invoice` that of a cancelled one that Stripe still has open.
   * `check-fee` asks Stripe what became of a late fee in doubt.
   */
  action: z.enum(['re-offer', 'force-assign', 'send-invoice', 'void-invoice', 'check-fee']).optional(),
});

export async function PATCH(req: Request, { params }: { params: Promise<{ ref: string }> }) {
  const jar = await cookies();
  const session = await verifySessionToken(jar.get(SESSION_COOKIE)?.value);
  if (!session || !can(session.role, 'bookings:manage')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { ref } = await params;
  const parsed = schema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid input' }, { status: 422 });

  const booking = await getBookingByRef(ref);
  if (!booking) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  let payout: { paid: boolean; amount: number; reason?: string } | undefined;
  let invoice: AfterServiceInvoice | undefined;
  let pro: ProNotice | null = null;

  if (parsed.data.status) {
    const { setStatusByOwner } = await import('@/lib/bookings/actions');
    pro = await setStatusByOwner(booking, parsed.data.status);

    // Completing a job is what triggers the pro's earnings, and the
    // customer's invoice: they pay after the service. Both are idempotent, so
    // re-marking a job complete never pays or invoices twice. And separate: a
    // transfer that fails is no reason not to invoice the customer.
    if (parsed.data.status === 'COMPLETED') {
      const { issuePayout } = await import('@/lib/payouts');
      payout = await issuePayout(booking)
        .then((r) => ({ paid: r.paid, amount: r.amount, reason: r.reason }))
        .catch((err) => {
          console.error('[admin] payout failed', ref, err);
          return { paid: false, amount: 0, reason: 'error' };
        });
      const { invoiceAfterService } = await import('@/lib/bookings/invoice');
      invoice = await invoiceAfterService(booking);
    }
  }

  if (parsed.data.action === 'send-invoice') {
    if (booking.status !== 'COMPLETED') return NextResponse.json({ error: 'not-completed' }, { status: 409 });
    const { invoiceAfterService } = await import('@/lib/bookings/invoice');
    invoice = await invoiceAfterService(booking);
  } else if (parsed.data.action === 'void-invoice') {
    if (booking.status !== 'CANCELED') return NextResponse.json({ error: 'not-cancelled' }, { status: 409 });
    const { settleBookingInvoice } = await import('@/lib/bookings/actions');
    if (!(await settleBookingInvoice(ref))) return NextResponse.json({ error: 'stripe' }, { status: 502 });
  } else if (parsed.data.action === 'check-fee') {
    const { checkUnclearFee } = await import('@/lib/bookings/actions');
    return NextResponse.json({ ok: true, ...(await checkUnclearFee(ref)) });
  } else if (parsed.data.action) {
    // By what the booking is now, and not by the page the owner has open.
    // Cancelled since, its withdrawn offers would open again; claimed since,
    // two people would turn up at the door.
    if (!needsPro(booking)) return NextResponse.json({ error: 'not-open' }, { status: 409 });
    const dispatchInput = {
      ref,
      serviceSlug: booking.serviceSlug,
      date: booking.date,
      time: booking.time,
      city: booking.city,
      address: booking.address,
      estimatedMinutes: booking.estimatedMinutes,
      quoteLow: booking.quoteLow,
    };

    if (parsed.data.action === 'force-assign') {
      const assigned = await forceAssign(dispatchInput);
      return NextResponse.json({ ok: true, assignedTo: assigned?.name ?? null });
    }

    const result = await offerJob(dispatchInput);
    return NextResponse.json({ ok: true, offeredTo: result.offered.map((p) => p.name) });
  }

  return NextResponse.json({ ok: true, payout, invoice, pro });
}
