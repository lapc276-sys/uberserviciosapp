import type { FridgeContents, RawRoomObservation } from './types';

/**
 * What is inside the fridge, counted — and not priced yet.
 *
 * A deep clean empties the fridge, so a full one takes longer than an empty
 * one. Today the deep fridge is one fixed figure in model.ts (12 minutes, a
 * guess), whatever is on the shelves. The owner asked (11 dec 2026, after a
 * computer-vision tutorial on counting cell nuclei) to find out whether a
 * count explains the time.
 *
 * So the model counts, the same split as tidying.ts: counting is something a
 * vision model does tolerably, judging how long it takes is not. But unlike
 * tidying, the count goes NOWHERE yet. It is kept with the model's raw
 * observations, beside the quote, and shown next to the measured fridge time
 * in /admin/timings. It enters the price only when enough timed jobs show the
 * count explains the minutes — the rule for every constant in model.ts.
 *
 * Classical segmentation (threshold, distance transform, watershed) is what
 * the tutorial used, and it works on microscope slides: one kind of blob on a
 * plain background under controlled light. Jars hiding behind milk cartons
 * in a kitchen at night are not that. If the model turns out to miscount, the
 * next step is a detector as a second opinion, plugged in behind the
 * VisionAnalyzer interface — not watershed.
 *
 * The definition of an item lives here once, because a person counting the
 * same fridge by hand (docs/ANOTACION.md) must count by the same rule, or the
 * comparison measures the two rules instead of the model.
 */

/** Ceilings on what a count may claim, as in tidying.ts: one bad reply must not read as data. */
export const FRIDGE_LIMITS = {
  /** A fridge with more shelves than this is a model counting something else. */
  shelves: 8,
  perShelf: 60,
  door: 80,
} as const;

/** What the model is told. Covered by PROMPT_VERSION, like every word it reads. */
export function fridgePromptSection(): string {
  return `If a frame shows a fridge OPEN with its shelves in view, also count what is inside it, in that room's "fridge": {"shelves":[items on the top shelf, items on the next shelf, ...],"door":items on all the door shelves together,"confidence":0.0-1.0}.
- An item is one thing a cleaner has to lift out to wipe the shelf: a bottle, jar, carton, can, box, bag, container or loose piece of food. A closed multipack counts as one.
- Shelves go from top to bottom, one number per shelf you can see, 0 for an empty shelf. Leave out the drawers and the freezer.
- Leave out "door" when the inside of the door is not in view.
- Count what you can see, not what is probably hidden behind it, and lower the confidence when the shelves are crowded or cut off.
- If no frame shows the fridge open, leave "fridge" out. A closed fridge says nothing about what is inside.`;
}

/** A count, or null when the value is not one. */
function count(value: unknown, max: number): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim() !== '')) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(max, Math.round(n));
}

/**
 * The gate the model's fridge count passes through. Anything that is not a
 * plain list of shelf counts is dropped whole: no data is better than a
 * number that only looks like data.
 */
export function coerceFridge(raw: unknown): FridgeContents | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.shelves) || r.shelves.length === 0 || r.shelves.length > FRIDGE_LIMITS.shelves) return undefined;
  const shelves = r.shelves.map((n) => count(n, FRIDGE_LIMITS.perShelf));
  if (shelves.some((n) => n === null)) return undefined;
  // A door count that is not a number loses the door, not the shelves.
  const door = r.door === undefined || r.door === null ? null : count(r.door, FRIDGE_LIMITS.door);
  const c = Number(r.confidence);
  return {
    shelves: shelves as number[],
    ...(door !== null ? { door } : {}),
    confidence: Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : 0.5,
  };
}

export function fridgeTotal(fridge: FridgeContents): number {
  return fridge.shelves.reduce((sum, n) => sum + n, 0) + (fridge.door ?? 0);
}

/** Every fridge the model counted in one analysis — usually one, a garage fridge makes two. */
export function fridgeCounts(observations: RawRoomObservation[] | undefined): FridgeContents[] {
  return (observations ?? []).flatMap((o) => (o.fridge ? [o.fridge] : []));
}
