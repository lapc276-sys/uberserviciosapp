import { NextResponse } from 'next/server';
import { verifyStripeSignature } from '@/lib/stripe';
import { markInvoicePaid } from '@/lib/data';

export const runtime = 'nodejs';

/**
 * Stripe webhook. Verifies the signature, then reconciles paid invoices.
 * Configure the endpoint URL + STRIPE_WEBHOOK_SECRET in the Stripe dashboard.
 */
export async function POST(req: Request) {
  const raw = await req.text();

  if (!verifyStripeSignature(raw, req.headers.get('stripe-signature'))) {
    return new NextResponse('Invalid signature', { status: 400 });
  }

  let event: any;
  try {
    event = JSON.parse(raw);
  } catch {
    return new NextResponse('Bad payload', { status: 400 });
  }

  try {
    switch (event.type) {
      case 'invoice.paid':
      case 'invoice.payment_succeeded': {
        const invoice = event.data?.object;
        const invoiceId = invoice?.id;
        if (invoiceId) await markInvoicePaid(invoiceId);
        // A late cancellation fee paid by invoice (lib/bookings/actions.ts).
        if (invoiceId && invoice?.metadata?.kind === 'late_fee' && typeof invoice.metadata.ref === 'string') {
          const { markFeePaid } = await import('@/lib/bookings/actions');
          await markFeePaid(invoice.metadata.ref, invoiceId);
        }
        break;
      }
      case 'checkout.session.completed': {
        // The card saved for the cancellation policy. The customer's return
        // to the booking page records it too; this covers a closed tab. The
        // session is read back from Stripe rather than trusted from the event.
        const session = event.data?.object;
        if (session?.mode === 'setup' && session?.metadata?.kind === 'late_fee_card' && typeof session.metadata.ref === 'string') {
          const { cardFromSetupSession } = await import('@/lib/stripe');
          const { saveCard } = await import('@/lib/bookings/actions');
          const card = await cardFromSetupSession(String(session.id));
          if (card && card.ref === session.metadata.ref) await saveCard(session.metadata.ref, card, 'system');
        }
        break;
      }
      default:
        // Unhandled events are acknowledged so Stripe doesn't retry.
        break;
    }
  } catch (err) {
    console.error('[stripe] webhook processing error', err);
    return new NextResponse('Processing error', { status: 500 });
  }

  return NextResponse.json({ received: true });
}
