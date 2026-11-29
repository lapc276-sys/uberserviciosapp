import { SOIL_DIMENSIONS, type PropertyAnalysis, type RoomAnalysis, type SoilDimension, type SoilScores } from './types';
import { appaLevelFor, scoreForLevel, type AppaLevel } from './appa';

/**
 * Blind labelling: the person in the room rates it before seeing the model.
 *
 * The pilot used to open the correction screen with every slider already at
 * the model's number and "(AI: 60)" beside it. A person who is shown 60 and
 * asked whether it is right says "about right" far more often than a person
 * asked how greasy the stove is — so the corrections measured agreement with
 * the model, and a model trained on them would learn to agree with itself.
 *
 * So: five APPA levels, chosen with the model's numbers off screen; then the
 * comparison. What was chosen before the reveal is the label. Nothing chosen
 * afterwards replaces it, because afterwards the person has seen the answer.
 *
 * Levels rather than 0–100 because a person cannot tell 55 from 60 and two
 * people will not agree on it; they can tell "visible dust on surfaces" from
 * "built up in layers", which is what the levels are written as.
 *
 * Shared by the pilot screen and the route that stores the sample, so the
 * score a level stands for cannot differ between what was shown and what
 * was saved.
 */

export const LABEL_PROTOCOL = 'blind-appa-v1' as const;

export type Level = AppaLevel['level'];
export const LEVELS: readonly Level[] = [1, 2, 3, 4, 5];
export type RoomLevels = Partial<Record<SoilDimension, Level>>;
export type CompleteLevels = Record<SoilDimension, Level>;

export function levelOf(score: number): Level {
  return appaLevelFor(score).level;
}

/**
 * A spoken number, as a level.
 *
 * The screen shows levels 1–5, so "grasa tres" means level 3, not a score of
 * 3; the old way of speaking ("grasa ochenta") still works, as the level 80
 * falls in. Zero is "nothing", which is level 1.
 */
export function levelFromSpoken(value: number): Level {
  if (value >= 1 && value <= 5 && Number.isInteger(value)) return value as Level;
  return levelOf(value);
}

/**
 * The 0–100 score a chosen level stands for.
 *
 * When the person and the model chose the same level, the model's own number
 * is kept: inside a level the person asserted nothing finer, and replacing 62
 * with the midpoint 68 would record a correction nobody made. When they
 * differ, the level's midpoint — which falls in the level, so the level can
 * always be read back from the score.
 */
export function scoreFromLevel(level: Level, modelScore?: number): number {
  if (modelScore !== undefined && Number.isFinite(modelScore) && levelOf(modelScore) === level) return modelScore;
  return scoreForLevel(level);
}

export function soilFromLevels(levels: CompleteLevels, modelSoil?: Partial<SoilScores>): SoilScores {
  const out = {} as SoilScores;
  for (const dim of SOIL_DIMENSIONS) out[dim] = scoreFromLevel(levels[dim], modelSoil?.[dim]);
  return out;
}

export function isComplete(levels: RoomLevels | undefined): levels is CompleteLevels {
  return Boolean(levels) && SOIL_DIMENSIONS.every((d) => levels![d] !== undefined);
}

export function ratedCount(levels: RoomLevels | undefined): number {
  return SOIL_DIMENSIONS.filter((d) => levels?.[d] !== undefined).length;
}

/**
 * Pairs each corrected room with the model's room it corrects.
 *
 * By `aiIndex` when the pilot recorded it: removing the model's phantom
 * bedroom used to shift every later room down one, and the person's bathroom
 * was then compared with the model's kitchen. Samples saved before `aiIndex`
 * existed fall back to position, which is all they have.
 */
export function pairRooms<P extends { soil: SoilScores }, C extends { soil: SoilScores; aiIndex?: number | null }>(
  predicted: P[],
  corrected: C[],
): { model: P; person: C; index: number }[] {
  const explicit = corrected.some((r) => r && 'aiIndex' in r);
  if (!explicit) {
    return corrected.slice(0, predicted.length).map((person, index) => ({ model: predicted[index], person, index }));
  }
  return corrected.flatMap((person, index) => {
    const at = person?.aiIndex;
    return typeof at === 'number' && predicted[at] ? [{ model: predicted[at], person, index }] : [];
  });
}

export interface Agreement {
  /** Ratings compared: rooms both saw, times seven dimensions. */
  rated: number;
  /** Same level. */
  exact: number;
  /** At most one level apart — the tolerance APPA inspections are usually held to. */
  withinOne: number;
  /** Mean of (model level − person level) per dimension. Positive: the model rates it dirtier. */
  bias: Record<SoilDimension, number>;
  /** The dimensions furthest apart on average, worst first; only ones at least half a level off. */
  worst: SoilDimension[];
}

export function agreement(pairs: { model: Partial<SoilScores>; person: CompleteLevels }[]): Agreement {
  const sums = Object.fromEntries(SOIL_DIMENSIONS.map((d) => [d, 0])) as Record<SoilDimension, number>;
  let exact = 0;
  let withinOne = 0;
  for (const { model, person } of pairs) {
    for (const dim of SOIL_DIMENSIONS) {
      const diff = levelOf(model[dim] ?? 0) - person[dim];
      sums[dim] += diff;
      if (diff === 0) exact += 1;
      if (Math.abs(diff) <= 1) withinOne += 1;
    }
  }
  const n = pairs.length;
  const bias = Object.fromEntries(
    SOIL_DIMENSIONS.map((d) => [d, n ? Number((sums[d] / n).toFixed(2)) : 0]),
  ) as Record<SoilDimension, number>;
  const worst = [...SOIL_DIMENSIONS]
    .filter((d) => Math.abs(bias[d]) >= 0.5)
    .sort((a, b) => Math.abs(bias[b]) - Math.abs(bias[a]))
    .slice(0, 3);
  return { rated: n * SOIL_DIMENSIONS.length, exact, withinOne, bias, worst };
}

/** Stored with the sample. Everything a later reader needs to trust — or discount — the label. */
export interface LabelingRecord {
  protocol: typeof LABEL_PROTOCOL;
  /** The levels as chosen before the reveal, one entry per corrected room, in order. */
  levels: CompleteLevels[];
  /**
   * Whether the model's scores were on screen before the levels were chosen.
   * Always false under this protocol; stored so a sample from another
   * protocol can never be read as a blind one.
   */
  modelShownFirst: false;
  /** When the rating screen opened, and when the person asked to see the model. */
  startedAt: string;
  revealedAt: string;
  /** Levels set by voice rather than by tapping. */
  byVoice: number;
  /** What the person changed in the model's list of rooms. */
  roomsRemoved: number;
  roomsAdded: number;
  roomsRetyped: number;
  /** Computed by the server from the stored prediction, not taken from the phone. */
  agreement: Agreement;
}

/** Changes to the list of rooms, read from the corrected rooms rather than counted as they happen. */
export function roomChanges(
  predicted: Pick<RoomAnalysis, 'type'>[],
  corrected: Pick<RoomAnalysis, 'type' | 'aiIndex'>[],
): { roomsRemoved: number; roomsAdded: number; roomsRetyped: number } {
  const kept = corrected.filter((r) => typeof r.aiIndex === 'number' && predicted[r.aiIndex]);
  return {
    roomsRemoved: predicted.length - new Set(kept.map((r) => r.aiIndex)).size,
    roomsAdded: corrected.filter((r) => typeof r.aiIndex !== 'number').length,
    roomsRetyped: kept.filter((r) => predicted[r.aiIndex as number].type !== r.type).length,
  };
}

/**
 * Turns what the screen sent into the stored label: the soil of each
 * corrected room is derived here from its levels, and the agreement from the
 * stored prediction. The phone says which level; it does not get to say
 * which score that is, or how well it agreed.
 */
export function applyBlindLabel(
  predicted: Pick<PropertyAnalysis, 'rooms'>,
  corrected: PropertyAnalysis,
  input: { levels: CompleteLevels[]; startedAt: string; revealedAt: string; byVoice: number },
): { corrected: PropertyAnalysis; labeling: LabelingRecord } | { error: string } {
  if (input.levels.length !== corrected.rooms.length) return { error: 'Every room needs its levels.' };
  if (!input.levels.every((l) => isComplete(l))) return { error: 'Every room needs all of its levels.' };
  if (Date.parse(input.revealedAt) < Date.parse(input.startedAt)) return { error: 'Revealed before rating started.' };

  const rooms = corrected.rooms.map((room, i) => {
    const at = room.aiIndex;
    const model = typeof at === 'number' ? predicted.rooms[at] : undefined;
    return { ...room, soil: soilFromLevels(input.levels[i], model?.soil) };
  });
  return {
    corrected: { ...corrected, rooms },
    labeling: {
      protocol: LABEL_PROTOCOL,
      levels: input.levels,
      modelShownFirst: false,
      startedAt: input.startedAt,
      revealedAt: input.revealedAt,
      byVoice: input.byVoice,
      ...roomChanges(predicted.rooms, rooms),
      agreement: agreement(
        pairRooms(predicted.rooms, rooms).map(({ model, index }) => ({ model: model.soil, person: input.levels[index] })),
      ),
    },
  };
}
