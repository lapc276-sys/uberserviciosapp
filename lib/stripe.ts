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
 * How long one call may take. Without it a call Stripe never answers holds the
 * request until the server kills it, with the booking half cancelled.
 */
const TIMEOUT_MS = 12_000;

/** Stripe answered, and said no. */
class StripeApiError extends Error {
  constructor(
    path: string,
    readonly status: number,
    message: string,
  ) {
    super(`Stripe ${path} ${status}: ${message}`);
  }
}

function authorized(): Record<string, string> {
  return { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` };
}

function post(path: string, params: Record<string, string>, idempotencyKey?: string): Promise<Response> {
  return fetch(`${API}${path}`, {
    method: 'POST',
    headers: {
      ...authorized(),
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function read(path: string, res: Response): Promise<any> {
  const data = await res.json();
  if (!res.ok) throw new StripeApiError(path, res.status, data?.error?.message ?? 'error');
  return data;
}

/**
 * `idempotencyKey`: Stripe answers a retry with the first result instead of
 * doing it twice (for 24 hours). Every call that moves money or makes a
 * customer from a booking passes one derived from the booking ref.
 */
async function stripe(path: string, params: Record<string, string>, idempotencyKey?: string): Promise<any> {
  return read(path, await post(path, params, idempotencyKey));
}

/** Each try that failed today leaves one stored error to go past. More than this is not somebody pressing a button. */
const MAX_REPEATED = 20;

/**
 * The same, for what is done to an invoice, where asking twice does no harm.
 *
 * Stripe keeps the first answer to a key for a day, and an error is an
 * answer: one of its own, or "add a business name first" after the owner has
 * added it. A retry gets that old error back, and «Mandar la factura» would
 * fail until tomorrow. It marks a repeated answer with a header, so then the
 * request goes again under the next key: `_1`, then `_2`. Counted, and never
 * taken from the clock: two presses at once go through the same keys, and are
 * still one request.
 *
 * `done` says whether the one that failed did it all the same, where doing it
 * twice matters. What the caller read before is not enough: two requests at
 * once both read the invoice before either put the line on it.
 *
 * Never for money that moves on its own — a charge, a payout: there a new key
 * is a second payment.
 */
async function invoiceStep(
  path: string,
  params: Record<string, string>,
  idempotencyKey: string,
  done?: () => Promise<boolean>,
): Promise<any> {
  for (let again = 0; ; again++) {
    const res = await post(path, params, again ? `${idempotencyKey}_${again}` : idempotencyKey);
    const repeated = !res.ok && res.headers.get('idempotent-replayed') === 'true';
    if (!repeated || again === MAX_REPEATED) return read(path, res);
    if (await done?.()) return null;
  }
}

async function stripeGet(path: string, query: Record<string, string> = {}): Promise<any> {
  const qs = new URLSearchParams(query).toString();
  const res = await fetch(`${API}${path}${qs ? `?${qs}` : ''}`, {
    headers: authorized(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return read(path, res);
}

// ── Invoices ────────────────────────────────────────────────────────────────

export interface InvoiceJob {
  /** What makes a retry the same invoice and not another: the booking, or the booking and the invoice this one replaces. */
  key: string;
  kind: 'booking' | 'late_fee';
  ref: string;
  email: string;
  name: string;
  /** The Stripe customer, when the booking already has one. */
  customerId?: string;
  cents: number;
  dueDays: number;
  /** The line the customer reads on it. */
  line: string;
  /** Told the draft's id before anything else is done to it, so that a retry can pick it up. */
  onDraft?: (invoiceId: string) => Promise<void>;
}

export interface IssuedInvoice {
  id: string;
  hostedUrl: string | null;
  /**
   * `failed`: the invoice exists, and somebody still has to send the link.
   * `test`: with a test key Stripe emails nobody, whatever it answers.
   */
  email: 'sent' | 'failed' | 'test';
}

/** What Stripe has for an invoice this app made. */
export interface InvoiceState {
  id: string;
  /** draft | open | paid | void | uncollectible */
  status: string;
  /** What issueInvoice made it for. Null on one from before 23 dec 2026 (lib/bookings/invoice.ts). */
  kind: string | null;
  totalCents: number;
  customerId: string | null;
  hostedUrl: string | null;
}

const INVOICE_ID = /^in_[A-Za-z0-9_]{1,200}$/;

/**
 * An invoice from nothing to the customer's inbox. Null without Stripe.
 *
 * Every call has an idempotency key: the first two from the job, the rest from
 * the invoice itself (completeInvoice). So a retry or a second "Completed"
 * repeats this invoice instead of making another, and one that replaces an
 * older one never collides with the older one's keys. The invoice's key names
 * its customer too: a second customer (invoiceStep) under the same key is
 * another request to Stripe, and it refuses those for a day.
 */
export async function issueInvoice(job: InvoiceJob): Promise<IssuedInvoice | null> {
  if (!stripeEnabled()) return null;
  const customerId: string =
    job.customerId ??
    (await invoiceStep('/customers', { email: job.email, name: job.name, 'metadata[ref]': job.ref }, `${job.kind}_customer_${job.key}`)).id;
  const draft = await invoiceStep(
    '/invoices',
    {
      customer: customerId,
      collection_method: 'send_invoice',
      days_until_due: String(job.dueDays),
      'metadata[ref]': job.ref,
      'metadata[kind]': job.kind,
    },
    `${job.kind}_invoice_${job.key}_${customerId}`,
  );
  await job.onDraft?.(draft.id);
  // Read back, not assumed: a repeated key gives back an earlier invoice, which
  // may already have its line, or have gone out, or have been voided since.
  const made = await readInvoice(draft.id);
  if (made?.status !== 'draft' && made?.status !== 'open') {
    throw new Error(`Stripe invoice ${draft.id} cannot be sent: ${made?.status ?? 'missing'}`);
  }
  return completeInvoice(job, made);
}

/**
 * The rest of the way for an invoice that is a draft, or finalized and never
 * emailed.
 *
 *   - Its line is made ON it. A line made loose, before the invoice, is left
 *     out on Stripe versions since 2022-08-01, and the invoice went out at $0.
 *   - Finalizing does not email it: an invoice made through the API does not
 *     advance on its own (`auto_advance` is off), so Stripe sends nothing
 *     until /send. In test mode it sends no email at all.
 */
export async function completeInvoice(job: Pick<InvoiceJob, 'cents' | 'line'>, from: InvoiceState): Promise<IssuedInvoice> {
  let hostedUrl = from.hostedUrl;
  if (from.status === 'draft') {
    if (from.totalCents === 0) {
      await invoiceStep(
        '/invoiceitems',
        {
          customer: from.customerId ?? '',
          invoice: from.id,
          amount: String(job.cents),
          currency: 'usd',
          description: job.line,
        },
        `line_${from.id}`,
        async () => ((await readInvoice(from.id))?.totalCents ?? 0) > 0,
      );
    }
    const finalized = await invoiceStep(`/invoices/${from.id}/finalize`, {}, `finalize_${from.id}`);
    hostedUrl = finalized.hosted_invoice_url ?? null;
  }
  try {
    const sent = await invoiceStep(`/invoices/${from.id}/send`, {}, `send_${from.id}`);
    return { id: from.id, hostedUrl, email: sent?.livemode === false ? 'test' : 'sent' };
  } catch (err) {
    console.error('[stripe] invoice made but not emailed', from.id, err);
    return { id: from.id, hostedUrl, email: 'failed' };
  }
}

/** What Stripe has for this invoice; null when it has none by that id (a deleted draft). Throws when Stripe cannot be asked. */
export async function readInvoice(id: string): Promise<InvoiceState | null> {
  if (!INVOICE_ID.test(id)) return null;
  let data: any;
  try {
    data = await stripeGet(`/invoices/${id}`);
  } catch (err) {
    if (err instanceof StripeApiError && err.status === 404) return null;
    throw err;
  }
  if (!data?.id || data.deleted) return null;
  return {
    id: data.id,
    status: String(data.status ?? ''),
    kind: typeof data.metadata?.kind === 'string' ? data.metadata.kind : null,
    totalCents: Number(data.total ?? 0),
    customerId: (typeof data.customer === 'string' ? data.customer : data.customer?.id) ?? null,
    hostedUrl: data.hosted_invoice_url ?? null,
  };
}

/**
 * Takes an invoice back because its cleaning is not going to happen: voided if
 * it went out, deleted if it was still a draft. Without this Stripe keeps
 * asking the customer for the money. `paid`: too late for either, and a person
 * decides the refund. `missing`: this Stripe account has none by that id.
 * Throws when Stripe cannot be asked or says no.
 */
export async function withdrawInvoice(id: string): Promise<'withdrawn' | 'paid' | 'missing'> {
  const invoice = await readInvoice(id);
  if (!invoice) return 'missing';
  if (invoice.status === 'void') return 'withdrawn';
  // An empty invoice is "paid" the moment it is finalized. Nobody paid it.
  if (invoice.status === 'paid') return invoice.totalCents > 0 ? 'paid' : 'withdrawn';
  if (invoice.status === 'draft') {
    const path = `/invoices/${id}`;
    await read(path, await fetch(`${API}${path}`, { method: 'DELETE', headers: authorized(), signal: AbortSignal.timeout(TIMEOUT_MS) }));
    return 'withdrawn';
  }
  const voided = await invoiceStep(`/invoices/${id}/void`, {}, `void_${id}`);
  if (voided?.status !== 'void') throw new Error(`Stripe invoice ${id} not voided: ${voided?.status}`);
  return 'withdrawn';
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

export type ChargeResult =
  | { status: 'charged'; id: string }
  /** The card or the request was refused: nothing was charged. `id`: the try, when Stripe kept one. */
  | { status: 'refused'; reason: string; id?: string }
  /** The answer was lost and Stripe could not settle it: the card may have been charged. */
  | { status: 'unknown'; reason: string };

/** Tries of one charge whose answer gets lost, and the wait before the second; it doubles after that. */
const CHARGE_TRIES = 3;
const CHARGE_WAIT_MS = 500;

/**
 * Charges the late fee to the saved card, with the customer away
 * (off_session). One per booking: the idempotency key is the booking ref, so a
 * double click or a retry cannot charge twice.
 *
 * A connection that drops, a 5xx or an unreadable body is not a refusal: the
 * card may have been charged and only the answer lost. Stripe calls that
 * result indeterminate. So the same request goes again with the same key, then
 * Stripe is asked what it has, and if that fails too the answer is `unknown` —
 * never "refused", because a refusal is followed by an invoice, and the
 * customer would pay twice.
 */
export async function chargeLateFee(p: {
  ref: string;
  customerId: string;
  paymentMethodId: string;
  amountCents: number;
  description: string;
  /** As in findLateFee. */
  refusedBefore?: string[];
}): Promise<ChargeResult | null> {
  if (!stripeEnabled()) return null;
  let lost = 'no answer';
  for (let attempt = 0; attempt < CHARGE_TRIES; attempt++) {
    if (attempt > 0) await new Promise((done) => setTimeout(done, CHARGE_WAIT_MS * 2 ** (attempt - 1)));
    let status: number;
    let data: any;
    try {
      const res = await post(
        '/payment_intents',
        {
          amount: String(p.amountCents),
          currency: 'usd',
          customer: p.customerId,
          payment_method: p.paymentMethodId,
          off_session: 'true',
          confirm: 'true',
          description: p.description,
          'metadata[ref]': p.ref,
          'metadata[kind]': 'late_fee',
        },
        `late_fee_${p.ref}`,
      );
      status = res.status;
      data = await res.json();
    } catch (err) {
      console.error('[stripe] late fee: answer lost', p.ref, err);
      lost = 'no answer';
      continue;
    }
    // 409: the first try is still running. 429: too many calls right now.
    if (status >= 500 || status === 409 || status === 429) {
      lost = `http_${status}`;
      continue;
    }
    // `processing` is rare for cards and ends in success or a webhook; never
    // invoice on top of a charge that may still go through.
    if (status < 300 && (data?.status === 'succeeded' || data?.status === 'processing')) return { status: 'charged', id: data.id };
    const err = data?.error;
    const id = err?.payment_intent?.id ?? data?.id;
    return {
      status: 'refused',
      reason: String(err?.decline_code || err?.code || data?.status || `http_${status}`),
      ...(typeof id === 'string' ? { id } : {}),
    };
  }
  try {
    const found = await findLateFee(p.ref, p.customerId, p.refusedBefore);
    if (found) return found;
  } catch (err) {
    console.error('[stripe] late fee: could not look it up', p.ref, err);
  }
  return { status: 'unknown', reason: lost };
}

/**
 * The late fee as Stripe has it, or null when it has none or has not decided.
 * The customer's list and not a search: a search can be a minute behind.
 *
 * `refusedBefore`: tries already known to be refused. A booking reopened and
 * cancelled late again has the old one there, and taken as the answer to the
 * new charge it would send an invoice while that charge may still go through.
 */
export async function findLateFee(ref: string, customerId: string, refusedBefore: string[] = []): Promise<ChargeResult | null> {
  const list = await stripeGet('/payment_intents', { customer: customerId, limit: '100' });
  const intents: any[] = Array.isArray(list?.data) ? list.data : [];
  const mine = intents.filter((i) => i?.metadata?.kind === 'late_fee' && i?.metadata?.ref === ref);
  const charged = mine.find((i) => i.status === 'succeeded' || i.status === 'processing');
  if (charged) return { status: 'charged', id: charged.id };
  // Newest first, as Stripe lists them.
  const last = mine.find((i) => !refusedBefore.includes(i.id));
  if (last?.status === 'requires_payment_method' || last?.status === 'canceled') {
    const err = last.last_payment_error;
    return { status: 'refused', reason: String(err?.decline_code || err?.code || last.status), id: last.id };
  }
  return null;
}

/** An invoice for the late fee: when there is no card, or the card was declined. */
export async function invoiceLateFee(p: {
  ref: string;
  email: string;
  name: string;
  customerId?: string;
  amountCents: number;
  description: string;
  onDraft: InvoiceJob['onDraft'];
}): Promise<IssuedInvoice | null> {
  return issueInvoice({
    key: p.ref,
    kind: 'late_fee',
    ref: p.ref,
    email: p.email,
    name: p.name,
    customerId: p.customerId,
    cents: p.amountCents,
    dueDays: 7,
    line: p.description,
    onDraft: p.onDraft,
  });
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
