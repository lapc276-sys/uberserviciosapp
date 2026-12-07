import { prisma, isDbConfigured } from '../db';

/**
 * What happened to a quote after it was given, as it was told: the customer
 * tapped "Agendar", the owner marked it taken or not, the customer said they
 * were happy or not. See prisma `QuoteEvent`.
 *
 * Append-only. A correction is a new row; the dashboard reads the latest of
 * each kind, and the history of who said what stays.
 */

export const QUOTE_EVENT_KINDS = ['booking_intent', 'accepted', 'declined', 'satisfied', 'unsatisfied'] as const;
export type QuoteEventKind = (typeof QUOTE_EVENT_KINDS)[number];
export type QuoteEventBy = 'customer' | 'owner';

/**
 * What each side may say. The customer cannot mark their own quote "accepted"
 * — a booking is the owner's to confirm — and the owner cannot fake a tap on
 * "Agendar".
 */
export const CUSTOMER_KINDS: readonly QuoteEventKind[] = ['booking_intent', 'satisfied', 'unsatisfied'];
export const OWNER_KINDS: readonly QuoteEventKind[] = ['accepted', 'declined', 'satisfied', 'unsatisfied'];

export const NOTE_MAX = 500;

export interface QuoteEventRecord {
  id: string;
  analysisId: string;
  kind: QuoteEventKind;
  by: QuoteEventBy;
  note?: string;
  createdAt: string;
}

/** A note as somebody wrote it, made safe to keep. */
export function cleanNote(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return undefined;
  return text.length > NOTE_MAX ? text.slice(0, NOTE_MAX).trimEnd() : text;
}

export function isKind(value: unknown, allowed: readonly QuoteEventKind[] = QUOTE_EVENT_KINDS): value is QuoteEventKind {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

const memory: QuoteEventRecord[] = [];

function id(): string {
  return `qe_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export async function addQuoteEvent(event: {
  analysisId: string;
  kind: QuoteEventKind;
  by: QuoteEventBy;
  note?: string;
}): Promise<QuoteEventRecord> {
  const note = cleanNote(event.note);
  if (!isDbConfigured || !prisma) {
    const saved: QuoteEventRecord = {
      id: id(),
      analysisId: event.analysisId,
      kind: event.kind,
      by: event.by,
      ...(note ? { note } : {}),
      createdAt: new Date().toISOString(),
    };
    memory.push(saved);
    return saved;
  }
  const row = await prisma.quoteEvent.create({
    data: { analysisId: event.analysisId, kind: event.kind, by: event.by, note },
  });
  return {
    id: row.id,
    analysisId: row.analysisId,
    kind: row.kind as QuoteEventKind,
    by: row.by as QuoteEventBy,
    ...(row.note ? { note: row.note } : {}),
    createdAt: row.createdAt.toISOString(),
  };
}

/** Every event for these quotes, oldest first. */
export async function listQuoteEvents(analysisIds: string[]): Promise<QuoteEventRecord[]> {
  if (analysisIds.length === 0) return [];
  if (!isDbConfigured || !prisma) {
    const wanted = new Set(analysisIds);
    return memory.filter((e) => wanted.has(e.analysisId)).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  }
  const rows = await prisma.quoteEvent.findMany({
    where: { analysisId: { in: analysisIds } },
    orderBy: { createdAt: 'asc' },
  });
  return rows
    .filter((r) => isKind(r.kind) && (r.by === 'customer' || r.by === 'owner'))
    .map((r) => ({
      id: r.id,
      analysisId: r.analysisId,
      kind: r.kind as QuoteEventKind,
      by: r.by as QuoteEventBy,
      ...(r.note ? { note: r.note } : {}),
      createdAt: r.createdAt.toISOString(),
    }));
}

/**
 * Whether this quote already has a tap on "Agendar" newer than `withinMs`.
 * One tap is a signal; the same customer tapping five times is still one.
 */
export async function recentIntent(analysisId: string, withinMs: number): Promise<boolean> {
  const since = Date.now() - withinMs;
  const events = await listQuoteEvents([analysisId]);
  return events.some((e) => e.kind === 'booking_intent' && Date.parse(e.createdAt) >= since);
}
