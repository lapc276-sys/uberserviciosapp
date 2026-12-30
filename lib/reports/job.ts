import { appaLevelFor, type AppaLevel } from '../vision/appa';
import { damageCaution } from '../vision/damage';
import { MATERIALS, WARN_AT_CONFIDENCE } from '../vision/materials';
import { countCapFor, depthChoiceFor, isDeepService, objectMinutesFor, type DepthChoices } from '../vision/model';
import { objectNoun } from '../vision/remarks';
import { spanishLabels, type CrewPlan } from '../vision/plan';
import { quoteSpread } from '../vision/pricing';
import { ASK_DISHES_AT, ASK_PUT_AWAY_AT, DISHES, DISHES_TASK, PUT_AWAY } from '../vision/tidying';
import {
  ROOM_LABELS_ES,
  type PropertyAnalysis,
  type RoomAnalysis,
  type RoomType,
  type SoilDimension,
  type TidyingCounts,
} from '../vision/types';
import { taskFor, type RepairRequest } from '../vision/upsell';
import {
  FREQUENCY_LABELS,
  PET_LABELS,
  PRODUCT_LABELS,
  TIME_LABELS,
  WHEN_LABELS,
  spokenDate,
} from '../capture/conversation';
import { getService } from '../config/services';
import type { JobBrief } from './brief';

/**
 * The job report: what a company — or the person about to do the job — reads
 * to know what the job is before saying yes to it. "Unas 2 h 45; la mayor
 * parte en la cocina, que tiene grasa; el baño está limpio; no se vio pelo."
 *
 * It answers one question, the owner's: is this price fair, and where does
 * the effort go? So it says the hours with the same uncertainty the quote was
 * given, ranks the rooms by work, and says in words what made each one work —
 * the same numbers the minutes came from, never a model's prose.
 *
 * Three things it never shows, on purpose:
 *
 *   Minutes per room. A predicted "40 min" beside the kitchen is a target,
 *   and the job timer exists to measure how long a kitchen really takes.
 *   The rooms are RANKED, which is what "where is the work" needs.
 *
 *   Money. The report is sent to the person doing the job; the price, the
 *   cost and the margin are the company's, and they live in the admin.
 *
 *   Anything the model wrote. Every sentence here is a template filled from
 *   a score, a count or a fixed table, so it cannot describe the people who
 *   live there or praise a kitchen the price calls dirty.
 */

export interface ReportHours {
  /** The engine's estimate, as quoted. */
  minutes: number;
  /**
   * The same, to the nearest five minutes, for the headline. "Unas 2 h 32"
   * claims a precision the band right under it denies.
   */
  about: number;
  /** The same band the price was quoted with, in minutes. */
  low: number;
  high: number;
  /** How many people the job was sized for. */
  people: number;
  /** Each person's share, when there are several. */
  eachMinutes: number;
}

export interface ReportRoom {
  /** As the crew plan names it: "Cocina", "Baño 2". */
  label: string;
  type: RoomType;
  /** APPA level of the dirtiest thing in the room — 1 spotless, 5 neglect. */
  level: AppaLevel['level'];
  /** The level in a word or two: "Limpio", "Sucio". */
  state: string;
  /** Named in the summary as where most of the work is. */
  heaviest: boolean;
  /** The dirt worth naming, dirtiest first. */
  dirt: string[];
  /** The things in the room that take longest, in order, without their minutes. */
  effort?: string;
  /** What has to be moved before anything can be cleaned. */
  clearing?: string;
  /** What the customer said yes to in this room, as the crew's instruction. */
  asked: string[];
  /** What is there but was declined or never asked: not in the hours. */
  notAsked: string[];
  /** Surfaces that change the method, and what must not touch them. */
  care: string[];
  /** Broken before anyone arrived. */
  damage?: string;
}

export interface HouseholdLine {
  label: string;
  value: string;
}

export interface JobReport {
  id: string;
  createdAt: string;
  /** "Limpieza a fondo". */
  service: string;
  city?: string;
  /** The name given in the greeting, when one was. */
  customer?: string;
  /** Made by the stand-in analyzer, not by a model looking at the photos. */
  demo: boolean;
  hours: ReportHours;
  confidence: 'alta' | 'media' | 'baja';
  /** One sentence: where most of the work is. */
  summary: string;
  /** Heaviest first. */
  rooms: ReportRoom[];
  /** What is easy, said as plainly as what is hard. */
  easy: string[];
  /** Asked for in the walkthrough, but the final analysis did not see it: not in the hours. */
  askedUnpriced: string[];
  /** What the customer typed, in their words. */
  request?: string;
  /** Broken things they want to be contacted about. For the company, not the crew. */
  repairs: RepairRequest[];
  /** The closing chat. Never part of the price. */
  household: HouseholdLine[];
  /** The order to do the job in, when the analysis has one. */
  plan?: CrewPlan;
}

/** Everything `buildJobReport` needs from a stored analysis. */
export interface ReportSource {
  id: string;
  serviceSlug: string;
  city: string | null;
  createdAt: string;
  analysis: PropertyAnalysis;
}

// ── Words from numbers ──────────────────────────────────────────────────────

/**
 * What a soil score means, from APPA level 3 up. Below 31 (levels 1–2:
 * "clean at a glance") a dimension is not worth a line: naming the dust in
 * the corners of a clean room is noise that hides the grease next door.
 */
const DIRT_WORDS: Record<SoilDimension, [level3: string, level4: string, level5: string]> = {
  grease: ['Algo de grasa', 'Grasa acumulada', 'Grasa en capas: hay que desengrasar más de una vez'],
  mold: ['Algo de moho', 'Moho visible', 'Moho extendido'],
  stains: ['Algunas manchas', 'Manchas que hay que restregar', 'Manchas incrustadas'],
  dust: ['Polvo visible en superficies y bordes', 'Polvo acumulado', 'Polvo en capas'],
  hair: ['Pelo visible', 'Bastante pelo en suelo y muebles', 'Mucho pelo en suelo y muebles'],
  trash: ['Papeleras casi llenas', 'Basura por sacar', 'Mucha basura por sacar'],
  clutter: ['Algo de desorden', 'El desorden estorba para limpiar', 'Hay que despejar antes de poder limpiar'],
};

/** Order of the lines when two dimensions are equally bad: the slowest work first. */
const DIRT_ORDER: SoilDimension[] = ['grease', 'mold', 'stains', 'dust', 'hair', 'trash', 'clutter'];

const STATE_WORDS: Record<AppaLevel['level'], string> = {
  1: 'Muy limpio',
  2: 'Limpio',
  3: 'Uso normal',
  4: 'Sucio',
  5: 'Muy sucio',
};

/** For "la cocina", "el baño 2" inside a sentence. */
const ARTICLE: Record<RoomType, string> = {
  kitchen: 'la',
  bathroom: 'el',
  bedroom: 'el',
  living_room: 'la',
  dining_room: 'el',
  office: 'la',
  laundry: 'el',
  garage: 'el',
  stairs: 'las',
  hallway: 'el',
  patio: 'el',
  other: '',
};

/** Below this many things on floors and counters, there is nothing to clear. */
const CLEAR_WORTH_SAYING = 5;

/**
 * An object is named as "what takes longest" from this many minutes of its
 * own. Below it, it is a wipe on the way past — naming the light switch next
 * to the oven buries the oven. A hypothesis, like every cut in the engine.
 */
const NAME_OBJECT_FROM_MINUTES = 3;

/** At most this many: three things is a priority, eight is an inventory. */
const MAX_NAMED_OBJECTS = 3;

function level(score: number): AppaLevel['level'] {
  return appaLevelFor(Math.round(Number.isFinite(score) ? score : 0)).level;
}

function inSentence(room: { label: string; type: RoomType }): string {
  const name = room.label.charAt(0).toLowerCase() + room.label.slice(1);
  const article = ARTICLE[room.type];
  return article ? `${article} ${name}` : name;
}

function list(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`;
}

function round5(minutes: number): number {
  return Math.max(5, Math.round(minutes / 5) * 5);
}

/** "2 h 45 min", "3 h", "40 min". */
export function hoursText(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function confidenceWord(confidence: number): JobReport['confidence'] {
  if (confidence >= 0.75) return 'alta';
  if (confidence >= 0.5) return 'media';
  return 'baja';
}

// ── One room ────────────────────────────────────────────────────────────────

function dirtLines(room: RoomAnalysis): string[] {
  return DIRT_ORDER.map((dimension) => ({ dimension, score: Math.round(room.soil?.[dimension] ?? 0) }))
    // With a count, clutter is said as the count (below) — the same socks
    // must not be described twice, just as they are not charged twice.
    .filter(({ dimension }) => !(dimension === 'clutter' && room.tidying))
    .filter(({ score }) => level(score) >= 3)
    .sort((a, b) => level(b.score) - level(a.score))
    .map(({ dimension, score }) => DIRT_WORDS[dimension][level(score) - 3]);
}

/**
 * What the customer said yes to, per object actually in this room.
 *
 * The answers are keyed by room TYPE, so both bathrooms share one; listing a
 * task only where its object was seen keeps "haz el inodoro a fondo" out of a
 * bathroom the analysis found no toilet in — which is also where the minutes
 * were (or were not) charged.
 */
function askedTasks(
  room: RoomAnalysis,
  choices: DepthChoices | undefined,
  deepService: boolean,
): { tasks: string[]; declined: string[]; objects: Set<string> } {
  const tasks: string[] = [];
  const declined: string[] = [];
  const objects = new Set<string>();
  for (const object of room.objects ?? []) {
    const name = String(object?.name ?? '').trim().toLowerCase();
    const depth = name ? depthChoiceFor(name, room.type, choices) : undefined;
    const task = depth ? taskFor(name, room.type) : null;
    if (depth === 'deep') {
      objects.add(name);
      if (task && !tasks.includes(task)) tasks.push(task);
    } else if (depth === 'surface' && deepService && task) {
      // On a deep clean the inside is included by default, so a "no" is the
      // one thing the crew must be told: it is not in the hours.
      const line = `No pidió: ${task.charAt(0).toLowerCase()}${task.slice(1)}`;
      if (!declined.includes(line)) declined.push(line);
    }
  }
  return { tasks, declined, objects };
}

/**
 * "Lo que más tiempo lleva: el horno y la campana." Ranked with exactly the
 * arithmetic the estimator charged them with — depth chosen, count capped,
 * weighted by confidence — and said without a single minute.
 */
function heaviestObjects(room: RoomAnalysis, serviceSlug: string, choices: DepthChoices | undefined): string[] {
  const byNoun = new Map<string, number>();
  for (const object of room.objects ?? []) {
    const key = String(object?.name ?? '').trim().toLowerCase();
    const noun = key ? objectNoun(key, room.type, 'es') : null;
    if (!noun) continue;
    const cost = objectMinutesFor(key, serviceSlug, depthChoiceFor(key, room.type, choices));
    if (!cost) continue;
    const count = Math.max(1, Math.min(object.count || 1, countCapFor(key)));
    const weight = Math.max(0.3, Math.min(object.confidence || 0.5, 1));
    // "fridge" and "refrigerator" are one appliance: one noun, one entry.
    byNoun.set(noun, Math.max(byNoun.get(noun) ?? 0, cost * count * weight));
  }
  return [...byNoun.entries()]
    .filter(([, minutes]) => minutes >= NAME_OBJECT_FROM_MINUTES)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_NAMED_OBJECTS)
    .map(([noun]) => noun);
}

/** The two jobs that are counted instead of seen, as the report names them. */
const COUNTED: Record<string, { task: string; of: (t: TidyingCounts) => number; saidWithoutCount: boolean }> = {
  // An older analysis has no count, and says it in the room itself (tidyingLines).
  [PUT_AWAY]: { task: 'Lleva cada cosa a su sitio', of: (t) => t.elsewhere, saidWithoutCount: true },
  [DISHES]: { task: DISHES_TASK, of: (t) => t.dishes, saidWithoutCount: false },
};

/** "unas 9 piezas", "1 pieza": a count of one is not "about one". */
function about(count: number, one: string, many: string): string {
  return count === 1 ? one : `unas ${count} ${many}`;
}

/**
 * Putting things away and washing dishes. With a "yes", the hours carry every
 * one that was counted, from the first (tidyingMinutes), so the crew reads
 * every one: a job that is in the price and not in the instructions is a job
 * nobody does. Without a "yes" nothing was charged, and a stray cup is not
 * worth a line: only from the amount the walkthrough itself would ask about.
 */
function tidyingLines(room: RoomAnalysis, choices: DepthChoices | undefined) {
  const asked: string[] = [];
  const notAsked: string[] = [];
  const putAway = depthChoiceFor(PUT_AWAY, room.type, choices);
  const dishes = depthChoiceFor(DISHES, room.type, choices);
  const t = room.tidying;

  if (t) {
    if (putAway === 'deep' && t.elsewhere > 0) {
      asked.push(`Lleva cada cosa a su sitio: ${about(t.elsewhere, '1 es de otro cuarto', 'son de otro cuarto')}`);
    } else if (t.elsewhere >= ASK_PUT_AWAY_AT) {
      if (putAway === 'surface')
        notAsked.push(`No pidió llevar las cosas a su sitio: apártalas solo para limpiar (unas ${t.elsewhere} son de otro cuarto)`);
      else if (!putAway) notAsked.push(`Unas ${t.elsewhere} cosas parecen de otro cuarto. No se preguntó: apártalas solo para limpiar`);
    }
    if (dishes === 'deep' && t.dishes > 0) {
      asked.push(`${DISHES_TASK}: ${about(t.dishes, '1 pieza', 'piezas')}`);
    } else if (t.dishes >= ASK_DISHES_AT) {
      if (dishes === 'surface') notAsked.push(`No pidió lavar los platos (hay unas ${t.dishes} piezas)`);
      else if (!dishes) notAsked.push(`Hay unas ${t.dishes} piezas por lavar. No se preguntó y no está en las horas`);
    }
  } else if (putAway === 'deep') {
    // An older walkthrough asked without a count, and promised no minutes.
    asked.push('Ordena lo que está fuera de sitio');
  } else if (putAway === 'surface') {
    notAsked.push('No pidió ordenar: aparta las cosas solo para limpiar');
  }
  return { asked, notAsked };
}

function careLines(room: RoomAnalysis): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const m of room.materials ?? []) {
    const care = MATERIALS[m?.name];
    if (!care || (m.confidence ?? 0) < WARN_AT_CONFIDENCE || seen.has(m.name)) continue;
    seen.add(m.name);
    const label = care.label.charAt(0).toUpperCase() + care.label.slice(1);
    lines.push(`${label}: ${care.care}, ${care.avoidEs}.`);
  }
  return lines;
}

// ── The household ───────────────────────────────────────────────────────────

function householdLines(brief: JobBrief | undefined): HouseholdLine[] {
  const visit = brief?.visit;
  const lines: HouseholdLine[] = [];
  if (!visit && !brief?.lang) return lines;

  if (visit) {
    const day =
      visit.when === 'date' && visit.date
        ? spokenDate(visit.date)
        : visit.when && visit.when !== 'date'
          ? WHEN_LABELS.es[visit.when]
          : undefined;
    const time = visit.timeOfDay && visit.timeOfDay !== 'any' ? TIME_LABELS.es[visit.timeOfDay].toLowerCase() : undefined;
    if (day || time) {
      const value = [day, time].filter(Boolean).join(', ');
      lines.push({ label: 'Cuándo', value: value.charAt(0).toUpperCase() + value.slice(1) });
    }
    if (visit.kids !== undefined) lines.push({ label: 'Niños en casa', value: visit.kids ? 'Sí' : 'No' });
    if (visit.pets) lines.push({ label: 'Mascotas', value: visit.pets === 'none' ? 'No' : PET_LABELS.es[visit.pets] });
    if (visit.frequency) lines.push({ label: 'Cada cuánto se limpia', value: FREQUENCY_LABELS.es[visit.frequency] });
    if (visit.products) {
      lines.push({
        label: 'Productos',
        value: visit.products === 'own' ? 'Los del cliente' : PRODUCT_LABELS.es[visit.products],
      });
    }
    if (visit.tools) {
      lines.push({
        label: 'Aspiradora y trapeador',
        value: visit.tools === 'customer' ? 'Los tiene el cliente' : 'Hay que llevarlos',
      });
    }
  }
  if (brief?.lang) lines.push({ label: 'Habla', value: brief.lang === 'en' ? 'Inglés' : 'Español' });
  return lines;
}

// ── The report ──────────────────────────────────────────────────────────────

export function buildJobReport(source: ReportSource, brief?: JobBrief): JobReport {
  const { analysis } = source;
  const rooms = analysis.rooms ?? [];
  const labels = spanishLabels(rooms);
  const choices = analysis.depthChoices;
  const deepService = isDeepService(source.serviceSlug);

  const minutes = Math.max(0, Math.round(analysis.totalMinutes || 0));
  const spread = quoteSpread(analysis.confidence);
  const people = Math.max(1, Math.round(analysis.recommendedPros || 1));
  const hours: ReportHours = {
    minutes,
    about: round5(minutes),
    low: round5(minutes * (1 - spread)),
    high: round5(minutes * (1 + spread)),
    people,
    eachMinutes: round5(minutes / people),
  };

  const askedObjects = new Map<RoomType, Set<string>>();
  const built = rooms.map((room, index) => {
    const levels = Object.values(room.soil ?? {}).map((s) => level(Number(s)));
    const worst = (levels.length ? Math.max(...levels) : 1) as AppaLevel['level'];
    const { tasks, declined, objects } = askedTasks(room, choices, deepService);
    const seenHere = askedObjects.get(room.type) ?? new Set<string>();
    objects.forEach((o) => seenHere.add(o));
    askedObjects.set(room.type, seenHere);
    const tidy = tidyingLines(room, choices);
    const t = room.tidying;
    const heavy = heaviestObjects(room, source.serviceSlug, choices);

    const report: ReportRoom = {
      label: labels[index],
      type: room.type,
      level: worst,
      state: STATE_WORDS[worst],
      heaviest: false,
      dirt: dirtLines(room),
      effort: heavy.length ? `Lo que más tiempo lleva: ${list(heavy)}` : undefined,
      clearing:
        t && t.toClear >= CLEAR_WORTH_SAYING ? `Unas ${t.toClear} cosas por apartar de suelos y encimeras para poder limpiar` : undefined,
      asked: [...tasks, ...tidy.asked],
      notAsked: [...declined, ...tidy.notAsked],
      care: careLines(room),
      damage: damageCaution(room.damage),
    };
    return { report, minutes: Math.max(0, room.estimatedMinutes || 0), index, heavy };
  });

  // Ranked by work, heaviest first. Ordinal on purpose: see the top of the file.
  const ranked = [...built].sort((a, b) => b.minutes - a.minutes || a.index - b.index);
  const roomTotal = ranked.reduce((sum, r) => sum + r.minutes, 0);
  const summary = summarize(ranked, roomTotal);

  // What was said yes to in the walkthrough but never reached the hours: the
  // final look did not see the object, or counted no dishes, so nothing was
  // charged for it.
  const askedUnpriced: string[] = [];
  for (const [key, depth] of Object.entries(choices ?? {})) {
    if (depth !== 'deep') continue;
    const [type, object] = key.includes(':') ? (key.split(':', 2) as [RoomType, string]) : [undefined, key];
    if (!object) continue;
    const types = type ? [type] : ([...new Set(rooms.map((r) => r.type))] as RoomType[]);
    const counted = COUNTED[object];
    const priced = counted
      ? rooms.some((r) => types.includes(r.type) && (r.tidying ? counted.of(r.tidying) > 0 : counted.saidWithoutCount))
      : types.some((t) => askedObjects.get(t)?.has(object));
    if (priced) continue;
    const task = counted ? counted.task : taskFor(object, type ?? 'other');
    if (!task) continue;
    const where = type ? ROOM_LABELS_ES[type] ?? type : undefined;
    const line = where ? `${task} (${where})` : task;
    if (!askedUnpriced.includes(line)) askedUnpriced.push(line);
  }

  const service = getService(source.serviceSlug);

  return {
    id: source.id,
    createdAt: source.createdAt,
    service: service?.nameEs ?? service?.name ?? source.serviceSlug,
    city: source.city ?? undefined,
    customer: brief?.name,
    demo: analysis.source === 'heuristic',
    hours,
    confidence: confidenceWord(analysis.confidence),
    summary,
    rooms: ranked.map((r) => r.report),
    easy: easyLines(rooms, labels),
    askedUnpriced,
    request: brief?.request,
    repairs: brief?.repairs ?? [],
    household: householdLines(brief),
    plan: analysis.crewPlan?.steps?.length ? untimed(analysis.crewPlan) : undefined,
  };
}

/**
 * The plan without its clock. The order, the products and the warnings are
 * what the plan is for; its minutes per step are per-room predictions by
 * another name, so they are taken out of the data, not just left unrendered.
 * How long a product must sit stays in the step's words — that is chemistry,
 * not a target.
 */
function untimed(plan: CrewPlan): CrewPlan {
  return {
    ...plan,
    steps: plan.steps.map((step) => ({
      ...step,
      minutes: 0,
      startsAt: 0,
      dwellMinutes: step.dwellMinutes ? 0 : undefined,
    })),
    handsOnMinutes: 0,
    overlappedMinutes: 0,
    // Only whether there will be a wait, which the crew should know about.
    idleMinutes: plan.idleMinutes > 0 ? 1 : 0,
  };
}

/**
 * "La mayor parte del trabajo está en la cocina (grasa acumulada) y el baño 2
 * (moho visible)." The fewest rooms that make up half the work, at most two,
 * with the worst thing in each; or, when nothing dominates, that it is spread.
 */
function summarize(ranked: { report: ReportRoom; minutes: number; heavy: string[] }[], total: number): string {
  if (ranked.length === 0) return 'El análisis no encontró cuartos que limpiar.';
  const named = ({ report: r, heavy }: { report: ReportRoom; heavy: string[] }) => {
    // The short form: "grasa en capas", not the instruction after the colon.
    // Then what takes longest in it, then why it has to be cleared.
    const why =
      r.dirt[0]?.split(':')[0] ??
      (heavy.length ? list(heavy.slice(0, 2)) : r.clearing ? 'cosas por apartar' : undefined);
    return why ? `${inSentence(r)} (${why.charAt(0).toLowerCase()}${why.slice(1)})` : inSentence(r);
  };
  if (ranked.length === 1) {
    ranked[0].report.heaviest = true;
    return `Todo el trabajo está en ${named(ranked[0])}.`;
  }

  const share = (n: number) => (total > 0 ? ranked.slice(0, n).reduce((s, r) => s + r.minutes, 0) / total : 0);
  const take = share(1) >= 0.5 ? 1 : share(2) >= 0.5 ? 2 : 0;
  if (take === 0) {
    ranked[0].report.heaviest = true;
    return `El trabajo está bastante repartido; lo que más da es ${named(ranked[0])}.`;
  }
  const top = ranked.slice(0, take);
  top.forEach((r) => (r.report.heaviest = true));
  return `La mayor parte del trabajo está en ${list(top.map(named))}.`;
}

/**
 * What is easy, said as plainly as what is hard. "El baño está limpio" is
 * half of why a price is fair, and it is what the person accepting the job
 * wants to know as much as where the grease is.
 */
function easyLines(rooms: RoomAnalysis[], labels: string[]): string[] {
  const lines: string[] = [];
  const worst = (room: RoomAnalysis) => Math.max(1, ...Object.values(room.soil ?? {}).map((s) => level(Number(s))));
  const max = (pick: RoomAnalysis[], dimension: SoilDimension) =>
    Math.max(0, ...pick.map((r) => Math.round(r.soil?.[dimension] ?? 0)));

  const clean = rooms
    .map((room, i) => ({ room, label: labels[i] }))
    .filter(({ room }) => worst(room) <= 2)
    .map(({ room, label }) => inSentence({ label, type: room.type }));
  // No adjective after the rooms: "la cocina y el baño" would need one that
  // agrees with both, and a report that gets its Spanish wrong reads like a
  // machine guessing — which is the opposite of what it is for.
  if (clean.length === rooms.length && rooms.length > 0) {
    lines.push('Toda la casa se ve limpia a simple vista: solo hace falta mantenimiento.');
  } else if (clean.length) {
    lines.push(`Solo hace falta mantenimiento en ${list(clean)}.`);
  }

  if (rooms.length && max(rooms, 'hair') <= 10) lines.push('No se vio pelo en ningún cuarto.');

  const kitchens = rooms.filter((r) => r.type === 'kitchen');
  if (kitchens.length && max(kitchens, 'grease') <= 30) {
    lines.push(kitchens.length > 1 ? 'Sin grasa acumulada en las cocinas.' : 'Sin grasa acumulada en la cocina.');
  }
  const baths = rooms.filter((r) => r.type === 'bathroom');
  if (baths.length && max(baths, 'mold') <= 10) {
    lines.push(baths.length > 1 ? 'Sin moho en los baños.' : 'Sin moho en el baño.');
  }

  const counted = rooms.filter((r) => r.tidying);
  const uncounted = rooms.filter((r) => !r.tidying);
  const littleToClear =
    counted.every((r) => (r.tidying?.toClear ?? 0) < CLEAR_WORTH_SAYING) && max(uncounted, 'clutter') <= 30;
  if (rooms.length && littleToClear) lines.push('Casi nada por apartar antes de limpiar.');

  return lines;
}
