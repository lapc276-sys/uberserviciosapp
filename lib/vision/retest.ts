import { EMPTY_SOIL, SOIL_DIMENSIONS, type PropertyAnalysis, type RawRoomObservation, type SoilDimension } from './types';
import { levelOf } from './labeling';
import { tagLabel } from './tags';

/**
 * Three questions about the vision model that no single quote can answer.
 *
 * Repetition: send the same frames, with the same words and settings, several
 * times. A model that says grease level 4 on Monday and level 2 on Tuesday
 * for the same photos is not measuring the kitchen, and every price built on
 * it inherits the wobble.
 *
 * Resolution: send the same frames worse — smaller, or through the
 * provider's high-detail processing instead of the low one production uses.
 * If a 256px frame gets the same answer as a 512px one, resolution is not
 * what limits the model and paying for more pixels buys nothing. If it does
 * not, it is, and capturing above 512 is worth building.
 *
 * Another model: send the same frames to a second one. A model is replaced
 * because its maker retires it, not because homes changed, and the minutes
 * move with it — 25 to 40 % more from GPT-4o to Terra. What matters then is where the
 * difference comes from: things one of them does not see are a different fact
 * from the same things scored dirtier.
 *
 * None of them says whether the answer is RIGHT. Only the golden set does that
 * (docs/ANOTACION.md): a model can be perfectly stable and consistently wrong.
 * These are the cheap tests that come first, because an unstable answer makes
 * every comparison with a human meaningless.
 *
 * Pure: the script (scripts/vision-retest.ts) brings the frames, the model and
 * the resizing, so this can be tested without either.
 */

export interface Condition {
  name: string;
  detail: 'low' | 'high';
  /** Long edge to shrink every frame to. Never enlarges. Absent: the frames as captured. */
  edge?: number;
  /** Another model to ask instead of the app's. */
  model?: string;
}

export const CONDITIONS: Record<string, Condition> = {
  base: { name: 'base', detail: 'low' },
  'high-detail': { name: 'high-detail', detail: 'high' },
  'edge-384': { name: 'edge-384', detail: 'low', edge: 384 },
  'edge-256': { name: 'edge-256', detail: 'low', edge: 256 },
};

export interface RunResult {
  condition: string;
  run: number;
  analysis: PropertyAnalysis | null;
  error?: string;
}

export interface Spread {
  n: number;
  mean: number;
  sd: number;
  min: number;
  max: number;
}

export function spread(values: number[]): Spread {
  const n = values.length;
  if (n === 0) return { n: 0, mean: 0, sd: 0, min: 0, max: 0 };
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const sd = n > 1 ? Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1)) : 0;
  return {
    n,
    mean: Number(mean.toFixed(2)),
    sd: Number(sd.toFixed(2)),
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

function mode(values: number[]): number {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 0;
}

export interface DimensionStability {
  scores: Spread;
  /** The APPA level of each run, in run order. */
  levels: number[];
  /** How many different levels the runs landed on. 1 is stable. */
  distinctLevels: number;
  /** The level most runs chose. */
  modal: number;
}

export interface RoomStability {
  /** "Kitchen", "Bedroom 2" — rooms are matched across runs by the label the estimator gives them. */
  label: string;
  /** Runs that reported this room at all. */
  seenIn: number;
  dimensions: Record<SoilDimension, DimensionStability>;
  objects: { name: string; seenIn: number; counts: number[] }[];
}

export interface ConditionSummary {
  condition: string;
  runs: number;
  failed: number;
  minutes: Spread;
  /** (max − min) / mean: how far apart two identical requests landed. */
  minutesRangePct: number;
  roomCounts: number[];
  rooms: RoomStability[];
  /** Share of (room, dimension) cells where every run chose the same level. */
  stableCellsPct: number;
}

export function summarizeCondition(condition: string, runs: RunResult[]): ConditionSummary {
  const ok = runs.filter((r): r is RunResult & { analysis: PropertyAnalysis } => r.analysis !== null && r.analysis.rooms.length > 0);
  const minutes = spread(ok.map((r) => r.analysis.totalMinutes));

  const labels: string[] = [];
  for (const r of ok) for (const room of r.analysis.rooms) if (!labels.includes(room.label)) labels.push(room.label);

  const rooms: RoomStability[] = labels.map((label) => {
    const seen = ok.map((r) => r.analysis.rooms.find((x) => x.label === label)).filter((x) => x !== undefined);
    const dimensions = Object.fromEntries(
      SOIL_DIMENSIONS.map((dim) => {
        const scores = seen.map((room) => room.soil[dim] ?? 0);
        const levels = scores.map(levelOf);
        return [
          dim,
          { scores: spread(scores), levels, distinctLevels: new Set(levels).size, modal: mode(levels) },
        ];
      }),
    ) as Record<SoilDimension, DimensionStability>;
    const names = [...new Set(seen.flatMap((room) => room.objects.map((o) => o.name)))].sort();
    const objects = names.map((name) => {
      const counts = seen.map((room) => room.objects.find((o) => o.name === name)?.count ?? 0);
      return { name, seenIn: counts.filter((c) => c > 0).length, counts };
    });
    return { label, seenIn: seen.length, dimensions, objects };
  });

  const cells = rooms.flatMap((room) => SOIL_DIMENSIONS.map((d) => room.dimensions[d]));
  const stable = cells.filter((c) => c.distinctLevels <= 1).length;

  return {
    condition,
    runs: runs.length,
    failed: runs.length - ok.length,
    minutes,
    minutesRangePct: minutes.mean > 0 ? Math.round(((minutes.max - minutes.min) / minutes.mean) * 100) : 0,
    roomCounts: ok.map((r) => r.analysis.rooms.length),
    rooms,
    stableCellsPct: cells.length ? Math.round((stable / cells.length) * 100) : 0,
  };
}

export interface Comparison {
  condition: string;
  /** Mean minutes against the base condition's mean, as a percentage. */
  minutesShiftPct: number;
  /** The shift in units of the base's own run-to-run spread: under ~2 is inside the noise. */
  minutesShiftInBaseSd: number | null;
  /** Share of (room, dimension) cells whose modal level matches the base's. */
  levelAgreementPct: number;
  /** Rooms the base found that this condition never reported. */
  roomsMissing: string[];
}

export function compareToBase(base: ConditionSummary, other: ConditionSummary): Comparison {
  const shared = base.rooms.filter((r) => other.rooms.some((o) => o.label === r.label));
  let cells = 0;
  let same = 0;
  for (const room of shared) {
    const theirs = other.rooms.find((o) => o.label === room.label)!;
    for (const dim of SOIL_DIMENSIONS) {
      cells += 1;
      if (room.dimensions[dim].modal === theirs.dimensions[dim].modal) same += 1;
    }
  }
  const shift = other.minutes.mean - base.minutes.mean;
  return {
    condition: other.condition,
    minutesShiftPct: base.minutes.mean > 0 ? Math.round((shift / base.minutes.mean) * 100) : 0,
    minutesShiftInBaseSd: base.minutes.sd > 0 ? Number((Math.abs(shift) / base.minutes.sd).toFixed(1)) : null,
    levelAgreementPct: cells ? Math.round((same / cells) * 100) : 0,
    roomsMissing: base.rooms.filter((r) => !other.rooms.some((o) => o.label === r.label)).map((r) => r.label),
  };
}

export const CAUSES = ['base', 'soil', 'objects', 'materials', 'tidying'] as const;
export type Cause = (typeof CAUSES)[number];
const CAUSE_WORDS: Record<Cause, string> = {
  base: 'cuartos',
  soil: 'suciedad',
  objects: 'objetos',
  materials: 'materiales',
  tidying: 'recoger y platos',
};

/**
 * What a set of rooms' minutes are made of. The estimator is asked again with
 * one part added at a time, so no formula is repeated here and the parts
 * always add up to exactly what it charges.
 */
export function minutesByCause(
  rooms: RawRoomObservation[],
  price: (rooms: RawRoomObservation[]) => number,
): Record<Cause, number> {
  const nothingCounted = { toClear: 0, elsewhere: 0, dishes: 0 };
  let built: RawRoomObservation[] = rooms.map((r) => ({
    ...r,
    soil: EMPTY_SOIL,
    objects: [],
    materials: [],
    // A room that was not counted has its clutter priced from the score.
    tidying: r.tidying && nothingCounted,
  }));
  let before = price(built);
  const out = { base: before } as Record<Cause, number>;
  for (const part of ['soil', 'objects', 'materials', 'tidying'] as const) {
    built = built.map((r, i) => ({ ...r, [part]: rooms[i][part] }));
    const now = price(built);
    out[part] = now - before;
    before = now;
  }
  return out;
}

export interface ModelGap {
  model: string;
  minutes: { base: number; other: number };
  /** Other − base, in minutes, for each cause. They add up to the difference. */
  causes: Record<Cause, number>;
  /** Priced things one saw in at least half its runs and the other never did. */
  onlyBase: string[];
  onlyOther: string[];
  dishes: { base: number; other: number };
  seconds: { base: number; other: number };
}

/** The same frames through two models: how far apart, and why. */
export function compareModels(
  model: string,
  base: RunResult[],
  other: RunResult[],
  price: (rooms: RawRoomObservation[]) => number,
): ModelGap | null {
  const read = (runs: RunResult[]) => {
    const ok = runs.flatMap((r) => (r.analysis?.rooms.length ? [r.analysis] : []));
    // What the model said, before the estimator raised any score.
    const rooms = ok.map((a) => a.observations ?? a.rooms);
    const mean = (values: number[]) => (values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0);
    const causes = rooms.map((r) => minutesByCause(r, price));
    const seen = new Map<string, number>();
    for (const run of rooms) {
      const labels = new Set(run.flatMap((r) => r.objects.map((o) => tagLabel(o.name.trim().toLowerCase(), r.type, 'es'))));
      for (const label of labels) if (label) seen.set(label, (seen.get(label) ?? 0) + 1 / rooms.length);
    }
    return {
      runs: ok.length,
      minutes: Math.round(mean(ok.map((a) => a.totalMinutes))),
      causes: Object.fromEntries(CAUSES.map((c) => [c, mean(causes.map((x) => x[c]))])) as Record<Cause, number>,
      seen,
      dishes: Math.round(mean(rooms.map((run) => run.reduce((s, r) => s + (r.tidying?.dishes ?? 0), 0)))),
      seconds: Number(mean(ok.map((a) => (a.provenance?.latencyMs ?? 0) / 1000)).toFixed(1)),
    };
  };
  const a = read(base);
  const b = read(other);
  if (!a.runs || !b.runs) return null;
  const only = (mine: Map<string, number>, theirs: Map<string, number>) =>
    [...mine].filter(([label, share]) => share >= 0.5 && !theirs.has(label)).map(([label]) => label).sort();
  return {
    model,
    minutes: { base: a.minutes, other: b.minutes },
    causes: Object.fromEntries(CAUSES.map((c) => [c, Math.round(b.causes[c] - a.causes[c])])) as Record<Cause, number>,
    onlyBase: only(a.seen, b.seen),
    onlyOther: only(b.seen, a.seen),
    dishes: { base: a.dishes, other: b.dishes },
    seconds: { base: a.seconds, other: b.seconds },
  };
}

const signed = (n: number) => (n > 0 ? `+${n}` : String(n).replace('-', '−'));

/** The comparison in plain Spanish. It never says which one is right. */
export function modelVerdict(gap: ModelGap): string[] {
  const { base, other } = gap.minutes;
  const why = CAUSES.filter((c) => gap.causes[c] !== 0)
    .sort((x, y) => Math.abs(gap.causes[y]) - Math.abs(gap.causes[x]))
    .map((c) => `${CAUSE_WORDS[c]} ${signed(gap.causes[c])}`);
  return [
    `${gap.model}: ${other} min; el modelo de la app: ${base} min (${signed(base ? Math.round(((other - base) / base) * 100) : 0)} %).` +
      (why.length ? ` De dónde sale la diferencia, en minutos: ${why.join(', ')}.` : ''),
    `Platos por lavar: ${gap.dishes.other} frente a ${gap.dishes.base}. Segundos por análisis: ${gap.seconds.other} frente a ${gap.seconds.base}.`,
    ...(gap.onlyBase.length ? [`Solo los vio el modelo de la app: ${gap.onlyBase.join(', ')}.`] : []),
    ...(gap.onlyOther.length ? [`Solo los vio ${gap.model}: ${gap.onlyOther.join(', ')}.`] : []),
    'Cuál acierta lo dicen las fotos (¿está de verdad cada cosa?) y el reloj, no esta prueba.',
  ];
}

/**
 * Where "stable" ends. Hypotheses with names, like every other cut in this
 * engine: a 10% swing in minutes on identical input is roughly the error a
 * customer notices on a repeat booking, and one level in ten cells is the
 * tolerance an APPA inspection allows a human.
 */
export const STABLE_MINUTES_RANGE_PCT = 10;
export const STABLE_CELLS_PCT = 90;
export const SAME_ANSWER_AGREEMENT_PCT = 90;

/** Plain-language reading of the numbers, in Spanish, for the founder and whoever helps with this. */
export function verdict(summaries: ConditionSummary[], comparisons: Comparison[]): string[] {
  const lines: string[] = [];
  const base = summaries.find((s) => s.condition === 'base');
  if (base && base.runs - base.failed >= 2) {
    if (base.minutesRangePct <= STABLE_MINUTES_RANGE_PCT && base.stableCellsPct >= STABLE_CELLS_PCT) {
      lines.push(
        `Repetición: estable. Las mismas fotos dieron minutos dentro de ±${base.minutesRangePct / 2}% y el mismo nivel en el ${base.stableCellsPct}% de las casillas.`,
      );
    } else {
      lines.push(
        `Repetición: INESTABLE. Las mismas fotos dieron entre ${base.minutes.min} y ${base.minutes.max} min, y el mismo nivel solo en el ${base.stableCellsPct}% de las casillas. Antes de comparar con personas, esto hay que bajarlo (fijar el modelo, probar seed, o promediar varias llamadas).`,
      );
    }
  } else if (base) {
    lines.push('Repetición: hacen falta al menos dos corridas buenas de la condición base.');
  }

  for (const c of comparisons) {
    const inNoise = c.minutesShiftInBaseSd !== null && c.minutesShiftInBaseSd < 2;
    const same = c.levelAgreementPct >= SAME_ANSWER_AGREEMENT_PCT && (inNoise || Math.abs(c.minutesShiftPct) <= STABLE_MINUTES_RANGE_PCT);
    const missing = c.roomsMissing.length ? ` Le faltaron: ${c.roomsMissing.join(', ')}.` : '';
    if (c.condition === 'high-detail') {
      lines.push(
        same
          ? `Detalle alto: misma respuesta (${c.levelAgreementPct}% de niveles iguales, ${c.minutesShiftPct}% en minutos). Con estas fotos no compensa pagarlo.${missing}`
          : `Detalle alto: respuesta DISTINTA (${c.levelAgreementPct}% de niveles iguales, ${c.minutesShiftPct}% en minutos). Si es mejor o peor lo dice el set de oro, no esta prueba.${missing}`,
      );
    } else {
      lines.push(
        same
          ? `${c.condition}: con menos píxeles, la misma respuesta (${c.levelAgreementPct}% de niveles iguales). La resolución no parece ser el límite.${missing}`
          : `${c.condition}: con menos píxeles la respuesta cambia (${c.levelAgreementPct}% de niveles iguales, ${c.minutesShiftPct}% en minutos). La resolución importa: capturar por encima de 512 px probablemente también.${missing}`,
      );
    }
  }
  return lines;
}

export interface RetestPlan {
  conditions: Condition[];
  runs: number;
  frames: string[];
  captions?: string[];
}

export interface RetestReport {
  startedAt: string;
  finishedAt: string;
  frames: number;
  runs: number;
  conditions: Condition[];
  skipped: { condition: string; reason: string }[];
  summaries: ConditionSummary[];
  comparisons: Comparison[];
  /** One per condition that asked another model. */
  models: ModelGap[];
  verdict: string[];
  /** Every run, with its analysis — so the report can be re-read without spending again. */
  results: RunResult[];
}

/**
 * Runs the plan one call at a time — the provider rate-limits, and a test of
 * stability should not also be a test of concurrency.
 */
export async function runRetest(
  plan: RetestPlan,
  deps: {
    analyze: (frames: string[], condition: Condition) => Promise<PropertyAnalysis | null>;
    /** Shrinks a frame's long edge to `edge`; returns null when it is already that small or smaller. */
    resize: (frame: string, edge: number) => string | null;
    /** The minutes for these rooms, with the job's own service and answers: only to compare models. */
    price?: (rooms: RawRoomObservation[]) => number;
    onProgress?: (done: number, total: number, condition: string) => void;
  },
): Promise<RetestReport> {
  const startedAt = new Date().toISOString();
  const skipped: RetestReport['skipped'] = [];
  const results: RunResult[] = [];
  const active: Condition[] = [];
  const prepared = new Map<string, string[]>();

  for (const condition of plan.conditions) {
    if (!condition.edge) {
      prepared.set(condition.name, plan.frames);
      active.push(condition);
      continue;
    }
    const shrunk = plan.frames.map((f) => deps.resize(f, condition.edge as number));
    if (shrunk.every((f) => f === null)) {
      skipped.push({ condition: condition.name, reason: `every frame is already ${condition.edge}px or smaller` });
      continue;
    }
    prepared.set(condition.name, shrunk.map((f, i) => f ?? plan.frames[i]));
    active.push(condition);
  }

  const total = active.length * plan.runs;
  let done = 0;
  for (const condition of active) {
    for (let run = 1; run <= plan.runs; run++) {
      try {
        const analysis = await deps.analyze(prepared.get(condition.name) as string[], condition);
        results.push({ condition: condition.name, run, analysis });
      } catch (err) {
        results.push({ condition: condition.name, run, analysis: null, error: err instanceof Error ? err.message : String(err) });
      }
      done += 1;
      deps.onProgress?.(done, total, condition.name);
    }
  }

  const of = (c: Condition) => results.filter((r) => r.condition === c.name);
  const summaries = active.map((c) => summarizeCondition(c.name, of(c)));
  const base = summaries.find((s) => s.condition === 'base');
  const comparisons = base ? summaries.filter((s) => s !== base).map((s) => compareToBase(base, s)) : [];
  const { price } = deps;
  const models = price
    ? active.flatMap((c) => (c.model ? (compareModels(c.model, results.filter((r) => r.condition === 'base'), of(c), price) ?? []) : []))
    : [];
  const other = new Set(active.filter((c) => c.model).map((c) => c.name));

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    frames: plan.frames.length,
    runs: plan.runs,
    conditions: active,
    skipped,
    summaries,
    comparisons,
    models,
    verdict: [...verdict(summaries, comparisons.filter((c) => !other.has(c.condition))), ...models.flatMap(modelVerdict)],
    results,
  };
}
