import type { Lang } from '../capture/lang';
import type { RoomType, TidyingCounts } from './types';
import { OBJECT_TIME_COST } from './model';
import { issueWord, objectNoun, type ObjectCondition } from './remarks';
import type { SeenObject } from './scout';

/**
 * The labels pinned on a room's sweep after its first look — "Campana ·
 * grasa", "Fregadero · 24 piezas" — each where the model saw the thing.
 *
 * Owner's request (21 dec 2026), after a video of a model tagging every watch
 * on a flea-market table: the walkthrough should show what it recognised, in
 * place, the way that one did. Same rules as the room's remark (remarks.ts),
 * because a label is the same kind of sentence, only shorter:
 *
 *   - Every word comes from a table here. The model gives a catalogue name, a
 *     place and a 0–3 dirt score; the words are built from those. Free text
 *     from a model can describe the people as well as the stove.
 *   - No price and no minutes. The price comes once, at the end, from the
 *     full analysis. A label saying "+14 min" would be a second price that
 *     the real one then contradicts.
 *   - No brands. The video's whole trick is naming the watch; naming the
 *     fridge would be pricing by what it cost (see materials.ts).
 *   - Only what the walkthrough could ask about (GUIDE_AT_CONFIDENCE in
 *     lib/capture/guide.ts). A label on something it would not dare send the
 *     person to is a guess on display.
 *
 * Every catalogue object has a label (MORE_LABELS covers the ones not worth a
 * spoken sentence), so the look can show anything it recognises — not just
 * the forty objects the remark is allowed to name out loud.
 */

/** The same bar as guidance: a thing is labelled exactly when it could be asked for. */
export const TAG_AT_CONFIDENCE = 0.4;

/** Past this a frame is a page of stickers, not a room. The heaviest work stays. */
export const MAX_TAGS_PER_FRAME = 7;

/**
 * Dirt 2 is "dirty". A little dust on a cupboard is not worth putting a word
 * on somebody's things for.
 */
export const TAG_DIRT_AT = 2;

/**
 * Names for the catalogue objects the remark never says (remarks.ts NOUN has
 * the rest, with their article). Short, as on a label.
 */
const MORE_LABELS: Record<string, Record<Lang, string>> = {
  'air fryer': { es: 'Freidora de aire', en: 'Air fryer' },
  'air vent': { es: 'Rejilla de ventilación', en: 'Air vent' },
  balcony: { es: 'Balcón', en: 'Balcony' },
  'bath mat': { es: 'Alfombrilla de baño', en: 'Bath mat' },
  bidet: { es: 'Bidé', en: 'Bidet' },
  blender: { es: 'Licuadora', en: 'Blender' },
  bookshelf: { es: 'Estantería', en: 'Bookshelf' },
  'bunk bed': { es: 'Litera', en: 'Bunk bed' },
  chandelier: { es: 'Lámpara colgante', en: 'Chandelier' },
  closet: { es: 'Clóset', en: 'Closet' },
  'coffee maker': { es: 'Cafetera', en: 'Coffee maker' },
  crib: { es: 'Cuna', en: 'Crib' },
  curtains: { es: 'Cortinas', en: 'Curtains' },
  'dining chair': { es: 'Sillas', en: 'Chairs' },
  'dish rack': { es: 'Escurridor', en: 'Dish rack' },
  door: { es: 'Puerta', en: 'Door' },
  drawer: { es: 'Cajones', en: 'Drawers' },
  dresser: { es: 'Cómoda', en: 'Dresser' },
  'exhaust fan': { es: 'Extractor del baño', en: 'Exhaust fan' },
  fireplace: { es: 'Chimenea', en: 'Fireplace' },
  handrail: { es: 'Barandilla', en: 'Handrail' },
  headboard: { es: 'Cabecero', en: 'Headboard' },
  'high chair': { es: 'Silla alta', en: 'High chair' },
  'ironing board': { es: 'Tabla de planchar', en: 'Ironing board' },
  kettle: { es: 'Hervidor', en: 'Kettle' },
  'knife block': { es: 'Bloque de cuchillos', en: 'Knife block' },
  'laundry basket': { es: 'Cesto de ropa', en: 'Laundry basket' },
  'laundry sink': { es: 'Pila', en: 'Utility sink' },
  'light fixture': { es: 'Lámpara', en: 'Light fixture' },
  mattress: { es: 'Colchón', en: 'Mattress' },
  'medicine cabinet': { es: 'Botiquín', en: 'Medicine cabinet' },
  nightstand: { es: 'Mesita de noche', en: 'Nightstand' },
  pantry: { es: 'Despensa', en: 'Pantry' },
  'pet bed': { es: 'Cama de la mascota', en: 'Pet bed' },
  'pet crate': { es: 'Jaula de la mascota', en: 'Pet crate' },
  piano: { es: 'Piano', en: 'Piano' },
  'picture frame': { es: 'Cuadros', en: 'Pictures' },
  plant: { es: 'Plantas', en: 'Plants' },
  playpen: { es: 'Corral', en: 'Playpen' },
  radiator: { es: 'Radiador', en: 'Radiator' },
  'recycling bin': { es: 'Reciclaje', en: 'Recycling' },
  'rice cooker': { es: 'Arrocera', en: 'Rice cooker' },
  'shower curtain': { es: 'Cortina de baño', en: 'Shower curtain' },
  'side table': { es: 'Mesita', en: 'Side table' },
  sideboard: { es: 'Aparador', en: 'Sideboard' },
  'slow cooker': { es: 'Olla de cocción lenta', en: 'Slow cooker' },
  'spice rack': { es: 'Especiero', en: 'Spice rack' },
  'stand mixer': { es: 'Batidora', en: 'Stand mixer' },
  stroller: { es: 'Cochecito', en: 'Stroller' },
  toaster: { es: 'Tostadora', en: 'Toaster' },
  'towel rack': { es: 'Toallero', en: 'Towel rack' },
  tv: { es: 'Televisor', en: 'TV' },
  'tv stand': { es: 'Mueble del televisor', en: 'TV stand' },
  'utensil holder': { es: 'Utensilios', en: 'Utensils' },
  wardrobe: { es: 'Armario', en: 'Wardrobe' },
  'water dispenser': { es: 'Dispensador de agua', en: 'Water dispenser' },
  'wine rack': { es: 'Botellero', en: 'Wine rack' },
};

/** "Campana", "Lavamanos", "Freidora de aire": a label, or null for a name outside the catalogue. */
export function tagLabel(name: string, room: RoomType, lang: Lang): string | null {
  const noun = objectNoun(name, room, lang);
  const plain = noun ? noun.replace(/^(el|la|los|las|the)\s+/i, '') : MORE_LABELS[name]?.[lang];
  if (!plain) return null;
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

/**
 * One thing the look recognised. `frame`, `x` and `y` come together or not at
 * all: where to pin it on the sweep (frame 1 is where it began; x and y are
 * 0–1 from the left and the top). Without them it still names the thing on
 * the room's card.
 */
export interface SeenTag {
  name: string;
  label: string;
  /** What is worth saying about it: "grasa", or the pieces waiting in the sink. */
  detail?: string;
  frame?: number;
  x?: number;
  y?: number;
}

function detailFor(
  name: string,
  conditions: ObjectCondition[],
  tidying: TidyingCounts | undefined,
  lang: Lang,
): string | undefined {
  // The dishes are counted for the room, and the sink is where they wait.
  if (name === 'sink' && tidying && tidying.dishes > 0) {
    return lang === 'en' ? `${tidying.dishes} pieces` : `${tidying.dishes} piezas`;
  }
  const seen = conditions.find((c) => c.name === name);
  return seen && seen.dirt >= TAG_DIRT_AT && seen.issue ? issueWord(seen.issue, lang) : undefined;
}

interface Candidate {
  name: string;
  label: string;
  detail?: string;
  at?: { frame: number; x: number; y: number };
  confidence: number;
  weight: number;
}

/**
 * The room's labels, from its first look, heaviest work first.
 *
 * Every confident thing with a label comes back, so the room's card can say
 * what was seen. Only some are pinned on the sweep (`frame`, `x`, `y`):
 *
 *   - not a thing the model could not place;
 *   - not any of them when every place is the same point. Asked where things
 *     are, GPT-4o answered the middle of the frame for all of them (21 dec
 *     2026), and copied the example's numbers when the prompt had some;
 *     gpt-6.3-astra and gpt-6.1-terra put the burners, the oven door and the
 *     drawer where they are. Labels piled on one point say nothing, so they
 *     are not drawn;
 *   - two on the very same point keep the heavier one, and a frame keeps its
 *     MAX_TAGS_PER_FRAME heaviest.
 *
 * The same label twice ("fridge" and "refrigerator") is one thing, at its
 * surer reading.
 */
export function seenTags(
  objects: SeenObject[],
  conditions: ObjectCondition[],
  tidying: TidyingCounts | undefined,
  room: RoomType,
  lang: Lang,
): SeenTag[] {
  const byLabel = new Map<string, Candidate>();
  for (const o of objects) {
    if (o.confidence < TAG_AT_CONFIDENCE) continue;
    const label = tagLabel(o.name, room, lang);
    if (!label) continue;
    const before = byLabel.get(label);
    if (before && before.confidence >= o.confidence) continue;
    const detail = detailFor(o.name, conditions, tidying, lang);
    byLabel.set(label, {
      name: o.name,
      label,
      ...(detail ? { detail } : {}),
      ...(o.frame !== undefined && o.x !== undefined && o.y !== undefined ? { at: { frame: o.frame, x: o.x, y: o.y } } : {}),
      confidence: o.confidence,
      weight: OBJECT_TIME_COST[o.name]?.deep ?? 0,
    });
  }

  const all = [...byLabel.values()].sort((a, b) => b.weight - a.weight || b.confidence - a.confidence);
  const placed = all.filter((c) => c.at);
  const points = new Set(placed.map((c) => `${c.at!.x},${c.at!.y}`));
  const credible = placed.length < 2 || points.size > 1;

  const pinned = new Set<Candidate>();
  if (credible) {
    const taken = new Set<string>();
    const perFrame = new Map<number, number>();
    for (const c of placed) {
      const point = `${c.at!.frame}:${c.at!.x},${c.at!.y}`;
      const inFrame = perFrame.get(c.at!.frame) ?? 0;
      if (taken.has(point) || inFrame >= MAX_TAGS_PER_FRAME) continue;
      taken.add(point);
      perFrame.set(c.at!.frame, inFrame + 1);
      pinned.add(c);
    }
  }

  return all.map((c) => ({
    name: c.name,
    label: c.label,
    ...(c.detail ? { detail: c.detail } : {}),
    ...(pinned.has(c) ? c.at : {}),
  }));
}
