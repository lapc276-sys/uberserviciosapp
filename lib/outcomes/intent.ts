/**
 * Tells the quote → outcome dashboard (lib/outcomes/quote.ts) that the
 * customer tapped the button to book under a camera price.
 *
 * Browser-only and dependency-free, so a page can import it without pulling
 * the event store (and Prisma) into its bundle. A beacon, because the page is
 * being left (for WhatsApp, or for the booking form); only the quote's id
 * goes with it; and it can never stand in the way of the booking itself.
 */
export function noteBookingIntent(analysisId: string | null | undefined): void {
  if (!analysisId) return;
  try {
    const body = new Blob([JSON.stringify({ analysisId, kind: 'booking_intent' })], { type: 'application/json' });
    navigator.sendBeacon?.('/api/quote-events', body);
  } catch {
    // Counting the tap is a nicety; booking is the point.
  }
}
