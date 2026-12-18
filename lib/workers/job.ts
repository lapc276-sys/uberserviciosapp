import type { Session } from '../activity/store';
import type { PropertyAnalysis, RoomType } from '../vision/types';
import { countCapFor, depthChoiceFor, objectMinutesFor, isDeepService, type DepthChoices } from '../vision/model';
import { askedObjects, taskFor } from '../vision/upsell';
import { DISHES, DISHES_TASK, dishesMinutes } from '../vision/tidying';
import { OBJECT_WORDS, canonicalObject, objectLabel } from './objects';

/**
 * The job as the timer sees it: the rooms the walkthrough filmed, each with
 * what the engine predicted for it, and the paid extras worth timing apart.
 *
 * This is what turns a stopwatch into training data. A segment that only says
 * "kitchen, 46 min" can be compared with every other kitchen; a segment that
 * says "kitchen-1, 46 min, predicted 40" can be compared with *this* kitchen,
 * whose grease and clutter are already inside the 40. That ratio is what the
 * pace model learns from (lib/workers/pace.ts).
 *
 * Predictions are read here, on the server, from the stored analysis — never
 * taken from the phone. A predicted figure the client could set is a ratio
 * the client could set.
 */

export interface JobTask {
  /** Catalogue object, e.g. "oven" — or a counted job, "dishes". */
  taskKey: string;
  /**
   * Whether this job cleans it inside or wipes it — what was predicted. For
   * the dishes it is whether they are in the price at all: 'deep' is a yes
   * from the customer, so the room's prediction contains them; 'surface' is
   * no yes, so it does not, and lib/workers/pace.ts keeps their minutes out
   * of the room's.
   */
  depth: 'surface' | 'deep';
  /** For a sold extra, the same sentence the customer was asked. */
  label: string;
  predictedMinutes: number;
  /** For a counted job, how many pieces the model counted. */
  count?: number;
}

/** The dishes button when nobody said yes to them: it has to say so. */
export const DISHES_UNPRICED = 'Platos (no estaban en el precio)';

export interface JobRoom {
  /** Stable within the job: "kitchen-1", "bathroom-2". */
  key: string;
  type: RoomType;
  label: string;
  /** The engine's minutes for the whole room, extras included. */
  predictedMinutes: number;
  /** Buttons on the timer: the paid extras, and the dishes when the model counted any. */
  extras: JobTask[];
  /**
   * Every object in the room a cleaner can name out loud, extras included —
   * what hands-free mode can time on its own ("microondas", "inodoro").
   * Timing the surface wipe of a microwave tests a constant that today is a
   * guess, exactly as timing the oven inside tests the extra.
   */
  tasks: JobTask[];
}

/** Room labels for the timer, in Spanish like the rest of the crew screens. */
const ROOM_ES: Record<RoomType, string> = {
  kitchen: 'Cocina',
  bathroom: 'Baño',
  bedroom: 'Habitación',
  living_room: 'Sala',
  dining_room: 'Comedor',
  office: 'Oficina',
  laundry: 'Lavadero',
  garage: 'Garaje',
  stairs: 'Escaleras',
  hallway: 'Pasillo',
  patio: 'Patio',
  other: 'Otro espacio',
};

/**
 * Only the objects a customer can be asked about are extras. Those are where
 * the money is in doubt — a yes to the oven adds minutes to someone's bill
 * that today are a hypothesis — and timing them is what tests it. Timing the
 * toaster as well would be eight taps per kitchen, and a timer that asks for
 * eight taps stops being used by the third job.
 */
const EXTRA_OBJECTS = new Set(askedObjects('es'));

/** Keys and labels for the rooms of an analysis, in walkthrough order. */
export function jobRooms(
  analysis: Pick<PropertyAnalysis, 'rooms'> & { depthChoices?: DepthChoices },
  serviceSlug: string,
): JobRoom[] {
  const seen = new Map<string, number>();
  const ofType = new Map<string, number>();
  for (const room of analysis.rooms) ofType.set(room.type, (ofType.get(room.type) ?? 0) + 1);

  return analysis.rooms.map((room) => {
    const n = (seen.get(room.type) ?? 0) + 1;
    seen.set(room.type, n);
    const base = ROOM_ES[room.type] ?? ROOM_ES.other;

    const extras: JobTask[] = [];
    const tasks: JobTask[] = [];
    const named = new Set<string>();
    for (const obj of room.objects) {
      const raw = obj.name.trim().toLowerCase();
      const key = canonicalObject(raw);
      if (named.has(key)) continue;
      const depth =
        depthChoiceFor(raw, room.type, analysis.depthChoices) ??
        depthChoiceFor(key, room.type, analysis.depthChoices) ??
        (isDeepService(serviceSlug) ? 'deep' : 'surface');
      const count = Math.max(1, Math.min(obj.count || 1, countCapFor(key)));
      const predictedMinutes = round1(objectMinutesFor(key, serviceSlug, depth) * count);
      if (predictedMinutes <= 0) continue;

      // A sold extra keeps the customer's sentence as its label, so what was
      // sold and what is timed cannot describe different work.
      const sold = depth === 'deep' && EXTRA_OBJECTS.has(raw) ? taskFor(raw, room.type) : null;
      if (sold) {
        named.add(key);
        const extra: JobTask = { taskKey: key, depth: 'deep', label: sold, predictedMinutes };
        extras.push(extra);
        tasks.push(extra);
        continue;
      }
      const label = OBJECT_WORDS[key] ? objectLabel(key, room.type) : null;
      if (!label) continue;
      named.add(key);
      tasks.push({ taskKey: key, depth, label: depth === 'deep' ? `${label} a fondo` : label, predictedMinutes });
    }

    // The dishes are no catalogue object, but the model counted them piece by
    // piece, so they have a prediction to time against: those pieces at the
    // seconds per piece the price uses. They get a button whether or not the
    // customer said yes — washed anyway, or asked for on the day — because
    // the seconds per piece are a guess either way. The label says which.
    if (room.tidying && room.tidying.dishes > 0) {
      const priced = depthChoiceFor(DISHES, room.type, analysis.depthChoices) === 'deep';
      const dishes: JobTask = {
        taskKey: DISHES,
        depth: priced ? 'deep' : 'surface',
        label: priced ? DISHES_TASK : DISHES_UNPRICED,
        predictedMinutes: round1(dishesMinutes(room.tidying)),
        count: room.tidying.dishes,
      };
      extras.push(dishes);
      tasks.push(dishes);
    }

    return {
      key: `${room.type}-${n}`,
      type: room.type,
      label: (ofType.get(room.type) ?? 0) > 1 ? `${base} ${n}` : base,
      predictedMinutes: round1(room.estimatedMinutes),
      extras,
      tasks,
    };
  });
}

/** The room a key names, or null — a key from the phone is checked, not trusted. */
export function findRoom(rooms: JobRoom[], key: string | undefined): JobRoom | null {
  return rooms.find((r) => r.key === key) ?? null;
}

export interface TimedDishes {
  roomKey: string;
  label: string;
  /** What the model counted in the photo, by DISHES_RULE. */
  pieces: number;
  /** What washing them took, on the timer. */
  seconds: number;
}

/**
 * One job's timed dishes beside what the model counted: seconds per piece is
 * the figure TIDY_SECONDS.dish guesses at. Like every task observation, a
 * room whose dishes are still running or were marked wrong has no time yet.
 */
export function timedDishes(session: Pick<Session, 'segments'>, rooms: JobRoom[]): TimedDishes[] {
  const out: TimedDishes[] = [];
  for (const room of rooms) {
    const pieces = room.tasks.find((t) => t.taskKey === DISHES)?.count;
    if (!pieces) continue;
    const segs = session.segments.filter((g) => g.roomKey === room.key && g.taskKey === DISHES);
    if (segs.length === 0 || segs.some((g) => !g.endedAt || g.excluded)) continue;
    const seconds = segs.reduce((sum, g) => sum + (Date.parse(g.endedAt!) - Date.parse(g.startedAt)) / 1000, 0);
    if (seconds > 0) out.push({ roomKey: room.key, label: room.label, pieces, seconds });
  }
  return out;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
