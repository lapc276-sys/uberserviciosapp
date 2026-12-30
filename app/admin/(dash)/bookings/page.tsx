import type { Metadata } from 'next';
import { buildMetadata } from '@/lib/seo';
import { invoicesForRefs, listBookings } from '@/lib/data';
import { changesForRefs, feeState, latestSignatures, savedCard } from '@/lib/bookings/store';
import { hoursBeforeBooking } from '@/lib/bookings/policy';
import { signingEnabled } from '@/lib/bookings/signing';
import { NO_SHOW_FROM_HOURS } from '@/lib/bookings/actions';
import { bookingPath, bookingToken } from '@/lib/reports/link';
import { isSmsConfigured } from '@/lib/sms';
import { BookingsManager } from '@/components/admin/BookingsManager';

export const metadata: Metadata = buildMetadata({ title: 'Bookings | Klaudy Admin', path: '/admin/bookings', noindex: true });
export const dynamic = 'force-dynamic';

export default async function BookingsPage() {
  const bookings = await listBookings(200);
  // The cancellation policy beside each booking: signed or not, the card for
  // the fee, and where the fee stands (lib/bookings).
  const refs = bookings.map((b) => b.ref);
  const [signatures, changes, invoices] = await Promise.all([latestSignatures(refs), changesForRefs(refs), invoicesForRefs(refs)]);
  const now = new Date();
  return (
    <section className="p-6">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight">Bookings</h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">Assign pros and manage status. {bookings.length} total.</p>
        {!signingEnabled() && (
          <p className="mt-2 max-w-2xl text-sm text-slate-500 dark:text-slate-400" data-testid="signing-off">
            La firma de la política de cancelación está apagada: las reservas nuevas se cancelan sin cargo. Se enciende con{' '}
            <code>CANCELLATION_SIGNATURE=on</code> cuando un abogado haya leído el texto (SETUP.md, Paso 4).
          </p>
        )}
      </div>
      <BookingsManager
        smsOn={isSmsConfigured}
        bookings={bookings.map((b) => {
          const signature = signatures.get(b.ref) ?? null;
          const history = changes.get(b.ref) ?? [];
          const card = savedCard(history);
          const fee = feeState(history);
          const token = bookingToken(b.ref);
          const hours = hoursBeforeBooking(b, now);
          const last = [...history].reverse().find((c) => ['move', 'cancel', 'no_show'].includes(c.kind));
          const invoice = invoices.get(b.ref);
          return {
            ref: b.ref,
            serviceName: b.serviceName,
            customerName: b.customerName,
            city: b.city,
            date: b.date,
            time: b.time,
            quoteLow: b.quoteLow,
            status: b.status,
            proName: b.proName,
            invoice: invoice ? { status: invoice.status, cents: invoice.amount } : null,
            policy: {
              signedAt: signature?.createdAt ?? null,
              feeCents: signature?.feeCents ?? null,
              card: card ? (card.label ?? 'card') : null,
              fee: fee ? { state: fee.state, cents: fee.change.feeCents ?? null } : null,
              lastChange: last ? { kind: last.kind, by: last.by } : null,
              // Cancelled after the booking invoice was paid: the owner refunds it, or not.
              refundDue: b.status === 'CANCELED' && history.some((c) => c.kind === 'refund_due'),
              customerLink: token ? bookingPath(b.ref, token) : null,
              // The button shows from an hour before the start, as the server allows.
              noShowOpen:
                signature !== null &&
                (b.status === 'SCHEDULED' || b.status === 'IN_PROGRESS') &&
                hours !== null &&
                hours <= NO_SHOW_FROM_HOURS,
            },
          };
        })}
      />
    </section>
  );
}
