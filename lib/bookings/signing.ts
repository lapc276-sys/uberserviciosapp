/**
 * Whether customers are asked to sign the cancellation policy.
 *
 * Off unless CANCELLATION_SIGNATURE is `on`. The text makes a customer owe
 * money, so a lawyer reads it before a real customer signs it, and turning it
 * on is the owner saying that happened. Off, everything else works the same:
 * bookings are unsigned, and an unsigned booking never costs a fee
 * (policy.ts). A booking signed while it was on keeps what was signed.
 *
 * Server only: read when called, so the pages and the API of one deployment
 * always agree. A browser never sees the variable; it gets the answer from the
 * page.
 */
export function signingEnabled(): boolean {
  return process.env.CANCELLATION_SIGNATURE?.trim().toLowerCase() === 'on';
}
