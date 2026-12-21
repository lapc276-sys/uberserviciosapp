import type { RoomType } from '@/lib/vision/types';
import { findRoom, normalize } from '@/lib/vision/voice-commands';
import type { Lang } from './lang';

/**
 * The script the app reads out loud during a walkthrough.
 *
 * Sampling a video on a timer produces whatever the camera happened to be
 * pointed at — mostly hallways and ceilings, because that is what you film
 * while walking. The frames that decide a price are the ones nobody films
 * without being asked: inside the microwave, behind the toilet, the grout in
 * the shower, the floor under the cabinets. A cleaner knows to look there. A
 * homeowner recording their own kitchen does not.
 *
 * So the app asks. One instruction, one frame, next instruction. That buys
 * three things at once:
 *
 *   1. Better evidence. Every frame is aimed at something that carries time.
 *   2. Far less data. Twenty deliberate frames beat two minutes of video, and
 *      the request stays inside the size limit by construction rather than by
 *      luck.
 *   3. A caption per frame. The model is told "this is the kitchen sink"
 *      instead of inferring it, which is where double-counted rooms come from.
 *
 * Each room is LOOKED AT FIRST, then guided by what was seen (owner's
 * decision, 29 nov 2026). The pan goes to the scout — one model call per
 * room, never one per step — and the room's close-ups are built from the
 * objects it found, in the order they sit along the sweep, so the person
 * moves through the room in one direction instead of being sent left, then
 * centre, then left again. A kitchen with no oven is never asked to open one.
 *
 * The fixed lists below are still the fallback, and still what a replayed
 * "after" pass uses: when the scout cannot look (no key, no signal, a reply
 * that names nothing useful) the walkthrough carries on with them rather than
 * stalling in somebody's kitchen.
 *
 * Nobody lists the home before filming it (same day, second round): the walk
 * asks where to go after every space until the person says that is all, and
 * each space gets its share of the frames as it is added — see openSpace.
 */

/**
 * How a step decides it has what it needs.
 *
 * `settle` waits for the view to change and then hold still — someone aiming
 * at a sink, or swinging a fridge door open and steadying the phone. One frame.
 *
 * `pan` samples across a slow sweep and keeps the most different frames, so an
 * overview of a kitchen covers the room instead of photographing one cupboard
 * three times.
 */
export type StepMode = 'settle' | 'pan';

/** What a step says, in one language. */
export interface StepWords {
  title: string;
  spoken: string;
  after?: string;
}

export interface StepTemplate {
  /**
   * Short label shown on screen and used as the frame's caption.
   *
   * The caption is always this Spanish title, whatever language the person
   * walks in: it is read by the model, whose prompt describes captions in
   * Spanish, and two caption languages would be two ways to describe one
   * oven to the thing that prices it.
   */
  title: string;
  /** Read aloud. Written as an instruction to a person holding a phone. */
  spoken: string;
  /**
   * Said once the shot is taken. Only where the person is left holding
   * something open — nobody should have to guess when they can close the oven.
   */
  after?: string;
  /** The same step in English. Written, not machine-translated. */
  en: StepWords;
  mode?: StepMode;
  /** How many frames a `pan` step keeps. Ignored by `settle`. */
  frames?: number;
  /**
   * Skippable with "no tengo".
   *
   * Not every home has an oven, and being unable to move past a question about
   * one is how a walkthrough gets abandoned halfway.
   */
  optional?: boolean;
  /**
   * Kept when this space has to be cut down to fit a big home into one walk.
   *
   * The overview pan is always kept — it is the only frame of the whole room,
   * and the one the room's questions are built from — so this marks the one
   * close-up worth keeping beside it.
   */
  core?: boolean;
}

export interface SpaceTemplate {
  key: string;
  roomType: RoomType;
  /** Spanish: also the name the company reads in notes and messages. */
  label: string;
  labelEn: string;
  emoji: string;
  steps: StepTemplate[];
  /**
   * Never cut down to make room.
   *
   * Kitchens and bathrooms carry most of the labour and most of the variance
   * between homes, so they keep every shot. A closet is here for the opposite
   * reason: its shots are only worth anything as a set — closed, open, top,
   * bottom — and half of that set prices nothing.
   */
  keepWhole?: boolean;
}

/**
 * One of these is not like the others.
 *
 * Every space below is filmed to judge how dirty it is. `closet` is filmed to
 * judge how much STUFF is in it, which is a different question with a
 * different answer — and one no walkthrough can answer unless somebody opens
 * the door.
 *
 * That distinction came from a measured job: a 945 sq ft apartment, clean
 * apart from dust, where 39 of 71 minutes went into reorganising one laundry
 * cupboard. From the room, with the doors shut, that cupboard is a white
 * panel. A tidy one and a disastrous one are the same photograph. No vision
 * model can price the difference — not a hosted one, not a self-hosted
 * detector, not one trained on a million homes — because the information is
 * not in the image.
 *
 * So it is asked rather than inferred, and it is asked the only way that
 * works: by walking someone through opening the door.
 */
export const SPACE_TEMPLATES: SpaceTemplate[] = [
  {
    key: 'kitchen',
    roomType: 'kitchen',
    label: 'Cocina',
    labelEn: 'Kitchen',
    emoji: '🍳',
    keepWhole: true,
    steps: [
      {
        title: 'Vista general',
        spoken: 'Ponte en la puerta y haz un paneo lento de la cocina, de izquierda a derecha.',
        en: { title: 'Overview', spoken: 'Stand in the doorway and slowly sweep across the kitchen, from left to right.' },
        mode: 'pan',
        frames: 3,
      },
      {
        title: 'Encimeras',
        spoken: 'Ahora enfoca las encimeras y todo lo que haya encima.',
        en: { title: 'Countertops', spoken: 'Now point at the countertops and everything on them.' },
      },
      {
        title: 'Fregadero',
        spoken: 'Apunta al fregadero por dentro, con el grifo.',
        en: { title: 'Sink', spoken: 'Point inside the sink, faucet included.' },
      },
      {
        title: 'Estufa y hornillas',
        spoken: 'Enfoca la estufa y las hornillas de cerca.',
        en: { title: 'Stove and burners', spoken: 'Get close to the stove and the burners.' },
      },
      {
        title: 'Dentro del microondas',
        spoken: 'Abre el microondas y apunta adentro. Sujeta el teléfono quieto un segundo.',
        after: 'Muy bien, puedes cerrarlo.',
        en: {
          title: 'Inside the microwave',
          spoken: 'Open the microwave and point inside. Hold the phone still for a second.',
          after: 'Great, you can close it.',
        },
        optional: true,
      },
      {
        title: 'Dentro del horno',
        spoken: 'Ahora abre el horno y apunta adentro.',
        after: 'Ya está, ciérralo.',
        en: { title: 'Inside the oven', spoken: 'Now open the oven and point inside.', after: 'That\'s it, close it.' },
        optional: true,
      },
      {
        title: 'Dentro de la nevera',
        spoken: 'Abre la nevera y apunta a los estantes.',
        after: 'Perfecto, ciérrala.',
        en: { title: 'Inside the fridge', spoken: 'Open the fridge and point at the shelves.', after: 'Perfect, close it.' },
        optional: true,
      },
      {
        title: 'Suelo',
        spoken: 'Baja el teléfono y enfoca el suelo, sobre todo debajo de los muebles.',
        en: { title: 'Floor', spoken: 'Lower the phone and point at the floor, especially under the cabinets.' },
      },
      {
        title: 'Zona de basura',
        spoken: 'Por último, apunta a donde está la basura.',
        en: { title: 'Trash area', spoken: 'Finally, point at where the trash is.' },
        optional: true,
      },
    ],
  },
  {
    key: 'bathroom',
    roomType: 'bathroom',
    label: 'Baño',
    labelEn: 'Bathroom',
    emoji: '🚿',
    keepWhole: true,
    steps: [
      {
        title: 'Vista general',
        spoken: 'Desde la puerta, haz un paneo lento de todo el baño.',
        en: { title: 'Overview', spoken: 'From the doorway, slowly sweep across the whole bathroom.' },
        mode: 'pan',
        frames: 2,
      },
      {
        title: 'Inodoro',
        spoken: 'Enfoca el inodoro de cerca, por dentro y por detrás.',
        en: { title: 'Toilet', spoken: 'Get close to the toilet, inside and behind it.' },
      },
      {
        title: 'Ducha o bañera',
        spoken: 'Ahora la ducha. Acércate a las juntas de los azulejos.',
        en: { title: 'Shower or tub', spoken: 'Now the shower. Get close to the grout between the tiles.' },
      },
      {
        title: 'Lavamanos y espejo',
        spoken: 'Apunta al lavamanos y al espejo.',
        en: { title: 'Sink and mirror', spoken: 'Point at the sink and the mirror.' },
      },
      {
        title: 'Suelo',
        spoken: 'Enfoca el suelo y las esquinas.',
        en: { title: 'Floor', spoken: 'Point at the floor and the corners.' },
      },
    ],
  },
  {
    key: 'bedroom',
    roomType: 'bedroom',
    label: 'Habitación',
    labelEn: 'Bedroom',
    emoji: '🛏️',
    steps: [
      {
        title: 'Vista general',
        spoken: 'Desde la puerta, haz un paneo lento de toda la habitación.',
        en: { title: 'Overview', spoken: 'From the doorway, slowly sweep across the whole bedroom.' },
        mode: 'pan',
        frames: 2,
      },
      {
        title: 'Cama',
        spoken: 'Enfoca la cama y la ropa de cama.',
        en: { title: 'Bed', spoken: 'Point at the bed and the bedding.' },
      },
      {
        title: 'Suelo',
        spoken: 'Apunta al suelo, incluyendo debajo de la cama si puedes.',
        en: { title: 'Floor', spoken: 'Point at the floor, including under the bed if you can.' },
        core: true,
      },
      {
        title: 'Superficies y ventanas',
        spoken: 'Enfoca las mesitas, la cómoda y las ventanas.',
        en: { title: 'Surfaces and windows', spoken: 'Point at the nightstands, the dresser and the windows.' },
        optional: true,
      },
    ],
  },
  {
    key: 'living_room',
    roomType: 'living_room',
    label: 'Sala',
    labelEn: 'Living room',
    emoji: '🛋️',
    steps: [
      {
        title: 'Vista general',
        spoken: 'Desde una esquina, haz un paneo lento de toda la sala.',
        en: { title: 'Overview', spoken: 'From a corner, slowly sweep across the whole living room.' },
        mode: 'pan',
        frames: 2,
      },
      {
        title: 'Sofá y sillones',
        spoken: 'Enfoca el sofá de cerca, incluyendo los cojines.',
        en: { title: 'Sofa and armchairs', spoken: 'Get close to the sofa, cushions included.' },
        core: true,
      },
      {
        title: 'Mesas y superficies',
        spoken: 'Apunta a las mesas y a lo que haya encima.',
        en: { title: 'Tables and surfaces', spoken: 'Point at the tables and whatever is on them.' },
      },
      {
        title: 'Suelo o alfombra',
        spoken: 'Enfoca el suelo o la alfombra.',
        en: { title: 'Floor or rug', spoken: 'Point at the floor or the rug.' },
      },
    ],
  },
  {
    key: 'dining_room',
    roomType: 'dining_room',
    label: 'Comedor',
    labelEn: 'Dining room',
    emoji: '🍽️',
    steps: [
      {
        title: 'Vista general',
        spoken: 'Haz un paneo lento de todo el comedor.',
        en: { title: 'Overview', spoken: 'Slowly sweep across the whole dining room.' },
        mode: 'pan',
        frames: 2,
      },
      {
        title: 'Mesa y sillas',
        spoken: 'Enfoca la mesa y las sillas de cerca.',
        en: { title: 'Table and chairs', spoken: 'Get close to the table and the chairs.' },
      },
      {
        title: 'Suelo',
        spoken: 'Apunta al suelo, sobre todo debajo de la mesa.',
        en: { title: 'Floor', spoken: 'Point at the floor, especially under the table.' },
        core: true,
      },
    ],
  },
  {
    key: 'laundry',
    roomType: 'laundry',
    label: 'Lavadero',
    labelEn: 'Laundry room',
    emoji: '🧺',
    steps: [
      {
        title: 'Vista general',
        spoken: 'Haz un paneo lento de todo el lavadero.',
        en: { title: 'Overview', spoken: 'Slowly sweep across the whole laundry area.' },
        mode: 'pan',
        frames: 2,
      },
      {
        title: 'Lavadora y secadora',
        spoken: 'Abre la lavadora y apunta al tambor por dentro.',
        after: 'Ya puedes cerrarla.',
        en: {
          title: 'Washer and dryer',
          spoken: 'Open the washer and point inside the drum.',
          after: 'You can close it now.',
        },
        core: true,
      },
      {
        title: 'Pila o fregadero',
        spoken: 'Si hay pila, apunta adentro.',
        en: { title: 'Utility sink', spoken: 'If there is a utility sink, point inside it.' },
        optional: true,
      },
      {
        title: 'Suelo',
        spoken: 'Enfoca el suelo y detrás de las máquinas.',
        en: { title: 'Floor', spoken: 'Point at the floor and behind the machines.' },
      },
    ],
  },
  {
    key: 'office',
    roomType: 'office',
    label: 'Oficina',
    labelEn: 'Office',
    emoji: '💻',
    steps: [
      {
        title: 'Vista general',
        spoken: 'Haz un paneo lento de toda la oficina.',
        en: { title: 'Overview', spoken: 'Slowly sweep across the whole office.' },
        mode: 'pan',
        frames: 2,
      },
      {
        title: 'Escritorio',
        spoken: 'Enfoca el escritorio y lo que haya encima.',
        en: { title: 'Desk', spoken: 'Point at the desk and whatever is on it.' },
        core: true,
      },
      {
        title: 'Suelo',
        spoken: 'Apunta al suelo y debajo del escritorio.',
        en: { title: 'Floor', spoken: 'Point at the floor and under the desk.' },
      },
    ],
  },
  {
    key: 'hallway',
    roomType: 'hallway',
    label: 'Pasillo / escaleras',
    labelEn: 'Hallway / stairs',
    emoji: '🚪',
    steps: [
      {
        title: 'Vista general',
        spoken: 'Haz un paneo lento a lo largo del pasillo.',
        en: { title: 'Overview', spoken: 'Slowly sweep along the hallway.' },
        mode: 'pan',
        frames: 2,
      },
      {
        title: 'Suelo y esquinas',
        spoken: 'Enfoca el suelo, las esquinas y los rodapiés.',
        en: { title: 'Floor and corners', spoken: 'Point at the floor, the corners and the baseboards.' },
        core: true,
      },
    ],
  },
  {
    key: 'closet',
    roomType: 'other',
    label: 'Armario / despensa (organizar)',
    labelEn: 'Closet / pantry (organizing)',
    emoji: '🗄️',
    keepWhole: true,
    steps: [
      {
        title: 'Armario cerrado',
        spoken: 'Ponte frente al armario, con las puertas cerradas, y apunta.',
        en: { title: 'Closet closed', spoken: 'Stand in front of the closet with the doors shut, and point at it.' },
      },
      {
        title: 'Armario abierto',
        spoken: 'Ahora ábrelo del todo y apunta adentro. Sujeta el teléfono quieto.',
        after: 'Déjalo abierto, vamos por los estantes.',
        en: {
          title: 'Closet open',
          spoken: 'Now open it all the way and point inside. Hold the phone still.',
          after: 'Leave it open, let\'s do the shelves.',
        },
      },
      {
        title: 'Estantes de arriba',
        spoken: 'Enfoca los estantes de arriba, de cerca.',
        en: { title: 'Top shelves', spoken: 'Get close to the top shelves.' },
      },
      {
        title: 'Estantes de abajo',
        spoken: 'Ahora los de abajo y el suelo del armario.',
        after: 'Perfecto, puedes cerrarlo.',
        en: {
          title: 'Bottom shelves',
          spoken: 'Now the bottom ones and the closet floor.',
          after: 'Perfect, you can close it.',
        },
      },
    ],
  },
  {
    key: 'other',
    roomType: 'other',
    label: 'Otro espacio',
    labelEn: 'Other space',
    emoji: '📦',
    steps: [
      {
        title: 'Vista general',
        spoken: 'Desde la entrada, haz un paneo lento de todo el espacio.',
        en: { title: 'Overview', spoken: 'From the entrance, slowly sweep across the whole space.' },
        mode: 'pan',
        frames: 2,
      },
      {
        title: 'Lo más sucio',
        spoken: 'Ahora acércate a la parte que más trabajo va a dar.',
        en: { title: 'The dirtiest part', spoken: 'Now get close to the part that will take the most work.' },
        core: true,
      },
      {
        title: 'Suelo',
        spoken: 'Enfoca el suelo.',
        en: { title: 'Floor', spoken: 'Point at the floor.' },
        optional: true,
      },
    ],
  },
];

export const SPACE_BY_KEY = new Map(SPACE_TEMPLATES.map((s) => [s.key, s]));

/** How many of each space the person picked, e.g. `{ kitchen: 1, bathroom: 2 }`. */
export type SpaceSelection = Record<string, number>;

export interface CaptureStep {
  /** Stable within a plan; used as a React key and for skip bookkeeping. */
  id: string;
  spaceKey: string;
  roomType: RoomType;
  /** "Baño 2" when there is more than one, "Baño" when there is one. */
  spaceLabel: string;
  title: string;
  spoken: string;
  after?: string;
  /** The same step in English, with its space named in English ("Bathroom 2"). */
  en: StepWords & { spaceLabel: string };
  mode: StepMode;
  /** Frames this step contributes. 1 for `settle`, more for a pan. */
  frames: number;
  optional: boolean;
  /**
   * Added at the review by the customer pointing at something the walkthrough
   * missed ("¿me salté algo?"). Not part of any plan; see GuidedCapture.
   */
  pointed?: boolean;
}

/** A step's words in the walkthrough's language. Spanish fields are the canonical ones. */
export function wordsFor(step: CaptureStep, lang: Lang): StepWords & { spaceLabel: string } {
  // A plan replayed from before English existed has no `en`; Spanish is the
  // honest fallback rather than a crash halfway through an "after" pass.
  if (lang === 'en' && step.en) return step.en;
  return { title: step.title, spoken: step.spoken, after: step.after, spaceLabel: step.spaceLabel };
}

/** A space's name in both languages, for the planning screen's notes. */
export interface SpaceName {
  es: string;
  en: string;
}

/**
 * The ceiling on frames in one walkthrough.
 *
 * Bounded by the request size limit, not by the model: the shared encode
 * budget (TOTAL_BUDGET_CHARS in lib/vision/frames.ts) is divided across however
 * many frames are planned, so more frames means smaller frames. At 36 each gets
 * about 55K characters — roughly 1.7 bits per pixel at the 512px the model
 * actually looks at, which is still a clean JPEG. Past that the images start
 * getting too soft to judge grout by.
 *
 * It was 24 while frames were encoded at 768px, and 24 does not hold an
 * ordinary two-bedroom apartment: the planner used to fit one by filming the
 * kitchen, both bathrooms and one bedroom, and quietly not filming the rest.
 */
export const MAX_GUIDED_FRAMES = 36;

/** A person can only hold a phone up for so long. Four spaces is already ~3 min. */
export const MAX_SPACES = 8;

export interface CapturePlan {
  steps: CaptureStep[];
  /**
   * Spaces cut down to their overview pan plus one close-up, to fit.
   *
   * The first thing given up, because a bedroom's pan already shows most of
   * what a bedroom costs, and the alternative is losing a whole room.
   */
  lightened: SpaceName[];
  /**
   * Optional steps dropped to fit `MAX_GUIDED_FRAMES`.
   *
   * Surfaced rather than silently applied, because someone who selected a
   * whole house should be told their oven interiors were cut, not left to
   * wonder why the app skipped them.
   */
  droppedOptional: number;
  /**
   * Whole spaces that still did not fit, by name.
   *
   * Never silent. A room that is not filmed is a room the model never sees,
   * and a room the model never sees is a room the price does not charge for —
   * the customer is quoted for a smaller home than the one the crew walks into.
   */
  droppedSpaces: SpaceName[];
  /** True when any whole space was left out. */
  tooManySpaces: boolean;
}

/** One step plus what the trimmer needs to know about it. */
interface Planned {
  step: CaptureStep;
  /** Survives its space being cut down. */
  keep: boolean;
  /** The space it belongs to may be cut down at all. */
  trimmable: boolean;
}

/** A space's steps, from its template, named and numbered. */
function spaceSteps(template: SpaceTemplate, spaceKey: string, spaceLabel: string, spaceLabelEn: string): Planned[] {
  return template.steps.map((step, i) => {
    const mode = step.mode ?? 'settle';
    return {
      step: {
        id: `${spaceKey}-${i}`,
        spaceKey,
        roomType: template.roomType,
        spaceLabel,
        title: step.title,
        spoken: step.spoken,
        after: step.after,
        en: { ...step.en, spaceLabel: spaceLabelEn },
        mode,
        frames: mode === 'pan' ? (step.frames ?? 2) : 1,
        optional: step.optional ?? false,
      },
      keep: mode === 'pan' || Boolean(step.core),
      trimmable: !template.keepWhole,
    };
  });
}

/** Frames a list of steps produces. */
function framesOf(list: Planned[]): number {
  return list.reduce((sum, p) => sum + p.step.frames, 0);
}

/**
 * Expands a selection of spaces into the ordered list of instructions.
 *
 * Order matters and is not alphabetical: kitchens and bathrooms carry most of
 * the labour and most of the variance, so they are filmed first. If someone
 * gives up halfway through — which happens — the frames already captured are
 * the ones worth having.
 *
 * When the home is too big for one walk, it is shortened in this order, each
 * stage only as far as needed:
 *
 *   1. Secondary spaces (bedrooms, living, dining…) are cut to their pan plus
 *      one close-up, starting with the last one filmed.
 *   2. Optional detail shots go, from the end.
 *   3. Whole spaces go, from the end — and are named on the planning screen.
 *
 * Every space is kept, even if lighter, before any space is lost.
 */
export function buildPlan(selection: SpaceSelection): CapturePlan {
  const ordered = SPACE_TEMPLATES.filter((t) => (selection[t.key] ?? 0) > 0);
  let planned: Planned[] = [];

  for (const template of ordered) {
    const count = Math.min(selection[template.key] ?? 0, MAX_SPACES);
    for (let n = 1; n <= count; n++) {
      const spaceLabel = count > 1 ? `${template.label} ${n}` : template.label;
      const spaceLabelEn = count > 1 ? `${template.labelEn} ${n}` : template.labelEn;
      planned.push(...spaceSteps(template, `${template.key}-${n}`, spaceLabel, spaceLabelEn));
    }
  }

  // The cap is on frames, not on steps: a pan contributes several, so counting
  // steps would let an eight-room plan sail past the limit it is meant to hold.
  const fits = () => framesOf(planned) <= MAX_GUIDED_FRAMES;

  if (fits()) {
    return { steps: planned.map((p) => p.step), lightened: [], droppedOptional: 0, droppedSpaces: [], tooManySpaces: false };
  }

  const labels = new Map<string, SpaceName>(
    planned.map((p) => [p.step.spaceKey, { es: p.step.spaceLabel, en: p.step.en.spaceLabel }]),
  );
  const spaces = [...labels.keys()];

  // 1. Cut secondary spaces down, the last one filmed first.
  const lightened: string[] = [];
  for (const key of [...spaces].reverse()) {
    if (fits()) break;
    const cut = planned.filter((p) => p.step.spaceKey === key && p.trimmable && !p.keep);
    if (cut.length === 0) continue;
    planned = planned.filter((p) => !cut.includes(p));
    lightened.unshift(key);
  }

  // 2. Optional detail shots, from the end.
  let droppedOptional = 0;
  for (let i = planned.length - 1; i >= 0 && !fits(); i--) {
    if (planned[i].step.optional) {
      planned.splice(i, 1);
      droppedOptional += 1;
    }
  }

  // 3. Whole spaces, from the end. A space goes entirely or not at all: half a
  // bathroom is a bathroom the model scores from the wrong evidence.
  const dropped: string[] = [];
  while (planned.length > 0 && !fits()) {
    const last = planned[planned.length - 1].step.spaceKey;
    dropped.unshift(last);
    planned = planned.filter((p) => p.step.spaceKey !== last);
  }

  return {
    steps: planned.map((p) => p.step),
    // A space cut down and then dropped anyway is reported once, as dropped.
    lightened: lightened.filter((key) => !dropped.includes(key)).map((key) => labels.get(key)!),
    droppedOptional,
    droppedSpaces: dropped.map((key) => labels.get(key)!),
    tooManySpaces: dropped.length > 0,
  };
}

/** "A", "A y B", "A, B y C" — or "A, B and C". */
export function joinList(items: string[], lang: Lang = 'es'): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} ${lang === 'en' ? 'and' : 'y'} ${items[items.length - 1]}`;
}

/** Kept for callers that only ever spoke Spanish. */
export function joinEs(items: string[]): string {
  return joinList(items, 'es');
}

/**
 * What the planning screen says about a shortened walk, or null when nothing
 * was shortened. Spelled out per space, because "dejaré fuera 6 tomas" was the
 * sentence that hid three missing rooms.
 */
export function shortenedNote(plan: CapturePlan, lang: Lang = 'es'): string | null {
  const names = joinList(plan.lightened.map((s) => s[lang]), lang);
  const n = plan.droppedOptional;
  const parts: string[] = [];
  if (lang === 'en') {
    if (plan.lightened.length) parts.push(`in ${names} I will only do the sweep and one close-up`);
    if (n > 0) parts.push(`I will leave out ${n} detail ${n === 1 ? 'shot' : 'shots'} (inside the oven, the trash and similar)`);
    return parts.length ? `To keep it short, ${parts.join(', and ')}.` : null;
  }
  if (plan.lightened.length) parts.push(`en ${names} solo haré el paneo y una foto de cerca`);
  if (n > 0) parts.push(`dejaré fuera ${n} ${n === 1 ? 'toma' : 'tomas'} de detalle (dentro del horno, la basura y parecidos)`);
  return parts.length ? `Para que no se haga largo, ${parts.join(', y ')}.` : null;
}

/** The warning for spaces that do not fit at all, or null when everything does. */
export function droppedNote(plan: CapturePlan, lang: Lang = 'es'): string | null {
  if (!plan.droppedSpaces.length) return null;
  const names = joinList(plan.droppedSpaces.map((s) => s[lang]), lang);
  const one = plan.droppedSpaces.length === 1;
  if (lang === 'en') {
    return `Not everything fits in one walkthrough: ${names} would not be filmed, and the price would not count ${one ? 'it' : 'them'}. Remove ${one ? 'that space' : 'those spaces'} from the list and do ${one ? 'it' : 'them'} in a second walkthrough.`;
  }
  const these = one ? 'ese espacio' : 'esos espacios';
  return `No cabe todo en un recorrido: se quedarían sin filmar ${names}, y el precio no los contaría. Quita ${these} de la lista y hazlos en un segundo recorrido.`;
}

/** Total frames a plan will produce, which is what the size budget divides. */
export function planFrameCount(steps: CaptureStep[]): number {
  return steps.reduce((sum, s) => sum + s.frames, 0);
}

/** Roughly how long the walkthrough will take, for the planning screen. */
export function estimateWalkSeconds(steps: CaptureStep[]): number {
  // ~9s per step: hear the instruction, walk to it, aim, hold still. A pan
  // runs longer because the sweep itself has to be slow enough to stay sharp.
  return steps.reduce((sum, s) => sum + (s.mode === 'pan' ? 14 : 9), 0);
}

/**
 * The caption sent to the model alongside each frame.
 *
 * `spaceKey` is the load-bearing part, not the prose: it is what tells the
 * model that frames 3 and 4 are the same bathroom rather than two of them,
 * which is the single biggest source of wrong room counts. The Spanish title
 * rides along as description; the room type is repeated in English so the
 * model has the vocabulary the rest of the prompt uses.
 */
export function captionFor(step: CaptureStep): string {
  return `[${step.spaceKey}] ${step.roomType} — ${step.title} (${step.spaceLabel})`;
}


// ── Looking first, then guiding by what was seen ─────────────────────────────

/**
 * A close-up asked for only when the room's first look found what it is about.
 *
 * The words are the fixed script's own wherever the fixed script had the
 * step, so a caption the model already knows ("Dentro del horno") means the
 * same thing whichever way the walkthrough got there.
 */
export interface SeenStepTemplate extends StepTemplate {
  /** Catalogue names (lib/vision/model.ts) that make this close-up worth asking for. */
  objects: string[];
  /** Kept first when the room has room for fewer close-ups than it found. */
  priority: number;
}

/** Below this the scout is guessing, and somebody would be sent to an oven that is not there. */
export const GUIDE_AT_CONFIDENCE = 0.4;

const FLOOR_PRIORITY = 70;

/**
 * What can be asked for in each kind of space, plus its floor, which is always
 * last: by then the person is at the far end of the room, and lowering the
 * phone there does not send them back across it.
 */
export const SEEN_STEPS: Record<string, { steps: SeenStepTemplate[]; floor: StepTemplate & { priority: number } }> = {
  kitchen: {
    steps: [
      {
        title: 'Estufa y hornillas',
        spoken: 'Acércate a la estufa y enfoca las hornillas.',
        en: { title: 'Stove and burners', spoken: 'Get close to the stove and point at the burners.' },
        objects: ['stove', 'cooktop'],
        priority: 90,
      },
      {
        title: 'Fregadero',
        spoken: 'Apunta al fregadero por dentro, con el grifo.',
        en: { title: 'Sink', spoken: 'Point inside the sink, faucet included.' },
        objects: ['sink', 'faucet'],
        priority: 80,
      },
      {
        title: 'Dentro del horno',
        spoken: 'Abre el horno y apunta adentro.',
        after: 'Ya está, ciérralo.',
        en: { title: 'Inside the oven', spoken: 'Open the oven and point inside.', after: 'That\'s it, close it.' },
        objects: ['oven'],
        priority: 85,
        optional: true,
      },
      {
        title: 'Dentro de la nevera',
        spoken: 'Abre la nevera y apunta a los estantes.',
        after: 'Perfecto, ciérrala.',
        en: { title: 'Inside the fridge', spoken: 'Open the fridge and point at the shelves.', after: 'Perfect, close it.' },
        objects: ['refrigerator', 'fridge', 'freezer'],
        priority: 75,
        optional: true,
      },
      {
        title: 'Dentro del microondas',
        spoken: 'Abre el microondas y apunta adentro.',
        after: 'Muy bien, puedes cerrarlo.',
        en: { title: 'Inside the microwave', spoken: 'Open the microwave and point inside.', after: 'Great, you can close it.' },
        objects: ['microwave'],
        priority: 70,
        optional: true,
      },
      {
        title: 'Encimeras',
        spoken: 'Enfoca las encimeras y todo lo que haya encima.',
        en: { title: 'Countertops', spoken: 'Point at the countertops and everything on them.' },
        objects: ['countertop', 'backsplash', 'kitchen island'],
        priority: 65,
      },
      {
        title: 'Campana',
        spoken: 'Apunta a la campana de cerca, por debajo, donde está el filtro.',
        en: { title: 'Range hood', spoken: 'Point at the range hood up close, underneath where the filter is.' },
        objects: ['range hood'],
        priority: 60,
      },
      {
        title: 'Dentro de los gabinetes',
        spoken: 'Abre un par de gabinetes y apunta adentro.',
        after: 'Ya puedes cerrarlos.',
        en: { title: 'Inside the cabinets', spoken: 'Open a couple of cabinets and point inside.', after: 'Done, you can close them.' },
        objects: ['cabinet', 'drawer', 'pantry'],
        priority: 55,
        optional: true,
      },
      {
        title: 'Zona de basura',
        spoken: 'Apunta a donde está la basura.',
        en: { title: 'Trash area', spoken: 'Point at where the trash is.' },
        objects: ['trash can', 'recycling bin'],
        priority: 30,
        optional: true,
      },
    ],
    floor: {
      title: 'Suelo',
      spoken: 'Por último, baja el teléfono y enfoca el suelo, sobre todo debajo de los muebles.',
      en: { title: 'Floor', spoken: 'Last, lower the phone and point at the floor, especially under the cabinets.' },
      priority: FLOOR_PRIORITY,
    },
  },
  bathroom: {
    steps: [
      {
        title: 'Inodoro',
        spoken: 'Enfoca el inodoro de cerca, por dentro y por detrás.',
        en: { title: 'Toilet', spoken: 'Get close to the toilet, inside and behind it.' },
        objects: ['toilet', 'bidet'],
        priority: 95,
      },
      {
        title: 'Ducha o bañera',
        spoken: 'Ahora la ducha. Acércate a las juntas de los azulejos.',
        en: { title: 'Shower or tub', spoken: 'Now the shower. Get close to the grout between the tiles.' },
        objects: ['shower', 'bathtub', 'shower door', 'shower curtain'],
        priority: 90,
      },
      {
        title: 'Lavamanos y espejo',
        spoken: 'Apunta al lavamanos y al espejo.',
        en: { title: 'Sink and mirror', spoken: 'Point at the sink and the mirror.' },
        objects: ['sink', 'vanity', 'faucet', 'mirror', 'medicine cabinet'],
        priority: 80,
      },
    ],
    floor: {
      title: 'Suelo',
      spoken: 'Por último, enfoca el suelo y las esquinas.',
      en: { title: 'Floor', spoken: 'Last, point at the floor and the corners.' },
      priority: FLOOR_PRIORITY,
    },
  },
  bedroom: {
    steps: [
      {
        title: 'Cama',
        spoken: 'Enfoca la cama y la ropa de cama.',
        en: { title: 'Bed', spoken: 'Point at the bed and the bedding.' },
        objects: ['bed', 'bunk bed', 'mattress', 'headboard', 'crib'],
        priority: 60,
      },
      {
        title: 'Superficies y ventanas',
        spoken: 'Enfoca las mesitas, la cómoda y las ventanas.',
        en: { title: 'Surfaces and windows', spoken: 'Point at the nightstands, the dresser and the windows.' },
        objects: ['nightstand', 'dresser', 'desk', 'wardrobe', 'window', 'window sill', 'bookshelf'],
        priority: 40,
        optional: true,
      },
    ],
    floor: {
      title: 'Suelo',
      spoken: 'Por último, apunta al suelo, incluyendo debajo de la cama si puedes.',
      en: { title: 'Floor', spoken: 'Last, point at the floor, including under the bed if you can.' },
      priority: 80,
    },
  },
  living_room: {
    steps: [
      {
        title: 'Sofá y sillones',
        spoken: 'Enfoca el sofá de cerca, incluyendo los cojines.',
        en: { title: 'Sofa and armchairs', spoken: 'Get close to the sofa, cushions included.' },
        objects: ['sofa', 'couch', 'armchair'],
        priority: 85,
      },
      {
        title: 'Mesas y superficies',
        spoken: 'Apunta a las mesas y a lo que haya encima.',
        en: { title: 'Tables and surfaces', spoken: 'Point at the tables and whatever is on them.' },
        objects: ['coffee table', 'side table', 'tv stand', 'tv', 'bookshelf', 'sideboard', 'fireplace'],
        priority: 50,
      },
    ],
    floor: {
      title: 'Suelo o alfombra',
      spoken: 'Por último, enfoca el suelo o la alfombra.',
      en: { title: 'Floor or rug', spoken: 'Last, point at the floor or the rug.' },
      priority: 60,
    },
  },
  dining_room: {
    steps: [
      {
        title: 'Mesa y sillas',
        spoken: 'Enfoca la mesa y las sillas de cerca.',
        en: { title: 'Table and chairs', spoken: 'Get close to the table and the chairs.' },
        objects: ['dining table', 'dining chair', 'sideboard'],
        priority: 60,
      },
    ],
    floor: {
      title: 'Suelo',
      spoken: 'Por último, apunta al suelo, sobre todo debajo de la mesa.',
      en: { title: 'Floor', spoken: 'Last, point at the floor, especially under the table.' },
      priority: 80,
    },
  },
  laundry: {
    steps: [
      {
        title: 'Lavadora y secadora',
        spoken: 'Abre la lavadora y apunta al tambor por dentro.',
        after: 'Ya puedes cerrarla.',
        en: { title: 'Washer and dryer', spoken: 'Open the washer and point inside the drum.', after: 'You can close it now.' },
        objects: ['washing machine', 'dryer'],
        priority: 90,
      },
      {
        title: 'Pila o fregadero',
        spoken: 'Apunta adentro de la pila.',
        en: { title: 'Utility sink', spoken: 'Point inside the utility sink.' },
        objects: ['laundry sink', 'sink'],
        priority: 50,
        optional: true,
      },
    ],
    floor: {
      title: 'Suelo',
      spoken: 'Por último, enfoca el suelo y detrás de las máquinas.',
      en: { title: 'Floor', spoken: 'Last, point at the floor and behind the machines.' },
      priority: 60,
    },
  },
  office: {
    steps: [
      {
        title: 'Escritorio',
        spoken: 'Enfoca el escritorio y lo que haya encima.',
        en: { title: 'Desk', spoken: 'Point at the desk and whatever is on it.' },
        objects: ['desk'],
        priority: 85,
      },
    ],
    floor: {
      title: 'Suelo',
      spoken: 'Por último, apunta al suelo y debajo del escritorio.',
      en: { title: 'Floor', spoken: 'Last, point at the floor and under the desk.' },
      priority: 60,
    },
  },
};

/** The template a space was built from: "bathroom-2" → "bathroom". */
export function templateKeyOf(spaceKey: string): string {
  return spaceKey.replace(/-\d+$/, '');
}

/**
 * A room's close-ups, from what its first look saw.
 *
 * Only things that were seen get a step. The ones that fit the room's share
 * of the walkthrough (`allowance`, what the plan had given it) are chosen by
 * how much they weigh on the price, then put in the order they sit along the
 * sweep — one direction, never back and forth — with the floor last.
 *
 * Null means "carry on with the fixed script": a space with no list here (a
 * closet must be opened in a fixed order; a hallway is one shot), or a look
 * that found nothing to guide by, which is usually a dark room rather than an
 * empty one.
 */
export function stepsFromSeen(
  pan: Pick<CaptureStep, 'spaceKey' | 'roomType' | 'spaceLabel' | 'en'>,
  seen: { name: string; confidence: number; frame?: number }[],
  allowance: number,
): CaptureStep[] | null {
  const table = SEEN_STEPS[templateKeyOf(pan.spaceKey)];
  if (!table) return null;

  const confident = seen.filter((o) => o.confidence >= GUIDE_AT_CONFIDENCE);
  const found = table.steps
    .map((tpl) => {
      const hits = confident.filter((o) => tpl.objects.includes(o.name));
      if (hits.length === 0) return null;
      const frames = hits.map((o) => o.frame).filter((f): f is number => typeof f === 'number');
      return { tpl, at: frames.length ? Math.min(...frames) : Number.POSITIVE_INFINITY };
    })
    .filter((x): x is { tpl: SeenStepTemplate; at: number } => x !== null);

  if (found.length === 0) return null;
  if (allowance <= 0) return [];

  const floor = { tpl: table.floor as SeenStepTemplate, at: Number.POSITIVE_INFINITY, floor: true };
  const chosen = [...found.map((f) => ({ ...f, floor: false })), floor]
    .sort((a, b) => b.tpl.priority - a.tpl.priority)
    .slice(0, allowance);

  const ordered = [
    // Along the sweep; what the scout could not place goes after what it could,
    // most important first.
    ...chosen.filter((c) => !c.floor).sort((a, b) => a.at - b.at || b.tpl.priority - a.tpl.priority),
    ...chosen.filter((c) => c.floor),
  ];

  return ordered.map(({ tpl }) => ({
    id: `${pan.spaceKey}-seen-${tpl.title.toLowerCase().normalize('NFD').replace(/[^a-z]+/g, '-')}`,
    spaceKey: pan.spaceKey,
    roomType: pan.roomType,
    spaceLabel: pan.spaceLabel,
    title: tpl.title,
    spoken: tpl.spoken,
    after: tpl.after,
    en: { ...tpl.en, spaceLabel: pan.en.spaceLabel },
    mode: 'settle' as const,
    frames: 1,
    optional: tpl.optional ?? false,
  }));
}

/**
 * The catalogue objects a close-up built from the first look is about, so its
 * row on the room's card can say what was seen there ("grasa"). Empty for a
 * fixed-script step and for the floor.
 */
export function seenObjectsFor(step: Pick<CaptureStep, 'spaceKey' | 'title'>): string[] {
  return SEEN_STEPS[templateKeyOf(step.spaceKey)]?.steps.find((t) => t.title === step.title)?.objects ?? [];
}

// ── An open walk: rooms as the person reaches them ───────────────────────────
//
// Owner's decision, 29 nov 2026 (second round): nobody lists the home before
// filming it. The walk asks where to start, films that space, asks where to go
// now, and so on until the person says "ya es todo". So the frame budget is
// not divided up front by a plan — each space gets its share when it is
// added, from whatever is left, and nobody knows yet how many are coming.

/**
 * Held back while a secondary space is given its close-ups, for what the
 * person still has to show: a bedroom keeps its full set only while this much
 * is still free afterwards. Three spaces at sweep + one close-up — with six,
 * a two-bed, two-bath flat with a living and a dining room ran out before the
 * dining room. A hypothesis, named like the time constants, not a measurement.
 */
export const OPEN_RESERVE_FRAMES = 9;

/**
 * Kept free for "¿Me salté algo? Enséñamelo" at the review. Every pointed
 * frame is one more, and a walk that had used all 36 would have nowhere to put
 * it: the server refuses the 37th, and with it the whole quote.
 */
export const POINTING_RESERVE_FRAMES = 2;

/** What an open walk may spend on spaces. */
export const OPEN_WALK_FRAMES = MAX_GUIDED_FRAMES - POINTING_RESERVE_FRAMES;

/** The first free key for another space of a kind: "bathroom-2" once "bathroom-1" exists. */
export function nextSpaceKey(taken: Pick<CaptureStep, 'spaceKey'>[], templateKey: string): { key: string; n: number } {
  const keys = new Set(taken.map((s) => s.spaceKey));
  let n = 1;
  while (keys.has(`${templateKey}-${n}`)) n += 1;
  return { key: `${templateKey}-${n}`, n };
}

export interface OpenSpace {
  steps: CaptureStep[];
  /** Cut down to fit what is left of the walk. Said on screen, never silently. */
  lightened: boolean;
}

/**
 * The steps for one more space of an open walk, cut to `framesLeft` — or null
 * when not even its sweep fits, so the chooser can say so instead of filming
 * a room the price will not see.
 *
 * buildPlan's order of sacrifice, one space at a time:
 *
 *   - A secondary space keeps its full set only while OPEN_RESERVE_FRAMES stay
 *     free afterwards; otherwise its sweep and one close-up; otherwise its
 *     sweep alone. A bedroom's sweep already shows most of what it costs.
 *   - A kitchen or bathroom keeps everything that fits, optional shots going
 *     first: they carry most of the labour and most of the difference
 *     between homes.
 *   - A closet goes whole or not at all. Closed, open, top and bottom are only
 *     worth anything as a set.
 */
export function openSpace(templateKey: string, taken: Pick<CaptureStep, 'spaceKey'>[], framesLeft: number): OpenSpace | null {
  const template = SPACE_BY_KEY.get(templateKey);
  if (!template) return null;
  const { key, n } = nextSpaceKey(taken, templateKey);
  const all = spaceSteps(
    template,
    key,
    n > 1 ? `${template.label} ${n}` : template.label,
    n > 1 ? `${template.labelEn} ${n}` : template.labelEn,
  );
  const sweep = all.filter((p) => p.step.mode === 'pan');
  const done = (list: Planned[]) => ({ steps: list.map((p) => p.step), lightened: list.length < all.length });

  if (framesOf(sweep) > framesLeft || framesLeft <= 0) return null;

  if (template.keepWhole) {
    if (framesOf(all) <= framesLeft) return done(all);
    // No sweep to keep: a closet is the set or nothing.
    if (sweep.length === 0) return null;
    const list = [...all];
    for (let i = list.length - 1; i >= 0 && framesOf(list) > framesLeft; i--) {
      if (list[i].step.optional) list.splice(i, 1);
    }
    for (let i = list.length - 1; i >= 0 && framesOf(list) > framesLeft; i--) {
      if (list[i].step.mode !== 'pan') list.splice(i, 1);
    }
    return done(list);
  }

  if (framesOf(all) + OPEN_RESERVE_FRAMES <= framesLeft) return done(all);
  const light = all.filter((p) => p.keep);
  if (framesOf(light) <= framesLeft) return done(light);
  return done(sweep);
}

/** Words for spaces the shared room vocabulary does not have. */
const CLOSET_WORDS = /\b(armarios?|closets?|roperos?|despensa|alacena|wardrobe|pantry)\b/;
const LAUNDRY_WORDS = /\b(lavadero|lavanderia|cuarto de lavado|laundry)\b/;

/**
 * Which kind of space a spoken answer names: "vamos al baño", "la cocina",
 * "the bedroom". Null when it names none — the person is talking to someone
 * else, or about something else.
 *
 * Any kind can be chosen any number of times; "baño dos" is simply the next
 * bathroom. There is nothing to choose among, only something to add.
 */
export function templateFromSpeech(heard: string): string | null {
  const text = normalize(heard);
  if (!text) return null;
  if (CLOSET_WORDS.test(text)) return 'closet';
  if (LAUNDRY_WORDS.test(text)) return 'laundry';
  const type = findRoom(text);
  if (!type) return null;
  if (type === 'stairs' || type === 'hallway') return 'hallway';
  return SPACE_TEMPLATES.find((t) => t.roomType === type && t.key !== 'closet' && t.key !== 'other')?.key ?? null;
}
