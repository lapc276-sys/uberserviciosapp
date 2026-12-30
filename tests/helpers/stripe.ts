/**
 * A pretend Stripe for the unit tests. It keeps what it is told, the way
 * Stripe does, instead of answering each path by heart: a line made off an
 * invoice is not on it, an empty invoice is "paid" when finalized, a repeated
 * idempotency key gives the first answer back, and an answer can be lost after
 * the money moved. Those are the cases where the code can be wrong with every
 * path answering 200.
 */

export interface StripeCall {
  method: string;
  path: string;
  body: URLSearchParams;
  query: URLSearchParams;
  key: string | null;
}

interface Answer {
  status: number;
  json: object;
  /** Stripe's own mark on an answer it had stored for this key. */
  replayed?: boolean;
}

/**
 * What goes wrong with a call. `down`: Stripe never hears it. `lost`: Stripe
 * does it, and the answer never arrives. `broken`: Stripe does it, and says it
 * failed. `declined`: the bank says no to a charge, and Stripe keeps the try.
 * An answer: Stripe says that instead of doing it.
 */
export type Fault = 'down' | 'lost' | 'broken' | 'declined' | Answer;

/** Stripe failing on its side. It gives a repeated key this same answer for a day. */
export const BROKEN: Answer = { status: 500, json: { error: { message: 'Something went wrong on our end' } } };

interface FakeInvoice {
  id: string;
  status: 'draft' | 'open' | 'paid' | 'void';
  total: number;
  customer: string | null;
  /** Times Stripe emailed it. */
  emails: number;
  metadata: { kind?: string };
}

export interface FakeIntent {
  id: string;
  status: string;
  amount: number;
  customer: string | null;
  metadata: { ref: string | null; kind: string | null };
  last_payment_error?: { code?: string; decline_code?: string };
}

const no = (status: number, message: string): Answer => ({ status, json: { error: { message } } });

export class FakeStripe {
  readonly calls: StripeCall[] = [];
  readonly invoices = new Map<string, FakeInvoice>();
  readonly intents: FakeIntent[] = [];
  /** The waits the code asked for, in ms. Here they take no time. */
  readonly waits: number[] = [];
  /** The first answer to each idempotency key, which is what a retry gets. */
  private readonly answered = new Map<string, Answer & { request: string }>();
  private made = 0;

  constructor(
    private readonly wrong: (call: StripeCall) => Fault | void = () => undefined,
    /** False: a test key, which emails nobody. */
    private readonly livemode = true,
  ) {}

  /** An invoice that was there before the test. */
  has(invoice: { id: string; status: FakeInvoice['status']; total: number; customer?: string; metadata?: { kind?: string } }): FakeInvoice {
    const made: FakeInvoice = { emails: 0, customer: 'cus_before', metadata: { kind: 'booking' }, ...invoice };
    this.invoices.set(made.id, made);
    return made;
  }

  /** Stripe forgets a key after 24 hours: the same request then is a new one. */
  aDayLater(): void {
    this.answered.clear();
  }

  /** "POST /invoices", in order. */
  get asked(): string[] {
    return this.calls.map((c) => `${c.method} ${c.path}`);
  }

  to(path: string): StripeCall[] {
    return this.calls.filter((c) => c.path === path);
  }

  async answer(url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
    const at = new URL(url);
    if (at.origin !== 'https://api.stripe.com') throw new Error(`A test called ${at.origin}`);
    const call: StripeCall = {
      method: init.method ?? 'GET',
      path: at.pathname.replace(/^\/v1/, ''),
      body: new URLSearchParams(String(init.body ?? '')),
      query: at.searchParams,
      key: init.headers?.['Idempotency-Key'] ?? null,
    };
    this.calls.push(call);

    const fault = this.wrong(call);
    if (fault === 'down') throw new TypeError('fetch failed');
    const answer = this.once(call, fault);
    if (fault === 'lost') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answer.json), {
      status: answer.status,
      headers: answer.replayed ? { 'Idempotent-Replayed': 'true' } : {},
    });
  }

  /** Stripe's idempotency: the first answer again, a 500 included; another request with the same key is an error. */
  private once(call: StripeCall, fault: Fault | void): Answer {
    const request = `${call.path}?${call.body}`;
    const before = call.key ? this.answered.get(call.key) : undefined;
    if (before) return before.request === request ? { ...before, replayed: true } : no(400, 'Keys for idempotent requests can only be used with the same parameters');
    const done = typeof fault === 'object' ? fault : fault === 'declined' ? this.decline(call) : this.act(call);
    const answer = fault === 'broken' ? BROKEN : done;
    if (call.key && answer.status !== 409 && answer.status !== 429) this.answered.set(call.key, { ...answer, request });
    return answer;
  }

  private id(kind: string): string {
    return `${kind}_${++this.made}`;
  }

  private charge(body: URLSearchParams, status: string): FakeIntent {
    const intent: FakeIntent = {
      id: this.id('pi'),
      status,
      amount: Number(body.get('amount')),
      customer: body.get('customer'),
      metadata: { ref: body.get('metadata[ref]'), kind: body.get('metadata[kind]') },
    };
    this.intents.push(intent);
    return intent;
  }

  private decline({ body }: StripeCall): Answer {
    const why = { code: 'card_declined', decline_code: 'insufficient_funds' };
    const intent = Object.assign(this.charge(body, 'requires_payment_method'), { last_payment_error: why });
    return { status: 402, json: { error: { ...why, payment_intent: intent } } };
  }

  private act({ method, path, body, query }: StripeCall): Answer {
    const ok = (json: object): Answer => ({ status: 200, json: { livemode: this.livemode, ...json } });
    if (method === 'POST' && path === '/customers') return ok({ id: this.id('cus') });
    if (method === 'POST' && path === '/checkout/sessions') {
      const id = this.id('cs');
      return ok({ id, url: `https://checkout.stripe.com/c/${id}` });
    }
    if (method === 'POST' && path === '/payment_intents') return ok(this.charge(body, 'succeeded'));
    if (method === 'GET' && path === '/payment_intents') {
      return ok({ data: this.intents.filter((i) => i.customer === query.get('customer')).reverse() });
    }
    if (method === 'POST' && path === '/invoices') {
      const invoice: FakeInvoice = {
        id: this.id('in'),
        status: 'draft',
        total: 0,
        customer: body.get('customer'),
        emails: 0,
        metadata: { kind: body.get('metadata[kind]') ?? undefined },
      };
      this.invoices.set(invoice.id, invoice);
      return ok(invoice);
    }
    if (method === 'POST' && path === '/invoiceitems') {
      // Without `invoice` the line waits for some later invoice: not on this one.
      const invoice = this.invoices.get(body.get('invoice') ?? '');
      if (invoice) invoice.total += Number(body.get('amount'));
      return ok({ id: this.id('ii') });
    }

    const [, id, action] = path.match(/^\/invoices\/([^/]+)(?:\/(\w+))?$/) ?? [];
    const invoice = this.invoices.get(id ?? '');
    if (!invoice) return no(404, `No such invoice: '${id ?? path}'`);
    const page = `https://pay.stripe.com/i/${invoice.id}`;
    const said = () => ok({ ...invoice, hosted_invoice_url: invoice.status === 'draft' ? null : page });
    if (method === 'GET' && !action) return said();
    if (method === 'DELETE' && invoice.status === 'draft') {
      this.invoices.delete(invoice.id);
      return ok({ id, deleted: true });
    }
    if (action === 'finalize' && invoice.status === 'draft') {
      invoice.status = invoice.total > 0 ? 'open' : 'paid';
      return said();
    }
    if (action === 'send' && invoice.status === 'open') {
      if (this.livemode) invoice.emails++;
      return said();
    }
    if (action === 'void' && invoice.status === 'open') {
      invoice.status = 'void';
      return said();
    }
    return no(400, `Cannot ${method} ${action ?? ''} an invoice that is ${invoice.status}`);
  }
}

/** Runs `fn` with this pretend Stripe set up in place of the real one, and no waiting between tries. */
export async function withStripe<T>(stripe: FakeStripe, fn: () => Promise<T>): Promise<T> {
  const { fetch, setTimeout } = globalThis;
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
  globalThis.fetch = ((url: unknown, init?: object) => stripe.answer(String(url), init)) as typeof globalThis.fetch;
  globalThis.setTimeout = ((done: () => void, ms = 0) => {
    stripe.waits.push(ms);
    return setTimeout(done, 0);
  }) as unknown as typeof globalThis.setTimeout;
  try {
    return await fn();
  } finally {
    globalThis.fetch = fetch;
    globalThis.setTimeout = setTimeout;
    delete process.env.STRIPE_SECRET_KEY;
  }
}
