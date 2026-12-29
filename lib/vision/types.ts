import type { SupplyPlan } from './supplies';
import type { CrewPlan } from './plan';

/**
 * Domain model for AI property analysis.
 *
 * Deliberately provider-agnostic: the analyzer interface below is what the
 * rest of the app depends on, so a hosted vision LLM today can be swapped for
 * a self-hosted YOLO/SAM service later without touching any caller.
 */

export const ROOM_TYPES = [
  'kitchen',
  'bathroom',
  'bedroom',
  'living_room',
  'dining_room',
  'office',
  'laundry',
  'garage',
  'stairs',
  'hallway',
  'patio',
  'other',
] as const;

export type RoomType = (typeof ROOM_TYPES)[number];

/**
 * The same names in Spanish, for everything the crew reads — the work plan
 * and the notes. One table, so the plan and the notes cannot name the same
 * room two different ways.
 */
export const ROOM_LABELS_ES: Record<RoomType, string> = {
  kitchen: 'Cocina',
  bathroom: 'Baño',
  bedroom: 'Dormitorio',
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

export const ROOM_LABELS: Record<RoomType, string> = {
  kitchen: 'Kitchen',
  bathroom: 'Bathroom',
  bedroom: 'Bedroom',
  living_room: 'Living room',
  dining_room: 'Dining room',
  office: 'Office',
  laundry: 'Laundry',
  garage: 'Garage',
  stairs: 'Stairs',
  hallway: 'Hallway',
  patio: 'Patio',
  other: 'Other space',
};

/** Each dimension is 0–100, where 0 is spotless. */
export const SOIL_DIMENSIONS = ['dust', 'grease', 'stains', 'clutter', 'hair', 'trash', 'mold'] as const;
export type SoilDimension = (typeof SOIL_DIMENSIONS)[number];
export type SoilScores = Record<SoilDimension, number>;

export const CONDITION_LEVELS = ['excellent', 'good', 'fair', 'poor', 'very_poor'] as const;
export type ConditionLevel = (typeof CONDITION_LEVELS)[number];

export const CONDITION_LABELS: Record<ConditionLevel, string> = {
  excellent: 'Excellent',
  good: 'Good',
  fair: 'Fair',
  poor: 'Poor',
  very_poor: 'Very poor',
};

export interface DetectedObject {
  /** Free-form label, e.g. "oven", "sofa", "litter box". */
  name: string;
  count: number;
  /** 0–1. Low-confidence detections are shown but not priced aggressively. */
  confidence: number;
}

/**
 * A surface the room is made of — see lib/vision/materials.ts.
 *
 * Separate from `DetectedObject` because it answers a different question: an
 * object is something to clean, a material is how it has to be cleaned and
 * what must not touch it.
 */
export interface DetectedMaterial {
  /** A key of MATERIALS. Anything else is discarded on the way in. */
  name: string;
  /** 0–1. Warned about when weak, billed only when firm. */
  confidence: number;
}

/**
 * What the customer asked the crew to clean with, from the walkthrough's
 * closing chat. Never changes the price; `eco` changes what the crew plan may
 * spray, so the plan cannot order the bleach the customer said no to.
 */
export const PRODUCT_PREFERENCES = ['standard', 'eco', 'unscented', 'own'] as const;
export type ProductPreference = (typeof PRODUCT_PREFERENCES)[number];

/**
 * Something visibly broken — see lib/vision/damage.ts.
 *
 * Never priced. It becomes a question to the customer ("¿quieres que te
 * contactemos para arreglarlo?") and a note to the crew that it was already
 * like that before they arrived.
 */
export interface DetectedDamage {
  /** A key of DAMAGE. Anything else is discarded on the way in. */
  kind: string;
  /** 0–1. Asked about only when firm; noted for the crew when weaker. */
  confidence: number;
}

/**
 * Things to put away in a room, counted — see lib/vision/tidying.ts.
 *
 * Counts rather than a score because a score saturates: "messy" and "you
 * cannot see the floor" both read near 100, and the second is an hour.
 */
export interface TidyingCounts {
  /** On floors and counters, to be moved so they can be cleaned at all. */
  toClear: number;
  /** Of those, how many belong in a different room. Never more than toClear. */
  elsewhere: number;
  /** Dishes, pots and pans waiting to be washed. */
  dishes: number;
}

export interface RoomAnalysis {
  type: RoomType;
  /** Human label, disambiguated when repeated ("Bedroom 2"). */
  label: string;
  confidence: number;
  objects: DetectedObject[];
  /** Surfaces that changed the method, already filtered to known ones. */
  materials?: DetectedMaterial[];
  /** What had to be put away, when the analyzer counted it. */
  tidying?: TidyingCounts;
  /** Broken before anyone arrived, for the crew. Never part of the price. */
  damage?: DetectedDamage[];
  soil: SoilScores;
  condition: ConditionLevel;
  /** Minutes of cleaning work, computed by the estimator (not the model). */
  estimatedMinutes: number;
  /**
   * Floor area in square feet, when someone measured it.
   *
   * Never inferred from the footage — monocular video has no scale reference,
   * so a guessed area would be a confident-looking number with nothing behind
   * it. Absent until a human enters it, which is the honest state.
   */
  areaSqft?: number;
  notes?: string;
  /**
   * On a person's corrected analysis only: which of the model's rooms this
   * one is (its index in the prediction), or null for a room the person
   * added. Without it, removing one phantom room shifted every later room
   * and paired the person's bathroom with the model's kitchen.
   */
  aiIndex?: number | null;
}

export interface PropertyAnalysis {
  rooms: RoomAnalysis[];
  totalMinutes: number;
  /** Crew size the job warrants, so a long job isn't a 9-hour solo shift. */
  recommendedPros: number;
  /** Product names only — the detailed plan lives in `supplyPlan`. */
  suppliesNeeded: string[];
  /** Quantities, costs, PPE and never-mix warnings. See lib/vision/supplies.ts. */
  supplyPlan?: SupplyPlan;
  /**
   * The order to do the job in, for the person doing it. See lib/vision/plan.ts.
   * Never feeds the price: its minutes sum to `totalMinutes` exactly.
   */
  crewPlan?: CrewPlan;
  condition: ConditionLevel;
  /** 0–1 overall confidence; drives how wide the quoted range is. */
  confidence: number;
  /** Which engine produced this — surfaced in the admin for auditing. */
  source: 'vision-llm' | 'heuristic';
  warnings: string[];
  /**
   * The customer's answers about opening things up, kept with the analysis
   * they priced. The job timer reads them back to know which extras were
   * sold ("el horno por dentro") and so which ones to time apart.
   */
  depthChoices?: Record<string, 'surface' | 'deep'>;
  /**
   * What the analyzer reported, before the estimator touched it — one entry
   * per room, in the same order as `rooms`.
   *
   * `rooms[i].soil` is not what the model said: household signals raise its
   * floors (a dog bowl lifts hair to 40). Comparing the model with a human
   * needs the model's own numbers, and re-pricing an old job with new
   * constants starts here. The raw layer, kept beside the conclusion.
   */
  observations?: RawRoomObservation[];
  /** Which model, prompt, settings and tables produced this. See provenance.ts. */
  provenance?: AnalysisProvenance;
}

/**
 * Exactly what produced an analysis — see lib/vision/provenance.ts.
 *
 * Field names follow the data lake's ModelVersion row (provider, model,
 * version, promptVersion, configHash), so a quote and an annotation made by
 * the same model can be matched without a translation table.
 */
export interface AnalysisProvenance {
  analyzer: 'vision-llm' | 'heuristic';
  /** "openai" for the hosted model; absent for the stand-in. */
  provider?: string;
  /** What was asked for: OPENAI_VISION_MODEL, or the default. */
  model?: string;
  /** What the provider says answered — the dated snapshot behind an alias. */
  version?: string;
  /** The provider's serving-stack id. Changes under a pinned snapshot too. */
  systemFingerprint?: string;
  /** Hash of the words the model was given: system prompt and instruction templates. */
  promptVersion?: string;
  /** The request settings that change an answer. */
  config?: Record<string, string | number>;
  configHash?: string;
  /** Hash of the tables the minutes come from. */
  estimateVersion: string;
  /** One id over everything above that changes the answer for the same photos. */
  engineVersion: string;
  /** The commit the server was built from, when known. */
  build?: string;
  /** What was sent: frames, how many captioned, and the range of their long edge. */
  frames: { count: number; captioned: number; longEdgePx?: [number, number] };
  /** Tokens billed, for cost per quote. */
  usage?: { input?: number; output?: number };
  /** How those tokens were billed: "fast" costs double what "default" does (models.ts). */
  tier?: string;
  latencyMs?: number;
  /** The provider's id for the request, for a support ticket. */
  requestId?: string;
  /** When the model was asked. */
  at: string;
}

/** What a vision model is asked to return, before the estimator runs. */
export interface RawRoomObservation {
  type: RoomType;
  confidence: number;
  objects: DetectedObject[];
  /** Absent from analyzers that do not look for surfaces. */
  materials?: DetectedMaterial[];
  /**
   * Absent from analyzers that do not count. Without it the room falls back to
   * the clutter score, exactly as before counting existed.
   */
  tidying?: TidyingCounts;
  /** Absent from analyzers that do not look for it. */
  damage?: DetectedDamage[];
  /**
   * What the model counted inside an open fridge. Observation only: the
   * estimator never reads it, so it reaches no minute and no price until
   * measured jobs show that it explains the time (lib/vision/fridge.ts).
   * Absent when no frame showed a fridge open.
   */
  fridge?: FridgeContents;
  soil: SoilScores;
  notes?: string;
}

/** Items inside an open fridge, counted from a photo. See lib/vision/fridge.ts. */
export interface FridgeContents {
  /** Items on each shelf of the main compartment, top to bottom. Drawers and the freezer are left out. */
  shelves: number[];
  /** Items on all the door shelves together. Absent when the inside of the door was not in view. */
  door?: number;
  confidence: number;
}

export interface AnalyzerInput {
  /** Data URLs or https URLs of frames sampled from the walkthrough video. */
  frames: string[];
  /**
   * What each frame was aimed at, parallel to `frames`, when the walkthrough
   * was guided rather than sampled blindly.
   *
   * This is the difference between a model inferring which room a photo
   * belongs to and being told. Inference is where double-counted rooms come
   * from: four angles of one bathroom read as two bathrooms, and the estimate
   * doubles. Absent for unguided uploads, where guessing is all there is.
   */
  captions?: string[];
  /** What the customer asked us to look at. Context, never instruction. */
  focus?: string;
  serviceSlug: string;
  /**
   * For the repetition and resolution tests only (scripts/vision-retest.ts).
   * No route passes these: production runs at the defaults, and a request
   * that could pick its own model could pick an expensive one.
   */
  detail?: 'low' | 'high';
  model?: string;
}

export interface AnalyzerResult {
  rooms: RawRoomObservation[];
  warnings: string[];
  /** Spaces whose frames showed no home at all — a car, a street. */
  notAHome?: number;
  /** What answered, with which words and settings. */
  provenance?: AnalysisProvenance;
}

/**
 * Swappable analysis backend. Implementations must never throw — return
 * observations or an empty list so the caller can fall back.
 */
export interface VisionAnalyzer {
  readonly name: PropertyAnalysis['source'];
  analyze(input: AnalyzerInput): Promise<AnalyzerResult>;
}

export const EMPTY_SOIL: SoilScores = {
  dust: 0,
  grease: 0,
  stains: 0,
  clutter: 0,
  hair: 0,
  trash: 0,
  mold: 0,
};
