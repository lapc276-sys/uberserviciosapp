import type {
  CleaningFrequency,
  PetsAnswer,
  TimeOfDay,
  ToolsPreference,
  VisitDetails,
  WhenPreference,
} from '../capture/conversation';
import { DAMAGE } from '../vision/damage';
import { PRODUCT_PREFERENCES, type ProductPreference } from '../vision/types';
import type { RepairRequest } from '../vision/upsell';

/**
 * What the customer told the walkthrough, kept with the analysis it belongs to
 * so the job report can show it: their name, what they typed, the closing chat
 * and the repairs they asked about.
 *
 * Stored BESIDE the analysis and never passed to the model or the price. The
 * name and the household (children, pets, how often it is cleaned) are
 * personal data: the dirt is priced from what the camera saw, and pricing from
 * who lives there would put New York's "set by an algorithm using your
 * personal data" line under the price. See CLAUDE.md.
 *
 * Coerced field by field rather than validated as a whole. It comes from a
 * browser, so everything is checked, but a brief is a courtesy to the crew:
 * one odd field drops that field, never the brief and never the quote.
 */
export interface JobBrief {
  /** What they said their name was in the greeting. */
  name?: string;
  /** What they typed when asked what to pay attention to. Their words, untouched. */
  request?: string;
  /** The closing chat: day, products, vacuum, children, pets, how often. */
  visit?: VisitDetails;
  /** Broken things they want to be contacted about. A lead, never a price. */
  repairs?: RepairRequest[];
  /** The language the walkthrough was done in. */
  lang?: 'es' | 'en';
}

export const BRIEF_LIMITS = {
  name: 60,
  request: 400,
  place: 40,
  repairs: 12,
} as const;

const WHEN: WhenPreference[] = ['asap', 'this_week', 'next_week', 'date'];
const TIME: TimeOfDay[] = ['morning', 'afternoon', 'any'];
const TOOLS: ToolsPreference[] = ['customer', 'bring'];
const PETS: PetsAnswer[] = ['none', 'dog', 'cat', 'both', 'other'];
const FREQUENCY: CleaningFrequency[] = ['weekly', 'biweekly', 'monthly', 'rarely'];

/** The short Spanish labels a repair may name: the damage table's, and nothing else. */
const REPAIR_LABELS = new Set(Object.values(DAMAGE).map((d) => d.label));

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

/**
 * A line of text as a person wrote it, made safe to keep: no control
 * characters, no runs of blank lines, and no longer than `max`.
 */
function text(value: unknown, max: number, { lines = false } = {}): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(lines ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? cleaned.slice(0, max).trimEnd() : cleaned;
}

function coerceVisit(raw: unknown): VisitDetails | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const visit: VisitDetails = {};

  const when = oneOf(r.when, WHEN);
  if (when) visit.when = when;
  if (when === 'date' && typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date)) visit.date = r.date;
  const timeOfDay = oneOf(r.timeOfDay, TIME);
  if (timeOfDay) visit.timeOfDay = timeOfDay;
  const products = oneOf<ProductPreference>(r.products, PRODUCT_PREFERENCES);
  if (products) visit.products = products;
  const tools = oneOf(r.tools, TOOLS);
  if (tools) visit.tools = tools;
  if (typeof r.kids === 'boolean') visit.kids = r.kids;
  const pets = oneOf(r.pets, PETS);
  if (pets) visit.pets = pets;
  const frequency = oneOf(r.frequency, FREQUENCY);
  if (frequency) visit.frequency = frequency;

  return Object.keys(visit).length ? visit : undefined;
}

function coerceRepairs(raw: unknown): RepairRequest[] {
  if (!Array.isArray(raw)) return [];
  const out: RepairRequest[] = [];
  for (const r of raw.slice(0, BRIEF_LIMITS.repairs)) {
    const place = text((r as { place?: unknown })?.place, BRIEF_LIMITS.place);
    const rawItems = (r as { items?: unknown })?.items;
    const items = Array.isArray(rawItems)
      ? [...new Set(rawItems.filter((i): i is string => typeof i === 'string' && REPAIR_LABELS.has(i)))]
      : [];
    if (place && items.length) out.push({ place, items });
  }
  return out;
}

/** The brief as it may be kept, or undefined when nothing in it survives. */
export function coerceBrief(raw: unknown): JobBrief | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const brief: JobBrief = {};

  const name = text(r.name, BRIEF_LIMITS.name);
  if (name) brief.name = name;
  const request = text(r.request, BRIEF_LIMITS.request, { lines: true });
  if (request) brief.request = request;
  const visit = coerceVisit(r.visit);
  if (visit) brief.visit = visit;
  const repairs = coerceRepairs(r.repairs);
  if (repairs.length) brief.repairs = repairs;
  if (r.lang === 'es' || r.lang === 'en') brief.lang = r.lang;

  return Object.keys(brief).length ? brief : undefined;
}
