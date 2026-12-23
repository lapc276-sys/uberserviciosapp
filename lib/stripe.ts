import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stripe via REST (no SDK dependency; consistent with our other integrations).
 * Env-gated: dry-run without STRIPE_SECRET_KEY. Our model charges after the
 * service: the hosted invoice is made when the job is marked done
 * (lib/bookings/invoice.ts), not when it is booked.
 */
export const isStripeConfigured = Boolean(process.env.STRIPE_SECRET_KEY);

/** Read when called, not at start-up: the late-fee code is tested with a fake key. */
export function stripeEnabled(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}

const API = 'https://api.stripe.com/v1';

/**
 * `idempotencyKey`: Stripe answers a retry with the first result instead of
 * doing it twice (for 24 hours). Every call that moves money or makes a
 * customer from a booking passes one derived from the booking ref.
 */
async function stripe(path: string, params: Record<string, string>, idempotencyKey?: string): Promise<any> {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: new URLSearchParams(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Stripe ${path} ${res.status}: ${data?.error?.message ?? 'error'}`);
  return data;
}

async function stripeGet(path: string, query: Record<string, string> = {}): Promise<any> {
  const qs = new URLSearchParams(query).toString();
  const res = await fetch(`${API}${path}${qs ? `?${qs}` : ''}`, {
    headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Stripe ${path} ${res.status}: ${data?.error?.message ?? 'error'}`);
  return data;
}

export interface StripeInvoiceResult {
  invoiceId: string;
  hostedUrl: string | null;
  amount: number; // cents
}

/**
 * The invoice for a finished job. Draft first, then its line on it, then
 * finalized: a line created before its invoice ("pending") is left out of it
 * on Stripe API versions since 2022-08-01, and the invoice went out at $0.
 * Every call is keyed by the booking ref, so a retry or a second "Completed"
 * cannot make a second invoice.
 */
export async function createInvoiceForBooking(p: {
  ref: string;
  email: string;
  name: string;
  serviceName: string;
  amount: number; // USD dollars
}): Promise<StripeInvoiceResult | null> {
  if (!stripeEnabled()) {
    if (process.env.NODE_ENV !== 'production') console.log(`[stripe] (dry-run) invoice for ${p.ref}: $${p.amount}`);
    return null;
  }

  const cents = Math.round(p.amount * 100);
  const customer = await stripe(
    '/customers',
    { email: p.email, name: p.name, 'metadata[ref]': p.ref },
    `booking_customer_${p.ref}`,
  );
  const invoice = await stripe(
    '/invoices',
    {
      customer: customer.id,
      collection_method: 'send_invoice',
      days_until_due: '1',
      'metadata[ref]': p.ref,
      'metadata[kind]': 'booking',
    },
    `booking_invoice_${p.ref}`,
  );
  await stripe(
    '/invoiceitems',
    {
      customer: customer.id,
      invoice: invoice.id,
      amount: String(cents),
      currency: 'usd',
      description: `${p.serviceName} — Klaudy booking ${p.ref}`,
    },
    `booking_item_${p.ref}`,
  );
  const finalized = await stripe(`/invoices/${invoice.id}/finalize`, {}, `booking_finalize_${p.ref}`);

  return {
    invoiceId: finalized.id,
    hostedUrl: finalized.hosted_invoice_url ?? null,
    amount: cents,
  };
}

// ── The late fee: a card saved at booking, charged only for a late cancel ────
//
// Owner's decision (22 dec 2026): the customer saves a card when they sign the
// cancellation policy (lib/bookings/policy.ts), nothing is charged then, and
// the fee is charged to it only for a late cancellation or a cleaner who
// could not get in. No card, or a charge that does not go through: an invoice
// for the same amount. The card itself never touches this server — Stripe's
// own page collects it, and only Stripe's ids are kept.

export interface CardSetup {
  sessionId: string;
  url: string;
  customerId: string;
}

/** Stripe's page to save a card for this booking, in setup mode: it charges nothing. */
export async function createCardSetupSession(p: {
  ref: string;
  email: string;
  name: string;
  successUrl: string;
  cancelUrl: string;
  lang: 'es' | 'en';
  /** Shown above Stripe's button: what the card is for, and that nothing is charged now. */
  note: string;
}): Promise<CardSetup | null> {
  if (!stripeEnabled()) return null;
  const customer = await stripe(
    '/customers',
    { email: p.email, name: p.name, 'metadata[ref]': p.ref },
    `card_customer_${p.ref}`,
  );
  const session = await stripe('/checkout/sessions', {
    mode: 'setup',
    customer: customer.id,
    'payment_method_types[0]': 'card',
    success_url: p.successUrl,
    cancel_url: p.cancelUrl,
    locale: p.lang,
    'metadata[ref]': p.ref,
    'metadata[kind]': 'late_fee_card',
    'setup_intent_data[metadata][ref]': p.ref,
    'setup_intent_data[description]': `Card for the cancellation policy, booking ${p.ref}`,
    'custom_text[submit][message]': p.note.slice(0, 1200),
  });
  if (!session?.url) return null;
  return { sessionId: session.id, url: session.url, customerId: customer.id };
}

export interface SavedCardInfo {
  /** The booking the session was made for (its metadata). */
  ref: string | null;
  customerId: string;
  paymentMethodId: string;
  /** "visa 4242". */
  label?: string;
}

/** The card a finished setup session saved, or null if it did not finish. */
export async function cardFromSetupSession(sessionId: string): Promise<SavedCardInfo | null> {
  if (!stripeEnabled() || !/^cs_[A-Za-z0-9_]{1,200}$/.test(sessionId)) return null;
  const s = await stripeGet(`/checkout/sessions/${sessionId}`, { 'expand[]': 'setup_intent.payment_method' });
  if (s?.mode !== 'setup' || s.status !== 'complete') return null;
  const si = s.setup_intent;
  if (!si || typeof si !== 'object' || si.status !== 'succeeded') return null;
  const pm = si.payment_method;
  const paymentMethodId = typeof pm === 'string' ? pm : pm?.id;
  const customerId =
    (typeof s.customer === 'string' ? s.customer : s.customer?.id) ?? (typeof si.customer === 'string' ? si.customer : null);
  if (!paymentMethodId || !customerId) return null;
  const card = pm && typeof pm === 'object' ? pm.card : null;
  const label = card?.brand && card?.last4 ? `${card.brand} ${card.last4}` : undefined;
  return {
    ref: typeof s.metadata?.ref === 'string' ? s.metadata.ref : null,
    customerId,
    paymentMethodId,
    ...(label ? { label } : {}),
  };
}

export type ChargeResult = { ok: true; id: string } | { ok: false; reason: string };

/**
 * Charges the late fee to the saved card, with the customer away
 * (off_session). One per booking: the idempotency key is the booking ref, so a
 * double click or a retry cannot charge twice.
 */
export async function chargeLateFee(p: {
  ref: string;
  customerId: string;
  paymentMethodId: string;
  amountCents: number;
  description: string;
}): Promise<ChargeResult | null> {
  if (!stripeEnabled()) return null;
  const res = await fetch(`${API}/payment_intents`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': `late_fee_${p.ref}`,
    },
    body: new URLSearchParams({
      amount: String(p.amountCents),
      currency: 'usd',
      customer: p.customerId,
      payment_method: p.paymentMethodId,
      off_session: 'true',
      confirm: 'true',
      description: p.description,
      'metadata[ref]': p.ref,
      'metadata[kind]': 'late_fee',
    }),
  });
  const data = await res.json().catch(() => ({}));
  // `processing` is rare for cards and ends in success or a webhook; never
  // invoice on top of a charge that may still go through.
  if (res.ok && (data?.status === 'succeeded' || data?.status === 'processing')) return { ok: true, id: data.id };
  const err = data?.error;
  return { ok: false, reason: String(err?.decline_code || err?.code || data?.status || `http_${res.status}`) };
}

/**
 * An invoice for the late fee: when there is no card, or the card was
 * declined. Draft first, then its line, then finalized — a line created
 * before its invoice is left out of it on recent Stripe API versions.
 */
export async function invoiceLateFee(p: {
  ref: string;
  email: string;
  name: string;
  customerId?: string;
  amountCents: number;
  description: string;
}): Promise<{ id: string; hostedUrl: string | null } | null> {
  if (!stripeEnabled()) return null;
  const customerId =
    p.customerId ??
    (await stripe('/customers', { email: p.email, name: p.name, 'metadata[ref]': p.ref }, `late_fee_customer_${p.ref}`)).id;
  const invoice = await stripe(
    '/invoices',
    {
      customer: customerId,
      collection_method: 'send_invoice',
      days_until_due: '7',
      description: p.description,
      'metadata[ref]': p.ref,
      'metadata[kind]': 'late_fee',
    },
    `late_fee_invoice_${p.ref}`,
  );
  await stripe(
    '/invoiceitems',
    { customer: customerId, invoice: invoice.id, amount: String(p.amountCents), currency: 'usd', description: p.description },
    `late_fee_item_${p.ref}`,
  );
  const finalized = await stripe(`/invoices/${invoice.id}/finalize`, {}, `late_fee_finalize_${p.ref}`);
  return { id: finalized.id, hostedUrl: finalized.hosted_invoice_url ?? null };
}

/**
 * Voids an open invoice: the booking it was for was cancelled before anybody
 * paid it. Without this Stripe keeps reminding the customer to pay for a
 * cleaning that is not going to happen.
 */
export async function voidInvoice(invoiceId: string): Promise<boolean> {
  if (!stripeEnabled() || !/^in_[A-Za-z0-9_]{1,200}$/.test(invoiceId)) return false;
  const voided = await stripe(`/invoices/${invoiceId}/void`, {}, `void_${invoiceId}`);
  return voided?.status === 'void';
}

// ── Connect: paying pros ─────────────────────────────────────────────────────

/**
 * Marketplace payouts via Stripe Connect Express.
 *
 * Express accounts put Stripe in charge of identity verification, tax forms
 * (1099s) and bank details — the parts you do not want to hold yourself as a
 * marketplace paying independent contractors across states.
 */
export interface ConnectOnboarding {
  accountId: string;
  onboardingUrl: string;
}

export async function createConnectAccount(pro: {
  email: string;
  name: string;
  existingAccountId?: string | null;
}): Promise<string | null> {
  if (!isStripeConfigured) {
    if (process.env.NODE_ENV !== 'production') console.log(`[stripe] (dry-run) connect account for ${pro.email}`);
    return null;
  }
  if (pro.existingAccountId) return pro.existingAccountId;

  const account = await stripe('/accounts', {
    type: 'express',
    country: 'US',
    email: pro.email,
    'capabilities[transfers][requested]': 'true',
    'business_type': 'individual',
    'business_profile[product_description]': 'Independent home cleaning services',
  });
  return account.id;
}

/** Hosted onboarding where the pro enters bank + tax details. */
export async function createAccountLink(
  accountId: string,
  returnUrl: string,
  refreshUrl: string,
): Promise<string | null> {
  if (!isStripeConfigured) return null;
  const link = await stripe('/account_links', {
    account: accountId,
    type: 'account_onboarding',
    return_url: returnUrl,
    refresh_url: refreshUrl,
  });
  return link.url ?? null;
}

export interface PayoutAccountStatus {
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
}

export async function getAccountStatus(accountId: string): Promise<PayoutAccountStatus | null> {
  if (!isStripeConfigured) return null;
  try {
    const res = await fetch(`${API}/accounts/${accountId}`, {
      headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
    });
    if (!res.ok) return null;
    const account = await res.json();
    return {
      payoutsEnabled: Boolean(account.payouts_enabled),
      detailsSubmitted: Boolean(account.details_submitted),
    };
  } catch {
    return null;
  }
}

/**
 * Transfers a pro's share for a completed job.
 *
 * `idempotencyKey` is derived from the booking ref so a retry — or a double
 * click on "mark complete" — can never pay the same job twice.
 */
export async function payoutToPro(input: {
  accountId: string;
  amountUsd: number;
  bookingRef: string;
}): Promise<{ id: string } | null> {
  if (!isStripeConfigured) {
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[stripe] (dry-run) payout $${input.amountUsd} → ${input.accountId} for ${input.bookingRef}`);
    }
    return null;
  }

  const res = await fetch(`${API}/transfers`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': `payout_${input.bookingRef}`,
    },
    body: new URLSearchParams({
      amount: String(Math.round(input.amountUsd * 100)),
      currency: 'usd',
      destination: input.accountId,
      transfer_group: input.bookingRef,
      'metadata[ref]': input.bookingRef,
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    console.error('[stripe] payout failed', res.status, data?.error?.message);
    return null;
  }
  return { id: data.id };
}

/** Verifies a Stripe webhook signature (t=,v1= scheme) without the SDK. */
export function verifyStripeSignature(rawBody: string, signatureHeader: string | null): boolean {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return false;
  if (!signatureHeader) return false;

  const parts = Object.fromEntries(
    signatureHeader.split(',').map((kv) => kv.split('=') as [string, string]),
  );
  const timestamp = parts['t'];
  const sig = parts['v1'];
  if (!timestamp || !sig) return false;

  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
