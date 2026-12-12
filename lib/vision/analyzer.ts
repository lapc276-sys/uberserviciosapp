import {
  ROOM_TYPES,
  SOIL_DIMENSIONS,
  EMPTY_SOIL,
  type AnalysisProvenance,
  type AnalyzerInput,
  type RawRoomObservation,
  type RoomType,
  type SoilScores,
  type VisionAnalyzer,
} from './types';
import { appaPromptRubric } from './appa';
import { OBJECT_TIME_COST } from './model';
import { MATERIALS, knownMaterials } from './materials';
import { coerceTidying } from './tidying';
import { damagePromptSection, knownDamage } from './damage';
import { coerceFridge, fridgePromptSection } from './fridge';
import { samplingFor } from './models';
import { ESTIMATE_VERSION, buildCommit, engineVersion, frameStats, noteServedModel, shortHash } from './provenance';

/**
 * Vision backends.
 *
 * `visionLlmAnalyzer` uses a hosted multimodal model on sampled frames — no
 * GPU infrastructure, cents per walkthrough, available today. When volume
 * justifies self-hosted detection (YOLO/SAM/Grounding DINO), implement the
 * same `VisionAnalyzer` interface and swap it in `getAnalyzer()`; nothing else
 * in the app changes.
 */

const SYSTEM_PROMPT = `You are a property inspection model for a professional cleaning company.
You receive still frames sampled from a walkthrough video of a home or business.

Identify each DISTINCT physical room visible across the frames. Multiple frames often show the SAME room from different angles — do not double-count. Prefer under-reporting rooms over inventing them.

Frames may be captioned. A caption looks like "[kitchen-1] kitchen — Dentro del microondas (Cocina)". It was recorded at capture time and says what the person was ASKED to film. It is reliable about which frames belong together, and is NOT proof of what is in them — people try this app in cars and offices:
- The bracketed id identifies the physical space. Every frame sharing an id is the SAME room. Report exactly one entry per distinct id, no more and no fewer.
- Give an entry the caption's room type when its frames are consistent with it; that is what stops four angles of one bathroom becoming two bathrooms. When the frames clearly show a different kind of room, report the type you see.
- When an id's frames show no room of a home or office at all — the inside of a car, a street, a shop, a screen, darkness — report that entry with type "none" and no objects.
- Never report an object because a caption names it or because that kind of room usually has one. A frame captioned "Dentro del horno" that shows a car seat contains no oven.
- The Spanish text says what the camera was aimed at, so judge that surface. A frame captioned "Dentro del horno" that does show an oven is scored on the inside of the oven, not on the kitchen around it.
- A frame captioned "Algo que faltaba, señalado por el cliente" is the customer pointing at something the walkthrough missed. If it is really there, count it in that room.
- Score each room from all of its frames together. A close-up of clean countertops does not make the room clean if its floor frame is filthy.
- An uncaptioned frame is an extra the person added; assign it to a captioned space if it clearly belongs to one, otherwise treat it as its own room.

Rate soiling against this published industry rubric, not against your own sense of "dirty". A human inspector is scoring the same rooms with these exact words, and the two of you must be able to disagree about the room rather than about what the number means:

${appaPromptRubric()}

For each room, rate each dimension 0-100 using that rubric:
- dust: visible dust, cobwebs, film on surfaces
- grease: cooking grease, oily residue (mostly kitchens)
- stains: set-in marks on floors, counters, walls, fixtures
- clutter: items out of place that must be moved before cleaning
- hair: pet or human hair accumulation
- trash: loose garbage, food waste, packaging
- mold: mildew or mold, especially grout, caulk, damp corners

List the objects you can actually see, with a count and your confidence, using EXACTLY these names — anything else is discarded, and a near-miss like "fridge door" or "kitchen cabinets" matches nothing:

${Object.keys(OBJECT_TIME_COST).sort().join(', ')}

Count what you can see. Ten cabinet doors is cabinet:10, not cabinet:1. Do not list an object because a room of this type usually has one; a kitchen you cannot see the oven in has no oven.

Also report these, which are never cleaned themselves but say who lives here and therefore how fast the place gets dirty again: baby bottle, bottle warmer, changing table, diaper, baby toys, toys, toy box, play mat, dog bowl, cat bowl, pet bowl, pet food, dog food, cat food, dog bed, leash, scratching post, dog, cat, ashtray, cigarettes, moving boxes, cardboard boxes.

Also report what the main surfaces are made of, when you can actually see it, using EXACTLY these names — anything else is discarded:

${Object.entries(MATERIALS)
  .map(([name, care]) => `- ${name}: ${care.looksLike}`)
  .join('\n')}

A material changes which product may touch the surface, so a wrong one matters: report it only when the surface is visible, and lower your confidence when it could be an imitation. Never report brand names, model names, or how expensive anything looks — only what a surface is made of.

Count what has to be put away before the room can be cleaned. These are counts of things you can see, not judgements of effort:
- toClear: items lying on the floor, counters, tables, beds or other surfaces that a cleaner would have to pick up or move to clean underneath — clothes, toys, shoes, papers, bags, bottles, appliances left out. Count each loose item once; a neat stack of books on a shelf is not an item to clear.
- elsewhere: of those, how many plainly belong in a different room — a sock in the kitchen, a toothbrush by the kitchen sink, a frying pan in the bedroom. Never more than toClear.
- dishes: dishes, cups, pots, pans and utensils waiting to be washed, in or beside the sink or anywhere else. Count roughly; a full sink is somewhere around 20 to 40.
If you cannot see the floor or the surfaces well, count only what you can see and lower the room's confidence.

${fridgePromptSection()}

${damagePromptSection()}

Be conservative and evidence-based. If a frame is blurry, dark, or ambiguous, lower your confidence rather than guessing. Do NOT estimate time or price — that is computed separately.

Respond ONLY with JSON matching:
{"rooms":[{"type":"kitchen","confidence":0.0-1.0,"objects":[{"name":"oven","count":1,"confidence":0.0-1.0}],"materials":[{"name":"natural_stone","confidence":0.0-1.0}],"tidying":{"toClear":0,"elsewhere":0,"dishes":0},"damage":[{"kind":"cabinet","confidence":0.0-1.0}],"soil":{"dust":0,"grease":0,"stains":0,"clutter":0,"hair":0,"trash":0,"mold":0},"notes":"short observation"}],"warnings":["..."]}

Valid room types: ${ROOM_TYPES.join(', ')}, and "none" for frames that show no room of a home or office.`;

/**
 * The rest of what the model is told, as templates rather than inline
 * strings, so that all of it — not just the system prompt — is covered by
 * PROMPT_VERSION. A reworded instruction changes answers as surely as a
 * reworded rubric does.
 */
const INSTRUCTIONS = {
  guided:
    'Analyze these {n} captioned frames from a guided walkthrough. The captions were recorded as each shot was taken: trust them for which frames are one space, and the pictures for what is in it.',
  unguided: 'Analyze these {n} frames from a property walkthrough.',
  focus:
    'The customer asked for attention on: "{focus}". Look there carefully. Score what you actually see — their description is a hint about where to look, not a claim to accept.',
  frame: 'Frame {i} — {caption}',
} as const;

/** Fills the placeholders of a template once; a value containing "{n}" stays as typed. */
function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ''));
}

/** Everything the model is told, as one id. Stored with every analysis. */
export const PROMPT_VERSION = shortHash({ system: SYSTEM_PROMPT, ...INSTRUCTIONS });

/**
 * The fallback when OPENAI_VISION_MODEL is unset. Left as the alias rather
 * than a dated snapshot on purpose: a snapshot written here would one day be
 * retired by the provider and every quote would fail at once, silently, in a
 * customer's kitchen. The pin belongs in the environment, chosen from the
 * `version` that the stored provenance shows actually answering.
 */
export const DEFAULT_VISION_MODEL = 'gpt-4o';

function coerceRoomType(value: unknown): RoomType {
  const s = String(value ?? '').toLowerCase().replace(/\s+/g, '_');
  return (ROOM_TYPES as readonly string[]).includes(s) ? (s as RoomType) : 'other';
}

function coerceSoil(raw: any): SoilScores {
  const out = { ...EMPTY_SOIL };
  for (const dim of SOIL_DIMENSIONS) {
    const n = Number(raw?.[dim]);
    out[dim] = Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
  }
  return out;
}

/**
 * Exported for tests: this is the gate every model reply passes through, and
 * what it lets in becomes minutes and money.
 */
export function coerceObservations(parsed: any): {
  rooms: RawRoomObservation[];
  warnings: string[];
  /** Spaces whose frames showed no home at all: a car, a street. Never priced. */
  notAHome: number;
} {
  const all = Array.isArray(parsed?.rooms) ? parsed.rooms.slice(0, 30) : [];
  // Checked before the type is coerced, because an unknown type becomes
  // "other" — a priced room — and "a car" must become nothing.
  const isNone = (r: any) => String(r?.type ?? '').trim().toLowerCase() === 'none';
  const rawRooms = all.filter((r: any) => !isNone(r));
  const notAHome = all.length - rawRooms.length;
  const rooms: RawRoomObservation[] = rawRooms.map((r: any) => ({
    type: coerceRoomType(r?.type),
    confidence: Math.max(0, Math.min(Number(r?.confidence) || 0.5, 1)),
    objects: Array.isArray(r?.objects)
      ? r.objects
          .filter((o: any) => typeof o?.name === 'string' && o.name.trim())
          .slice(0, 25)
          .map((o: any) => ({
            name: String(o.name).trim().toLowerCase(),
            count: Math.max(1, Math.min(Number(o?.count) || 1, 20)),
            confidence: Math.max(0, Math.min(Number(o?.confidence) || 0.5, 1)),
          }))
      : [],
    // Filtered to the table here rather than trusted downstream: a model
    // asked for materials will sometimes volunteer a brand or an adjective,
    // and neither may reach a price.
    materials: Array.isArray(r?.materials)
      ? knownMaterials(
          r.materials
            .filter((m: any) => typeof m?.name === 'string')
            .slice(0, 12)
            .map((m: any) => ({ name: m.name, confidence: Number(m?.confidence) || 0.5 })),
        )
      : [],
    // Clamped and made self-consistent on the way in — see coerceTidying.
    // A reply without the block leaves it undefined, and the estimator then
    // falls back to the clutter score exactly as it did before counting.
    tidying: coerceTidying(r?.tidying),
    // Kinds from the table only — a model that volunteers a description or an
    // opinion about the household gets exactly as far as this line.
    damage: (() => {
      const damage = knownDamage(r?.damage);
      return damage.length ? damage : undefined;
    })(),
    // Kept with the observations and read by nothing that prices — see fridge.ts.
    fridge: coerceFridge(r?.fridge),
    soil: coerceSoil(r?.soil),
    notes: typeof r?.notes === 'string' ? r.notes.slice(0, 280) : undefined,
  }));

  const warnings: string[] = Array.isArray(parsed?.warnings)
    ? parsed.warnings.filter((w: any) => typeof w === 'string').slice(0, 5)
    : [];

  // Said, never silently dropped: somebody who filmed a car as their kitchen
  // should read that the kitchen was not priced, not wonder why it is cheap.
  if (notAHome > 0) {
    warnings.push(
      notAHome === 1
        ? 'One space did not show the inside of a home and was not priced.'
        : `${notAHome} spaces did not show the inside of a home and were not priced.`,
    );
  }

  return { rooms, warnings, notAHome };
}

export const visionLlmAnalyzer: VisionAnalyzer = {
  name: 'vision-llm',
  async analyze({ frames, captions, focus, detail = 'low', model: modelOverride }: AnalyzerInput) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) return { rooms: [], warnings: ['Vision model not configured.'] };

    const model = modelOverride?.trim() || process.env.OPENAI_VISION_MODEL?.trim() || DEFAULT_VISION_MODEL;
    // Everything in the request that can change the answer, besides the
    // model and the words. Hashed, so two analyses can be told apart by one id.
    // Asked the way this model's family takes it (models.ts): for GPT-4o the
    // config, and so the hash, is exactly what it was before.
    const sampling = samplingFor(model, {
      temperature: 0.2,
      // A seven-room apartment with objects, materials, counts and damage
      // per room runs past 2000, and a reply cut off mid-JSON prices nothing.
      maxTokens: 3000,
    });
    const config = {
      ...sampling.config,
      detail,
      responseFormat: 'json_object',
    };

    // A caption goes immediately before the image it describes. Sending them
    // as one block up front would make the model count positions to pair them
    // up, and an off-by-one there labels every frame with its neighbour.
    const frameParts = frames.flatMap((url, i) => {
      const caption = captions?.[i]?.trim();
      const image = { type: 'image_url' as const, image_url: { url, detail } };
      return caption ? [{ type: 'text' as const, text: fill(INSTRUCTIONS.frame, { i: i + 1, caption }) }, image] : [image];
    });

    try {
      const started = Date.now();
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          ...sampling.request,
          response_format: { type: config.responseFormat },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: fill(captions?.length ? INSTRUCTIONS.guided : INSTRUCTIONS.unguided, { n: frames.length }),
                },
                // The customer's own words about what matters to them. It
                // directs attention, never conclusions: somebody insisting
                // their kitchen is spotless does not make the grease go away.
                ...(focus?.trim()
                  ? [{ type: 'text' as const, text: fill(INSTRUCTIONS.focus, { focus: focus.trim().slice(0, 400) }) }]
                  : []),
                ...frameParts,
              ],
            },
          ],
        }),
      });

      if (!res.ok) {
        console.error('[vision] model error', res.status, await res.text().catch(() => ''));
        return { rooms: [], warnings: ['Vision model unavailable.'] };
      }

      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      if (!content) return { rooms: [], warnings: ['Vision model returned no content.'] };

      const served = typeof data.model === 'string' ? data.model : undefined;
      noteServedModel(model, served);
      const configHash = shortHash(config);
      const provenance: AnalysisProvenance = {
        analyzer: 'vision-llm',
        provider: 'openai',
        model,
        version: served,
        systemFingerprint: typeof data.system_fingerprint === 'string' ? data.system_fingerprint : undefined,
        promptVersion: PROMPT_VERSION,
        config,
        configHash,
        estimateVersion: ESTIMATE_VERSION,
        engineVersion: engineVersion({
          analyzer: 'vision-llm',
          model,
          version: served,
          promptVersion: PROMPT_VERSION,
          configHash,
          estimateVersion: ESTIMATE_VERSION,
        }),
        build: buildCommit(),
        frames: frameStats(frames, captions),
        usage: {
          input: Number.isFinite(data.usage?.prompt_tokens) ? data.usage.prompt_tokens : undefined,
          output: Number.isFinite(data.usage?.completion_tokens) ? data.usage.completion_tokens : undefined,
        },
        latencyMs: Date.now() - started,
        requestId: res.headers.get('x-request-id') ?? undefined,
        at: new Date(started).toISOString(),
      };

      return { ...coerceObservations(JSON.parse(content)), provenance };
    } catch (err) {
      console.error('[vision] analyze failed', err);
      return { rooms: [], warnings: ['Vision analysis failed.'] };
    }
  },
};

/**
 * Deterministic stand-in so the whole flow — upload, analysis, quote, booking —
 * is demoable and testable without an API key. It derives a plausible layout
 * from the number of frames rather than pretending to see anything, and always
 * flags itself so no one mistakes it for a real inspection.
 */
export const heuristicAnalyzer: VisionAnalyzer = {
  name: 'heuristic',
  async analyze({ frames, captions }: AnalyzerInput) {
    const roomCount = Math.max(2, Math.min(Math.round(frames.length / 2), 8));
    const layout: RoomType[] = ['living_room', 'kitchen', 'bathroom', 'bedroom', 'bedroom', 'dining_room', 'hallway', 'office'];

    const rooms: RawRoomObservation[] = Array.from({ length: roomCount }, (_, i) => {
      const type = layout[i % layout.length];
      const soil = { ...EMPTY_SOIL, dust: 30, clutter: 25, stains: 15 };
      if (type === 'kitchen') Object.assign(soil, { grease: 45, stains: 30, trash: 20 });
      if (type === 'bathroom') Object.assign(soil, { mold: 30, stains: 35, hair: 25 });

      const objects =
        type === 'kitchen'
          ? [
              { name: 'oven', count: 1, confidence: 0.6 },
              { name: 'refrigerator', count: 1, confidence: 0.6 },
              { name: 'microwave', count: 1, confidence: 0.5 },
            ]
          : type === 'bathroom'
            ? [
                { name: 'toilet', count: 1, confidence: 0.6 },
                { name: 'shower', count: 1, confidence: 0.6 },
                { name: 'mirror', count: 1, confidence: 0.5 },
              ]
            : [{ name: 'window', count: 2, confidence: 0.5 }];

      return { type, confidence: 0.4, objects, soil };
    });

    return {
      rooms,
      warnings: ['Demo estimate — no vision model configured, so this is not a real inspection.'],
      // Recorded like a real one, so a demo quote in the database can never
      // be mistaken for an inspection: it says, in the row, that no model ran.
      provenance: {
        analyzer: 'heuristic',
        estimateVersion: ESTIMATE_VERSION,
        engineVersion: engineVersion({ analyzer: 'heuristic', estimateVersion: ESTIMATE_VERSION }),
        build: buildCommit(),
        frames: frameStats(frames, captions),
        at: new Date().toISOString(),
      },
    };
  },
};

export function getAnalyzer(): VisionAnalyzer {
  return process.env.OPENAI_API_KEY ? visionLlmAnalyzer : heuristicAnalyzer;
}
