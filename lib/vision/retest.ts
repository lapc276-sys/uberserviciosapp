import { SOIL_DIMENSIONS, type PropertyAnalysis, type SoilDimension } from './types';
import { levelOf } from './labeling';

/**
 * Two questions about the vision model that no single quote can answer.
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
 * Neither says whether the answer is RIGHT. Only the golden set does that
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

  const summaries = active.map((c) => summarizeCondition(c.name, results.filter((r) => r.condition === c.name)));
  const base = summaries.find((s) => s.condition === 'base');
  const comparisons = base ? summaries.filter((s) => s !== base).map((s) => compareToBase(base, s)) : [];

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    frames: plan.frames.length,
    runs: plan.runs,
    conditions: active,
    skipped,
    summaries,
    comparisons,
    verdict: verdict(summaries, comparisons),
    results,
  };
}
