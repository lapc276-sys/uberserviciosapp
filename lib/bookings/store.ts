import { createHash } from 'node:crypto';
import { prisma, isDbConfigured } from '../db';
import type { Lang } from '../capture/lang';

/**
 * What a customer signed for a booking, and everything that happened to the
 * booking afterwards (prisma `BookingSignature`, `BookingChange`).
 *
 * Both append-only, like QuoteEvent and the raw layer (docs/DATOS.md): a
 * signature is never edited — a new policy version is a new signature — and a
 * change is never undone by editing it, only followed by another one. The
 * booking row itself keeps its current date and status; these keep how it got
 * there, and the card and the fee, which the booking row has no place for.
 */

export const CHANGE_KINDS = [
  'move',
  'cancel',
  // The owner took a cancellation back.
  'reopen',
  'no_show',
  'card_saved',
  'fee_charged',
  // The invoice for the fee exists in Stripe. Written before it can reach
  // anybody, so `fee_invoiced` or `fee_failed` always follows unless the
  // server stopped in between.
  'fee_drafted',
  'fee_invoiced',
  'fee_failed',
  // The answer to the charge was lost: the card may have been charged or not.
  'fee_unclear',
  'fee_owed',
  'fee_paid',
  // The booking's invoice (invoice.ts), when the booking is cancelled.
  'invoice_voided',
  'refund_due',
] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];
export type ChangeBy = 'customer' | 'owner' | 'system';

export interface SignatureRecord {
  id: string;
  bookingRef: string;
  policyVersion: string;
  lang: Lang;
  text: string;
  textHash: string;
  feeCents: number | null;
  signedName: string;
  ip?: string;
  userAgent?: string;
  createdAt: string;
}

export interface ChangeRecord {
  id: string;
  bookingRef: string;
  kind: ChangeKind;
  by: ChangeBy;
  fromDate?: string;
  fromTime?: string;
  toDate?: string;
  toTime?: string;
  hoursBefore?: number;
  late: boolean;
  feeCents?: number;
  stripeCustomer?: string;
  stripeRef?: string;
  detail?: string;
  createdAt: string;
}

/** sha256 of the signed text, hex. */
export function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const DETAIL_MAX = 300;

function clean(raw: string | undefined, max: number): string | undefined {
  if (!raw) return undefined;
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > max ? text.slice(0, max) : text;
}

const memory = { signatures: [] as SignatureRecord[], changes: [] as ChangeRecord[] };

function memId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function isKind(value: string): value is ChangeKind {
  return (CHANGE_KINDS as readonly string[]).includes(value);
}

function isBy(value: string): value is ChangeBy {
  return value === 'customer' || value === 'owner' || value === 'system';
}

// ── Signatures ───────────────────────────────────────────────────────────────

export async function recordSignature(input: {
  bookingRef: string;
  policyVersion: string;
  lang: Lang;
  text: string;
  feeCents: number | null;
  signedName: string;
  ip?: string | null;
  userAgent?: string | null;
}): Promise<SignatureRecord> {
  const textHash = hashText(input.text);
  const ip = clean(input.ip ?? undefined, 64);
  const userAgent = clean(input.userAgent ?? undefined, 300);
  if (!isDbConfigured || !prisma) {
    const saved: SignatureRecord = {
      id: memId('sig'),
      bookingRef: input.bookingRef,
      policyVersion: input.policyVersion,
      lang: input.lang,
      text: input.text,
      textHash,
      feeCents: input.feeCents,
      signedName: input.signedName,
      ...(ip ? { ip } : {}),
      ...(userAgent ? { userAgent } : {}),
      createdAt: new Date().toISOString(),
    };
    memory.signatures.push(saved);
    return saved;
  }
  const row = await prisma.bookingSignature.create({
    data: {
      bookingRef: input.bookingRef,
      policyVersion: input.policyVersion,
      lang: input.lang,
      text: input.text,
      textHash,
      feeCents: input.feeCents,
      signedName: input.signedName,
      ip,
      userAgent,
    },
  });
  return signatureFromRow(row);
}

function signatureFromRow(row: {
  id: string;
  bookingRef: string;
  policyVersion: string;
  lang: string;
  text: string;
  textHash: string;
  feeCents: number | null;
  signedName: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
}): SignatureRecord {
  return {
    id: row.id,
    bookingRef: row.bookingRef,
    policyVersion: row.policyVersion,
    lang: row.lang === 'en' ? 'en' : 'es',
    text: row.text,
    textHash: row.textHash,
    feeCents: row.feeCents,
    signedName: row.signedName,
    ...(row.ip ? { ip: row.ip } : {}),
    ...(row.userAgent ? { userAgent: row.userAgent } : {}),
    createdAt: row.createdAt.toISOString(),
  };
}

/** The latest signature for each booking. */
export async function latestSignatures(refs: string[]): Promise<Map<string, SignatureRecord>> {
  const out = new Map<string, SignatureRecord>();
  if (refs.length === 0) return out;
  let all: SignatureRecord[];
  if (!isDbConfigured || !prisma) {
    const wanted = new Set(refs);
    all = memory.signatures.filter((s) => wanted.has(s.bookingRef));
  } else {
    const rows = await prisma.bookingSignature.findMany({
      where: { bookingRef: { in: refs } },
      orderBy: { createdAt: 'asc' },
    });
    all = rows.map(signatureFromRow);
  }
  for (const s of all.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))) out.set(s.bookingRef, s);
  return out;
}

export async function latestSignature(ref: string): Promise<SignatureRecord | null> {
  return (await latestSignatures([ref])).get(ref) ?? null;
}

// ── Changes ──────────────────────────────────────────────────────────────────

export type NewChange = Omit<ChangeRecord, 'id' | 'createdAt' | 'late'> & { late?: boolean };

export async function addBookingChange(input: NewChange): Promise<ChangeRecord> {
  const detail = clean(input.detail, DETAIL_MAX);
  const base = {
    bookingRef: input.bookingRef,
    kind: input.kind,
    by: input.by,
    late: Boolean(input.late),
  };
  if (!isDbConfigured || !prisma) {
    const saved: ChangeRecord = {
      id: memId('chg'),
      ...base,
      ...(input.fromDate ? { fromDate: input.fromDate } : {}),
      ...(input.fromTime ? { fromTime: input.fromTime } : {}),
      ...(input.toDate ? { toDate: input.toDate } : {}),
      ...(input.toTime ? { toTime: input.toTime } : {}),
      ...(typeof input.hoursBefore === 'number' ? { hoursBefore: input.hoursBefore } : {}),
      ...(typeof input.feeCents === 'number' ? { feeCents: input.feeCents } : {}),
      ...(input.stripeCustomer ? { stripeCustomer: input.stripeCustomer } : {}),
      ...(input.stripeRef ? { stripeRef: input.stripeRef } : {}),
      ...(detail ? { detail } : {}),
      createdAt: new Date().toISOString(),
    };
    memory.changes.push(saved);
    return saved;
  }
  const row = await prisma.bookingChange.create({
    data: {
      ...base,
      fromDate: input.fromDate,
      fromTime: input.fromTime,
      toDate: input.toDate,
      toTime: input.toTime,
      hoursBefore: input.hoursBefore,
      feeCents: input.feeCents,
      stripeCustomer: input.stripeCustomer,
      stripeRef: input.stripeRef,
      detail,
    },
  });
  return changeFromRow(row)!;
}

function changeFromRow(row: {
  id: string;
  bookingRef: string;
  kind: string;
  by: string;
  fromDate: string | null;
  fromTime: string | null;
  toDate: string | null;
  toTime: string | null;
  hoursBefore: number | null;
  late: boolean;
  feeCents: number | null;
  stripeCustomer: string | null;
  stripeRef: string | null;
  detail: string | null;
  createdAt: Date;
}): ChangeRecord | null {
  if (!isKind(row.kind) || !isBy(row.by)) return null;
  return {
    id: row.id,
    bookingRef: row.bookingRef,
    kind: row.kind,
    by: row.by,
    ...(row.fromDate ? { fromDate: row.fromDate } : {}),
    ...(row.fromTime ? { fromTime: row.fromTime } : {}),
    ...(row.toDate ? { toDate: row.toDate } : {}),
    ...(row.toTime ? { toTime: row.toTime } : {}),
    ...(row.hoursBefore !== null ? { hoursBefore: row.hoursBefore } : {}),
    late: row.late,
    ...(row.feeCents !== null ? { feeCents: row.feeCents } : {}),
    ...(row.stripeCustomer ? { stripeCustomer: row.stripeCustomer } : {}),
    ...(row.stripeRef ? { stripeRef: row.stripeRef } : {}),
    ...(row.detail ? { detail: row.detail } : {}),
    createdAt: row.createdAt.toISOString(),
  };
}

/** Every change for these bookings, oldest first, grouped by booking. */
export async function changesForRefs(refs: string[]): Promise<Map<string, ChangeRecord[]>> {
  const out = new Map<string, ChangeRecord[]>();
  if (refs.length === 0) return out;
  let all: ChangeRecord[];
  if (!isDbConfigured || !prisma) {
    const wanted = new Set(refs);
    all = memory.changes.filter((c) => wanted.has(c.bookingRef));
  } else {
    const rows = await prisma.bookingChange.findMany({
      where: { bookingRef: { in: refs } },
      orderBy: { createdAt: 'asc' },
    });
    all = rows.map(changeFromRow).filter((c): c is ChangeRecord => c !== null);
  }
  for (const c of all.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))) {
    const list = out.get(c.bookingRef) ?? [];
    list.push(c);
    out.set(c.bookingRef, list);
  }
  return out;
}

export async function changesFor(ref: string): Promise<ChangeRecord[]> {
  return (await changesForRefs([ref])).get(ref) ?? [];
}

// ── Read from the history ────────────────────────────────────────────────────

/** Date changes made inside the 24 hours: what the one free late move is counted against. */
export function lateMovesUsed(changes: ChangeRecord[]): number {
  return changes.filter((c) => c.kind === 'move' && c.late).length;
}

export interface SavedCard {
  customerId: string;
  paymentMethodId: string;
  /** "visa 4242". */
  label?: string;
}

/** The card saved for the fee: the latest one. */
export function savedCard(changes: ChangeRecord[]): SavedCard | null {
  const last = [...changes].reverse().find((c) => c.kind === 'card_saved' && c.stripeCustomer && c.stripeRef);
  if (!last) return null;
  return {
    customerId: last.stripeCustomer!,
    paymentMethodId: last.stripeRef!,
    ...(last.detail ? { label: last.detail } : {}),
  };
}

export type FeeState = 'charged' | 'invoiced' | 'paid' | 'owed' | 'failed' | 'unclear';

/**
 * Where this booking's late fee stands, from the latest fee row. A fee is
 * charged or invoiced at most once: `charged`, `invoiced` and `paid` are
 * final for that purpose, and `unclear` stops another try until Stripe has
 * answered for it (feeAlreadyTaken, checkUnclearFee).
 *
 * A cancellation that cost a fee and has no fee row after it, or only a
 * drafted invoice, is `unclear` as well: it is being collected right now, or
 * the server stopped halfway and nobody wrote down how it ended.
 */
export function feeState(changes: ChangeRecord[]): { state: FeeState; change: ChangeRecord } | null {
  const order: Record<string, FeeState> = {
    fee_charged: 'charged',
    fee_drafted: 'unclear',
    fee_invoiced: 'invoiced',
    fee_paid: 'paid',
    fee_owed: 'owed',
    fee_failed: 'failed',
    fee_unclear: 'unclear',
  };
  const at = changes.map((c) => c.kind in order).lastIndexOf(true);
  const last = at < 0 ? null : { state: order[changes[at].kind], change: changes[at] };
  if (!last || last.state === 'failed' || last.state === 'owed') {
    // Nothing taken so far, so a cancellation after it asks for the fee again.
    // The first one: while it is in doubt, the ones that follow ask for nothing.
    const cost = changes
      .slice(at + 1)
      .find((c) => (c.kind === 'cancel' || c.kind === 'no_show') && c.late && typeof c.feeCents === 'number');
    if (cost) return { state: 'unclear', change: cost };
  }
  return last;
}

/**
 * Whether a fee was already charged or invoiced, or may have been: the guard
 * against taking it twice. One in doubt is settled by the owner looking in
 * Stripe, never by trying again.
 */
export function feeAlreadyTaken(changes: ChangeRecord[]): boolean {
  // The latest word on it: one in doubt that Stripe has since answered for
  // (checkUnclearFee) is not in doubt any more.
  if (feeState(changes)?.state === 'unclear') return true;
  return changes.some((c) => ['fee_charged', 'fee_invoiced', 'fee_paid'].includes(c.kind));
}
