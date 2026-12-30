import type { Metadata } from 'next';
import { buildMetadata } from '@/lib/seo';
import { LegalPage } from '@/components/layout/LegalPage';
import { site } from '@/lib/config/site';
import { reachUs } from '@/lib/contact';
import { signingEnabled } from '@/lib/bookings/signing';

// The late fee is only in the terms while customers are signing it.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = buildMetadata({
  title: 'Terms of Service | Klaudy',
  description: 'The terms that govern your use of Klaudy services.',
  path: '/terms',
  noindex: true,
});

export default function TermsPage() {
  const signing = signingEnabled();
  return (
    <LegalPage title="Terms of Service" updated="July 2026">
      <p>
        These Terms govern your use of {site.name} services. By booking, you agree to
        them. This is a template and should be reviewed by legal counsel before launch.
      </p>
      <h2>Services</h2>
      <p>{site.name} connects you with vetted, insured cleaning professionals. Prices shown are estimates that may adjust based on actual home condition and scope.</p>
      <h2>Bookings & payment</h2>
      <p>
        You pay after the service: when the job is done we email you an invoice, which you can pay by card. Nothing is
        charged when you book.{signing && ' The card you save at booking is used only for the late-cancellation fee below.'}{' '}
        Recurring plans continue until canceled.
      </p>
      <h2>Cancellations</h2>
      {signing ? (
        <p>
          You may reschedule or cancel free of charge up to 24 hours before your appointment, from the link in your
          confirmation. With less than 24 hours to go you may reschedule once free of charge; after that change the
          booking can no longer be cancelled free of charge. Cancelling with less than 24 hours to go, or a cleaner who
          arrives on time and cannot get in, costs a fee of half the lowest price in your quote. You see that amount in
          dollars and sign the policy when you book, and we email you a copy. The fee is charged to the card you save
          for it or, without one, invoiced.
        </p>
      ) : (
        <p>
          You may reschedule or cancel free of charge up to 24 hours before your appointment, from the link in your
          confirmation. Please do it as early as you can: somebody has set that time aside for your home.
        </p>
      )}
      <h2>Satisfaction guarantee</h2>
      <p>If you’re not satisfied, notify us within 24 hours and we’ll re-clean the affected areas at no additional cost.</p>
      <h2>Liability</h2>
      <p>Our liability is limited to the amount paid for the affected service, to the extent permitted by law.</p>
      <h2>Contact</h2>
      <p>Questions about these Terms? You can {reachUs()}.</p>
    </LegalPage>
  );
}
