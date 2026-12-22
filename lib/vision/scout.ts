import {
  EMPTY_SOIL,
  ROOM_TYPES,
  SOIL_DIMENSIONS,
  type DetectedDamage,
  type DetectedObject,
  type RoomType,
  type SoilScores,
  type TidyingCounts,
} from './types';
import { OBJECT_TIME_COST } from './model';
import { coerceTidying, DISHES_RULE } from './tidying';
import { damagePromptSection, knownDamage } from './damage';
import { ISSUES, coerceConditions, type ObjectCondition } from './remarks';
import { samplingFor } from './models';

/**
 * A quick look at one room, mid-walkthrough, so the next question can be
 * about what is actually there.
 *
 * Deliberately not the full analyzer. That one scores seven soil dimensions
 * against a published rubric across every room at once and is worth its
 * latency at the end of a walk; this runs while somebody stands in their own
 * kitchen waiting, so it asks one room, one short question, and nothing else.
 *
 * This does not break the rule that the shutter never consults the model.
 * That rule is about cadence: asking "is the fridge open yet?" is a network
 * round trip per frame, a hundred per walkthrough, in a basement with no
 * signal. This is one call per room at the moment the person has stopped
 * moving anyway, and when it fails the walkthrough carries on with the fixed
 * script rather than stalling — see `scoutRoom`'s empty return.
 */

/**
 * Frames looked at per room. Six, so a sweep can be read end to end: the
 * walkthrough builds the room's close-ups from where each thing sits in it.
 * Low detail, so six cost about what one high-detail frame would.
 */
export const MAX_SCOUT_FRAMES = 6;

const SYSTEM_PROMPT = `You are looking at frames captured seconds ago by someone walking through a home with a phone.

Your only job is to say what is physically in front of the camera and how cluttered it is. Do NOT estimate time, price, or effort.

FIRST, before anything else, say what the frames actually show, as "scene":
- one of ${ROOM_TYPES.filter((t) => t !== 'other').join(', ')} — when they show that room of a home or office
- "none" — when they do not show the inside of a home or office at all: the inside of a car, a street, a parking lot, a shop, a screen, a person, a hand over the lens
- "unclear" — when they are too dark, too blurry or too close to tell
and "sceneConfidence", 0.0-1.0.

You will be told which room the person was ASKED to film. That is what they were asked, not proof of what is in the frames: people test this app in cars and offices. Never report an object because that room usually has one, or because you were told the room's name. If the scene is "none", report no objects, no damage and no clutter.

List the objects you can actually see, using EXACTLY these names — anything else is discarded:

${Object.keys(OBJECT_TIME_COST).sort().join(', ')}

Count what you see. Ten cabinet doors is cabinet:10. Do not list an object because a room of this type usually has one: a kitchen you cannot see the oven in has no oven. If a frame is dark or blurry, lower your confidence rather than guessing.

The frames are numbered in the order the phone moved. For each object, also say "frame": the number of the frame where it is clearest. When the person swept the room, that is where it sits along the sweep; it is used to guide them from one thing to the next in a single direction, so give the frame you actually see it in.

And say where the object's centre is in that frame, as "x" (0 = left edge, 1 = right edge) and "y" (0 = top, 1 = bottom). A small label is drawn there for the person filming, so give the place you actually see it; if you cannot place it, leave "x" and "y" out.

For each object, also rate how dirty THAT object looks, as "dirt": 0 = clean, 1 = a little (light dust, a few marks), 2 = dirty (visible grease, stains or buildup), 3 = very dirty. When it is 1 or more, name the main problem as "issue", using exactly one of: ${ISSUES.join(', ')}. If you cannot see the object well enough to judge, leave "dirt" out.

Also rate clutter 0-100: how much is out of place and would have to be moved before cleaning could start. 0 is clear surfaces, 100 is unusable.

And count, roughly, three things you can see:
- toClear: loose items on floors and surfaces that would have to be moved to clean — clothes, toys, shoes, papers, bottles. Not dirty dishes: those are counted under dishes.
- elsewhere: of those, how many plainly belong in a different room, like a sock in the kitchen. Never more than toClear.
- ${DISHES_RULE}

${damagePromptSection()}

Respond ONLY with JSON:
{"scene":"kitchen","sceneConfidence":0.0-1.0,"objects":[{"name":"oven","count":1,"confidence":0.0-1.0,"frame":1,"x":0.0-1.0,"y":0.0-1.0,"dirt":0,"issue":"grease"}],"clutter":0,"tidying":{"toClear":0,"elsewhere":0,"dishes":0},"damage":[{"kind":"cabinet","confidence":0.0-1.0}]}`;

/** What the frames show, by the model's account, before any object is listed. */
export type Scene = RoomType | 'none' | 'unclear';

/**
 * An object, the frame of the sweep it is clearest in (1 = where the sweep
 * began) and, when the model could place it, where it sits in that frame
 * (0–1 from the left and from the top) — where its label is drawn.
 */
export type SeenObject = DetectedObject & { frame?: number; x?: number; y?: number };

export interface ScoutResult {
  /** "none" for a car or a street; "unclear" when it could not tell. */
  scene: Scene;
  sceneConfidence: number;
  objects: SeenObject[];
  soil: SoilScores;
  /** What the questions about tidying and dishes are built from. */
  tidying?: TidyingCounts;
  /** Broken things, for the repair question. Known kinds only. */
  damage?: DetectedDamage[];
  /** How dirty each object looked, for the remark said as the room is left. */
  conditions?: ObjectCondition[];
  /** False when nothing could be looked at — no key, no network, bad reply. */
  ok: boolean;
}

const NOTHING: ScoutResult = { scene: 'unclear', sceneConfidence: 0, objects: [], soil: { ...EMPTY_SOIL }, ok: false };

/**
 * Rooms whose objects are the expensive questions — the oven inside, the
 * shower scrubbed — and which no other room can pass for. A pan of an office
 * answered as a kitchen is how "I can see the microwave" got said in a car.
 * A bedroom that turns out to be a study is still the same clean, and asking
 * about it would only interrupt.
 */
const DISTINCTIVE = new Set<RoomType>(['kitchen', 'bathroom', 'laundry']);

/** One open-plan space seen from different corners. */
const OPEN_PLAN = new Set<RoomType>(['kitchen', 'dining_room', 'living_room']);

/** Below this the model is unsure enough that saying so would be the insult. */
export const MISMATCH_CONFIDENCE = 0.6;

export interface SceneVerdict {
  /** False when the walkthrough should stop and say what it saw. */
  matches: boolean;
  /** What was seen instead, when it does not match. */
  saw?: RoomType | 'none';
}

/**
 * Whether the room the person was asked to film is the room in the frames.
 *
 * Errs towards "matches": a false alarm stops somebody in their own kitchen
 * to say it is not a kitchen, which is the one thing worse than a missed
 * one. So "unclear" always passes, a different room only fails for the rooms
 * nothing else can pass for, and every failure needs a confident model.
 */
export function sceneVerdict(asked: RoomType, scene: Scene, confidence: number): SceneVerdict {
  if (scene === 'unclear' || confidence < MISMATCH_CONFIDENCE) return { matches: true };
  if (scene === 'none') return { matches: false, saw: 'none' };
  if (scene === asked || asked === 'other') return { matches: true };
  // A Brooklyn kitchen is often a wall of the living room: a pan of it that
  // reads as "living room" is the right room, not a wrong one.
  if (OPEN_PLAN.has(asked) && OPEN_PLAN.has(scene)) return { matches: true };
  if (!DISTINCTIVE.has(asked)) return { matches: true };
  return { matches: false, saw: scene };
}

/** Exported for tests: what a model reply is allowed to become. */
function coerceScene(value: unknown): Scene {
  const s = String(value ?? '').trim().toLowerCase().replace(/\s+/g, '_');
  if (s === 'none' || s === 'unclear') return s;
  return (ROOM_TYPES as readonly string[]).includes(s) && s !== 'other' ? (s as RoomType) : 'unclear';
}

/** A coordinate from 0 to 1, or null. Out of range is not clamped: it is a model placing something off the frame. */
function unit(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return null;
  return Math.round(value * 1000) / 1000;
}

export function coerceScout(parsed: unknown, frameCount = MAX_SCOUT_FRAMES): ScoutResult {
  const raw = parsed as {
    scene?: unknown;
    sceneConfidence?: unknown;
    objects?: unknown;
    clutter?: unknown;
    tidying?: unknown;
    damage?: unknown;
  };
  // A reply without a scene is from before the question existed, or a model
  // that skipped it: "unclear", which never stops anybody.
  const scene = coerceScene(raw?.scene);
  const sceneConfidence = Math.max(0, Math.min(Number(raw?.sceneConfidence) || 0, 1));
  if (scene === 'none' && sceneConfidence >= MISMATCH_CONFIDENCE) {
    // Nothing of a home in the frames: whatever it listed, it imagined.
    return { scene, sceneConfidence, objects: [], soil: { ...EMPTY_SOIL }, conditions: [], ok: true };
  }
  const objects = Array.isArray(raw?.objects)
    ? raw.objects
        .filter((o): o is Record<string, unknown> => typeof o === 'object' && o !== null)
        .filter((o) => typeof o.name === 'string' && o.name.trim())
        .slice(0, 25)
        .map((o) => {
          // Where along the sweep: a frame that was sent, or nothing — a
          // position the model made up would send somebody back and forth.
          const frame = Number(o.frame);
          const at = Number.isInteger(frame) && frame >= 1 && frame <= frameCount ? frame : undefined;
          // A place in that frame, or nothing: both coordinates, each from 0 to
          // 1. Half a position would pin the label to an edge it is not at.
          const x = unit(o.x);
          const y = unit(o.y);
          return {
            name: String(o.name).trim().toLowerCase(),
            count: Math.max(1, Math.min(Number(o.count) || 1, 20)),
            confidence: Math.max(0, Math.min(Number(o.confidence) || 0.5, 1)),
            ...(at ? { frame: at } : {}),
            ...(at !== undefined && x !== null && y !== null ? { x, y } : {}),
          };
        })
        // A name outside the catalogue prices at zero and would produce a
        // question about something that costs nothing, so it is dropped here
        // rather than further down where it looks like a pricing bug.
        .filter((o) => Boolean(OBJECT_TIME_COST[o.name]))
    : [];

  const clutter = Number(raw?.clutter);
  const soil: SoilScores = { ...EMPTY_SOIL };
  for (const dim of SOIL_DIMENSIONS) soil[dim] = 0;
  soil.clutter = Number.isFinite(clutter) ? Math.max(0, Math.min(100, Math.round(clutter))) : 0;

  return {
    scene,
    sceneConfidence,
    objects,
    soil,
    tidying: coerceTidying(raw?.tidying),
    damage: knownDamage(raw?.damage),
    // Catalogue names only, like the objects: a condition for something the
    // price never heard of would be a remark about nothing.
    conditions: coerceConditions(raw?.objects).filter((c) => Boolean(OBJECT_TIME_COST[c.name])),
    ok: true,
  };
}

/**
 * The quick look's model: OPENAI_SCOUT_MODEL, or the final analysis's when
 * that is unset or empty (never a request for a model called "").
 *
 * Its own setting since 22 dec 2026 (owner's decision). Only a model that can
 * place things makes «Lo que vi» appear (tags.ts), and that one is
 * gpt-6.3-astra, which has not been compared with GPT-4o for pricing yet.
 * Separate, the labels, the close-ups and the questions can use Astra while
 * the analysis that sets the minutes stays on GPT-4o.
 *
 * What it changes: what is asked and what is said ("Veo unas 26 piezas") come
 * from this model; what is charged comes from the final analysis. Two looks
 * could always disagree — a "sí" the final analysis cannot charge is shown on
 * the job report — and two models disagree more often.
 */
export function scoutModel(): string {
  return process.env.OPENAI_SCOUT_MODEL?.trim() || process.env.OPENAI_VISION_MODEL?.trim() || 'gpt-4o';
}

/**
 * Returns what is in the room, or `ok: false` if it could not look.
 *
 * Never throws and never rejects. A failed scout must degrade to the fixed
 * script — the person is standing in a kitchen and the walkthrough has to
 * continue — so every failure path returns the same empty result and the
 * caller cannot tell a missing API key from a dead network, because it should
 * not behave differently either way.
 */
export async function scoutRoom(
  frames: string[],
  roomType: RoomType,
  options: { signal?: AbortSignal; pointed?: boolean } = {},
): Promise<ScoutResult> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || frames.length === 0) return NOTHING;

  // A sweep arrives in the order it was filmed; if there are more frames than
  // can be looked at, keep them spread from end to end so the sweep is still
  // whole, and still in order.
  const looked =
    frames.length <= MAX_SCOUT_FRAMES
      ? frames
      : Array.from({ length: MAX_SCOUT_FRAMES }, (_, i) => frames[Math.round((i * (frames.length - 1)) / (MAX_SCOUT_FRAMES - 1))]);

  // Asked the way its family takes it (models.ts).
  const model = scoutModel();
  // 1000, not 800, since each object also carries where it is: a reply cut off
  // mid-list is no reply at all, and the room falls back to the fixed script.
  const sampling = samplingFor(model, { temperature: 0.1, maxTokens: 1000 });

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      signal: options.signal,
      body: JSON.stringify({
        model,
        ...sampling.request,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                // Said as what was asked, never as a fact: "This is a kitchen"
                // is how a car seat became a microwave.
                text: options.pointed
                  ? `The person was asked to point the camera at something in the ${roomType} that a walkthrough missed. Say the scene, then list only the object or objects at the centre of the frame.`
                  : `The person was asked to film the ${roomType}, sweeping slowly from left to right. The ${looked.length} frames are in the order the phone moved: frame 1 is where the sweep began, frame ${looked.length} where it ended. Say what the frames actually show, then list what you can see, with the frame each thing is clearest in.`,
              },
              ...looked.flatMap((url, i) => [
                { type: 'text' as const, text: `Frame ${i + 1}` },
                { type: 'image_url' as const, image_url: { url, detail: 'low' as const } },
              ]),
            ],
          },
        ],
      }),
    });

    if (!res.ok) {
      console.error('[scout] model error', res.status);
      return NOTHING;
    }

    const data = await res.json();
    const content = data.choices?.[0]?.message?.content;
    if (!content) return NOTHING;

    return coerceScout(JSON.parse(content), looked.length);
  } catch (err) {
    // Includes the abort the caller fires when the person moved on. Nothing
    // here is worth surfacing to somebody holding a phone.
    console.error('[scout] failed', err);
    return NOTHING;
  }
}
