import {
  ROOM_LABELS,
  EMPTY_SOIL,
  type AnalysisProvenance,
  type PropertyAnalysis,
  type RawRoomObservation,
  type RoomAnalysis,
  type SoilScores,
  type SoilDimension,
  type ConditionLevel,
  type ProductPreference,
} from './types';
import { planSupplies } from './supplies';
import { knownMaterials, materialMinutes, materialNote } from './materials';
import { tidyingMinutes } from './tidying';
import { buildCrewPlan } from './plan';
import {
  ROOM_BASE_MINUTES,
  objectMinutesFor,
  depthChoiceFor,
  type DepthChoices,
  HOUSEHOLD_SIGNALS,
  countCapFor,
  MAX_OBJECT_MINUTES_MULTIPLE,
  MINUTES_PER_PRO,
  SERVICE_TIME_MULTIPLIER,
  soilWeightsFor,
  soilIndex,
  conditionFromIndex,
} from './model';

/**
 * Turns raw model observations into a costed plan.
 *
 * Time is computed here, never by the vision model: models are good at "how
 * dirty is this" and bad at "how many minutes does that take". Keeping the
 * arithmetic in code makes it auditable and calibratable.
 */

function clampScore(n: unknown): number {
  const value = typeof n === 'number' && Number.isFinite(n) ? n : 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeSoil(soil: Partial<SoilScores> | undefined): SoilScores {
  const out = { ...EMPTY_SOIL };
  for (const key of Object.keys(EMPTY_SOIL) as SoilDimension[]) {
    out[key] = clampScore(soil?.[key]);
  }
  return out;
}

/**
 * Raises soil floors where the objects predict work the frames didn't show.
 *
 * Applied before minutes are computed, so a signal flows through the normal
 * weighting rather than being bolted on as a surcharge — pet hair in a bedroom
 * costs what pet hair in a bedroom costs. Returns the labels it fired so the
 * pro sees why the number moved.
 */
function applyHouseholdSignals(
  soil: SoilScores,
  objects: RawRoomObservation['objects'],
): { soil: SoilScores; fired: string[] } {
  if (objects.length === 0) return { soil, fired: [] };

  const names = new Set(objects.map((o) => o.name.trim().toLowerCase()));
  const out = { ...soil };
  const fired: string[] = [];

  for (const signal of HOUSEHOLD_SIGNALS) {
    if (!signal.match.some((m) => names.has(m))) continue;
    // Only ever raises. A room already scored above the floor was observed
    // properly, and overwriting that would double-count the same evidence.
    if (out[signal.dimension] >= signal.floor) continue;
    out[signal.dimension] = signal.floor;
    fired.push(signal.label);
  }

  return { soil: out, fired };
}

/**
 * Splits a room's minutes into the part a service multiplier may scale and the
 * part it may not.
 *
 * A deep clean does not make a floor take 45% longer; it adds the inside of an
 * oven. Base and soil scale with how thoroughly you work a surface, so the
 * multiplier applies. Object time is already chosen per service, so scaling it
 * again charges the same depth twice — which is exactly what the old code did.
 */
function roomMinutes(
  room: RawRoomObservation,
  soil: SoilScores,
  baseOverrides: Partial<Record<RawRoomObservation['type'], number>>,
  serviceSlug: string,
  depthChoices?: DepthChoices,
): { scalable: number; objectMinutes: number; materialMinutes: number; tidyMinutes: number } {
  const base = baseOverrides[room.type] ?? ROOM_BASE_MINUTES[room.type] ?? ROOM_BASE_MINUTES.other;
  const weights = soilWeightsFor(room.type);

  // When the room was counted, clutter is priced from the count below and
  // must leave the soil sum here — otherwise the same forty socks are charged
  // once as a score and again as items. The score still exists for the
  // condition label and the questions; it just stops being minutes. A room
  // that was not counted keeps the old behaviour exactly.
  const counted = Boolean(room.tidying);

  // Soil contributes its weighted minutes scaled by severity.
  const soilMinutes = (Object.keys(weights) as SoilDimension[]).reduce(
    (sum, key) => (counted && key === 'clutter' ? sum : sum + (soil[key] / 100) * weights[key]),
    0,
  );

  // Objects add fixed handling time, discounted by detection confidence so a
  // shaky guess can't inflate the bill. The per-object cost already depends on
  // the service — wiping a fridge front or clearing its shelves — so it is
  // returned separately and deliberately NOT scaled by the service multiplier
  // again below.
  const objectMinutes = room.objects.reduce((sum, obj) => {
    const key = obj.name.trim().toLowerCase();
    const cost = objectMinutesFor(key, serviceSlug, depthChoiceFor(key, room.type, depthChoices));
    if (!cost) return sum;
    const count = Math.max(1, Math.min(obj.count || 1, countCapFor(key)));
    const weight = Math.max(0.3, Math.min(obj.confidence || 0.5, 1));
    return sum + cost * count * weight;
  }, 0);

  // A long catalogue lets a model inventory thirty things in one kitchen, and
  // thirty half-minute items quietly become fifteen minutes nobody will spend
  // — wiping around a toaster is already inside the countertop time.
  const cappedObjects = Math.min(objectMinutes, base * MAX_OBJECT_MINUTES_MULTIPLE);

  // Surfaces that need their own product and a slower hand. Kept apart from
  // the object total so the cap above cannot swallow them, and returned
  // separately for the same reason objects are: care for marble is the same
  // extra pass on a maintenance clean as on a deep one, so the service
  // multiplier must not scale it.
  return {
    scalable: base + soilMinutes,
    objectMinutes: cappedObjects,
    materialMinutes: materialMinutes(room.materials),
    // Picking up forty socks is the same forty bends on a maintenance clean as
    // on a deep one, so like objects and materials this is kept out of the
    // service multiplier. Kept out of the object cap too: that cap exists
    // because wiping round a toaster is already inside countertop time, and
    // carrying the laundry to the bedroom is inside nothing.
    tidyMinutes: tidyingMinutes(room.tidying, room.type, depthChoices).total,
  };
}

/** Labels repeated room types as "Bedroom 2", "Bathroom 3", etc. */
function labelRooms(rooms: RawRoomObservation[]): string[] {
  const seen = new Map<string, number>();
  const totals = new Map<string, number>();
  for (const r of rooms) totals.set(r.type, (totals.get(r.type) ?? 0) + 1);

  return rooms.map((r) => {
    const base = ROOM_LABELS[r.type] ?? ROOM_LABELS.other;
    if ((totals.get(r.type) ?? 0) < 2) return base;
    const n = (seen.get(r.type) ?? 0) + 1;
    seen.set(r.type, n);
    return `${base} ${n}`;
  });
}

export interface EstimateOptions {
  serviceSlug: string;
  source: PropertyAnalysis['source'];
  warnings?: string[];
  /**
   * Per-tenant corrections fitted to that company's own completed jobs.
   *
   * Omitted, the shipped constants apply — which is what the marketplace uses.
   * Supplied, the same footage yields a different number of minutes, because a
   * crew that consistently finishes bathrooms in 16 minutes should not be
   * quoting 22. This is the entire reason the engine is worth paying for.
   */
  calibration?: {
    globalTimeFactor?: number;
    roomBaseMinutes?: Partial<Record<RawRoomObservation['type'], number>>;
    serviceMultiplier?: Record<string, number>;
  };
  /** Scales supply costs into the tenant's market. */
  supplyCostMultiplier?: number;
  /**
   * What the customer answered during the walkthrough about opening things up.
   *
   * These beat the service default in both directions — see objectMinutesFor.
   * A standard clean where somebody said yes to the oven is no longer a
   * standard clean's worth of oven, and the price has to say so before the
   * crew arrives rather than after.
   */
  depthChoices?: DepthChoices;
  /**
   * What the customer asked the crew to clean with. Never moves the price —
   * it changes which bottles the plan may order, so an "eco" customer is not
   * sent a crew told to spray chlorine.
   */
  products?: ProductPreference;
  /**
   * What produced the observations, from the analyzer. Carried, never
   * computed here: hashing needs node:crypto and this file is also bundled
   * for the browser.
   */
  provenance?: AnalysisProvenance;
}

export function buildAnalysis(
  observations: RawRoomObservation[],
  {
    serviceSlug,
    source,
    warnings = [],
    calibration,
    supplyCostMultiplier,
    depthChoices,
    products,
    provenance,
  }: EstimateOptions,
): PropertyAnalysis {
  const labels = labelRooms(observations);

  const baseOverrides = calibration?.roomBaseMinutes ?? {};
  // A calibrated factor of 0 would zero out every job, so an explicitly
  // nonsensical value falls back to the neutral 1 rather than producing a
  // free quote.
  const timeFactor =
    calibration?.globalTimeFactor && calibration.globalTimeFactor > 0 ? calibration.globalTimeFactor : 1;
  const multiplier =
    (calibration?.serviceMultiplier?.[serviceSlug] ?? SERVICE_TIME_MULTIPLIER[serviceSlug] ?? 1) * timeFactor;

  const rooms: RoomAnalysis[] = observations.map((obs, i) => {
    const observed = normalizeSoil(obs.soil);
    const { soil, fired } = applyHouseholdSignals(observed, obs.objects);
    const parts = roomMinutes(obs, soil, baseOverrides, serviceSlug, depthChoices);
    const minutes =
      parts.scalable * multiplier +
      (parts.objectMinutes + parts.materialMinutes + parts.tidyMinutes) * timeFactor;
    const materials = knownMaterials(obs.materials);
    return {
      type: obs.type,
      label: labels[i],
      confidence: Math.max(0, Math.min(obs.confidence ?? 0.5, 1)),
      objects: obs.objects.filter((o) => o.name?.trim()).slice(0, 25),
      materials: materials.length ? materials : undefined,
      tidying: obs.tidying,
      // Carried, never priced: it reaches the crew as "it was already like
      // this", through the plan's cautions.
      damage: obs.damage?.length ? obs.damage : undefined,
      soil,
      condition: conditionFromIndex(soilIndex(soil, obs.type)),
      estimatedMinutes: Math.round(minutes),
      // Signals are appended to the note rather than hidden, so a pro who
      // wonders why a tidy-looking bedroom was budgeted for hair can read the
      // reason instead of distrusting the number.
      // Materials get the same treatment, and for a sharper reason: they add
      // minutes, and a surcharge nobody can explain is exactly what pricing
      // the surface instead of the neighbourhood was meant to avoid.
      notes: [obs.notes, fired.length ? `Señales: ${fired.join(', ')}` : '', materialNote(obs.materials)]
        .filter(Boolean)
        .join(' · ') || undefined,
    };
  });

  const totalMinutes = rooms.reduce((sum, r) => sum + r.estimatedMinutes, 0);

  // Overall condition weights each room by the work it represents, so one
  // spotless hallway can't offset a disastrous kitchen.
  const weightedIndex =
    totalMinutes > 0
      ? rooms.reduce((sum, r) => sum + soilIndex(r.soil, r.type) * r.estimatedMinutes, 0) / totalMinutes
      : 0;

  // Supplies are planned from the worst level seen anywhere: if one bathroom
  // has mold, the van needs mold remover regardless of the average.
  const worstSoil = rooms.reduce<SoilScores>((acc, r) => {
    for (const key of Object.keys(acc) as SoilDimension[]) acc[key] = Math.max(acc[key], r.soil[key]);
    return acc;
  }, { ...EMPTY_SOIL });

  const supplyPlan = planSupplies({
    soil: worstSoil,
    objects: rooms.flatMap((r) => r.objects),
    materials: rooms.flatMap((r) => r.materials ?? []),
    roomTypes: rooms.map((r) => r.type),
    serviceSlug,
    totalMinutes: Math.round(totalMinutes),
    costMultiplier: supplyCostMultiplier,
  });
  if (products === 'eco') {
    // The packing list is shared with every job and names the usual bottles;
    // this is the line that stops the usual bottles going into the van.
    supplyPlan.safetyWarnings.push(
      'Customer asked for eco products: pack a bleach-free mold remover, baking soda instead of oven cleaner, and an ammonia-free glass cleaner.',
    );
  }

  const confidence = rooms.length
    ? rooms.reduce((sum, r) => sum + r.confidence, 0) / rooms.length
    : 0;

  const allWarnings = [...warnings];
  if (rooms.length === 0) allWarnings.push('No rooms could be identified in the footage.');
  if (confidence < 0.55 && rooms.length > 0) {
    allWarnings.push('Low confidence — a pro will confirm details on arrival.');
  }

  return {
    rooms,
    totalMinutes: Math.round(totalMinutes),
    recommendedPros: Math.max(1, Math.ceil(totalMinutes / MINUTES_PER_PRO)),
    suppliesNeeded: supplyPlan.lines.map((l) => l.name),
    supplyPlan,
    // Built from the finished rooms and the packed van, so it can only ever
    // name rooms that were priced and bottles that were packed.
    crewPlan: buildCrewPlan(rooms, supplyPlan, { serviceSlug, depthChoices, products }),
    condition: conditionFromIndex(weightedIndex) as ConditionLevel,
    confidence: Number(confidence.toFixed(2)),
    source,
    warnings: allWarnings,
    ...(depthChoices && Object.keys(depthChoices).length ? { depthChoices } : {}),
    // Only alongside provenance: an analysis built from hand-made rooms (a
    // test, a recalculation) has no model output to keep.
    ...(provenance ? { provenance, observations: observations.map((o) => structuredClone(o)) } : {}),
  };
}

export function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h} h`;
  return `${h} h ${m} min`;
}
