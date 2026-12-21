import { findRoom, normalize } from '../vision/voice-commands';
import type { ProductPreference } from '../vision/types';
import type { Lang } from './lang';

export type { ProductPreference };

/**
 * The talking half of the walkthrough: what the bot says between shots, and
 * how it understands the answer — in Spanish and in English.
 *
 * The person is holding a phone up at a room, often with a fridge door in the
 * other hand. They cannot read a card and tap "Sí" at the same time, so every
 * question is also said out loud and can be answered out loud. The buttons
 * stay — a browser without speech recognition (Firefox) still needs them —
 * but they are the fallback, not the conversation.
 *
 * Understanding is deliberately small: yes, no, and "carry on". Anything else
 * is ignored rather than guessed at, because a misheard "sí" adds minutes to
 * somebody's bill.
 *
 * The answers are understood in BOTH languages whichever one the bot speaks.
 * Households here switch mid-sentence — "yes, a fondo" — and refusing a
 * perfectly clear "yes" because the walk started in Spanish would be the app
 * being pedantic at the customer's expense.
 */

const YES = [
  // Spanish
  'si', 'claro', 'dale', 'vale', 'bueno', 'okay', 'ok', 'correcto', 'porfa', 'perfecto', 'exacto', 'obvio',
  // English
  'yes', 'yeah', 'yep', 'sure', 'absolutely', 'definitely', 'correct', 'please',
];
const YES_PHRASES = ['por favor', 'de acuerdo', 'me parece bien', 'claro que si', 'of course', 'go ahead', 'sounds good'];
const NO = ['no', 'nada', 'tampoco', 'nope', 'nah', 'negativo', 'negative'];
const NO_PHRASES = [
  'no gracias', 'mejor no', 'para nada', 'claro que no',
  'no thanks', 'no thank you', 'not really', 'not now', 'no need', 'not needed',
];
/** Said by somebody thinking, not answering. */
const UNSURE = [/\bno se\b/, /\bno estoy segur/, /\bdon'?t know\b/, /\bnot sure\b/, /\bmaybe\b/, /\bquizas?\b/];

/**
 * "Sigue", "next" — get on with the walkthrough, whatever is unanswered.
 *
 * Not "done" and not "carry on": the bot says those itself ("Noted, let's
 * carry on"), and anything the bot says must not be an instruction to it.
 */
const CONTINUE = ['seguir', 'sigue', 'siguiente', 'continuar', 'continua', 'continuemos', 'adelante', 'listo', 'continue', 'next', 'skip'];
const CONTINUE_PHRASES = ['move on', 'go on', 'keep going'];
/** "La semana siguiente", "next week": a day, not "move on". */
const NAMES_A_WEEK = /\b(next|proxima|siguiente) (week|semana)\b|\bsemana siguiente\b/;

/**
 * True for yes, false for no, null for anything that is not clearly one.
 *
 * "No sé" is not a no. "Sí, pero no el horno" is not anything. Both come back
 * null and the question stays open, which costs one more tap; reading either
 * as an answer costs minutes the customer did not agree to, or work they
 * wanted and will not get.
 */
export function parseYesNo(heard: string): boolean | null {
  const text = normalize(heard);
  if (!text) return null;
  if (UNSURE.some((re) => re.test(text))) return null;

  const words = text.split(' ');
  const yes = words.some((w) => YES.includes(w)) || YES_PHRASES.some((p) => text.includes(p));
  const no = words.some((w) => NO.includes(w)) || NO_PHRASES.some((p) => text.includes(p));

  if (yes && !no) return true;
  if (no && !yes) return false;
  // "No, gracias" contains no yes-word; "sí, no hay problema" does contain
  // both. Mixed answers are only trusted when the phrase itself is a known no.
  if (no && NO_PHRASES.some((p) => text.includes(p))) return false;
  return null;
}

/** True when the person asked to move on rather than answer. */
export function wantsToContinue(heard: string): boolean {
  const text = normalize(heard);
  if (NAMES_A_WEEK.test(text)) return false;
  return text.split(' ').some((w) => CONTINUE.includes(w)) || CONTINUE_PHRASES.some((p) => text.includes(p));
}

/**
 * Spoken between questions. Kept here so the tests can check them.
 *
 * None of these may contain an answer. The phone's speaker reaches its own
 * microphone, and the guard against hearing itself is a timer: a result that
 * lands a second after the phone stops talking gets through. "¿Por encima, a
 * fondo o de mudanza?" heard back would book a move-out clean. So the options
 * are on the screen, where the person is already looking once the filming is
 * over, and the spoken question only asks.
 */
export const SAY_CHAT = {
  es: {
    /** After the last answer given by voice, as the walk resumes. */
    moveOn: 'Anotado, seguimos.',
    /** The closing questions, once the rooms are done. */
    when: '¿Qué día te vendría bien la limpieza?',
    products: '¿Con qué productos prefieres que limpiemos?',
    tools: '¿Tienes aspiradora y trapeador que podamos usar, o los traemos nosotros?',
    depth: '¿Y qué tipo de limpieza quieres?',
    closing: 'Muy bien, gracias.',
    /**
     * When the person ends the walk. Not "ya está todo": that is how people
     * end it, and the phone would be repeating the command it just obeyed.
     */
    done: 'Gracias, con esto puedo calcular el precio.',
    /** About the home, before products, day and tools. */
    kids: '¿Viven niños en la casa?',
    pets: '¿Tienes mascotas?',
    frequency: '¿Cada cuánto se limpia la casa?',
  },
  en: {
    moveOn: 'Noted, let us carry on.',
    when: 'What day would work for the cleaning?',
    products: 'What products would you like us to use?',
    tools: 'Do you have a vacuum and a mop we can use, or should we bring ours?',
    depth: 'And what kind of cleaning would you like?',
    closing: 'Great, thank you.',
    done: 'Thank you, this is what I need for the price.',
    kids: 'Do any children live in the home?',
    pets: 'Do you have any pets?',
    frequency: 'How often does the home get cleaned?',
  },
} as const;

/**
 * Words that drive the camera while a step is open, per language.
 *
 * A command has to be a word nobody says by accident. `ya`, `ahora`, `ok`
 * used to be here and are gone: the phone said them in its own instructions,
 * and people say them constantly to whoever is with them. The same rule holds
 * in English — no "okay", no "now".
 */
export const COMMANDS: Record<Lang, { capture: string[]; skip: string[]; repeat: string[] }> = {
  // "siguiente" / "next" keep what is in front of the camera and move on: the
  // walkthrough is a video now, and the button that says "Siguiente" does the
  // same. Skipping is said as skipping. "Repite" says the instruction again.
  es: {
    capture: ['listo', 'foto', 'toma', 'dale', 'ready', 'siguiente'],
    skip: ['saltar', 'salta', 'no tengo', 'no hay', 'pasa', 'skip'],
    repeat: ['repite', 'repitelo', 'repitemelo', 'repeat'],
  },
  en: {
    capture: ['ready', 'shoot', 'snap', 'capture', 'photo', 'next'],
    skip: ['skip', "don't have", 'dont have', 'none', 'pass'],
    repeat: ['repeat', 'say again', 'say that again', 'repite'],
  },
};

/**
 * What the walk says while it waits for the person (owner's decision, 30 nov
 * 2026, after a real kitchen: "no está esperando"). Nothing moves on by the
 * clock any more. A sweep starts when the person says they are at the
 * doorway; a close-up is taken when they point and hold still, or say so.
 *
 * The words that move it on ("listo", "siguiente") are on the screen only,
 * never said: the phone would hear itself say them and move on by itself.
 */
export const SAY_WAIT: Record<Lang, { atDoor: string; go: string; remind: string }> = {
  es: {
    atDoor: 'Avísame cuando estés en la puerta.',
    go: 'Bien. Gira despacio.',
    remind: 'Tómate tu tiempo. Cuando lo tengas delante, quédate quieto un segundo.',
  },
  en: {
    atDoor: 'Tell me when you are at the doorway.',
    go: 'Good. Turn slowly.',
    remind: 'Take your time. When it is in front of you, hold still for a second.',
  },
};

/**
 * What the walk says as it opens and between spaces (owner's decision, 29 nov
 * 2026): a greeting, the person's name, "¿por qué parte empezamos?", and after
 * each space "¿a dónde vamos ahora?" until they say it is everything.
 *
 * Never a room's name and never "ya es todo". What is heard while the chooser
 * is open adds a room or ends the walk, and a phone that said "¿la cocina o el
 * baño?" could hear itself and choose. The options are on the screen.
 */
export const SAY_CHOOSE: Record<
  Lang,
  {
    askName: string;
    greet: (name: string | null) => string;
    next: string;
    more: string;
    looking: string;
    /** As the room's labels come up: what it saw is on the screen, not said. */
    seen: string;
  }
> = {
  es: {
    askName: '¡Hola! Antes de empezar, ¿cómo te llamas?',
    greet: (name) =>
      `${name ? `Hola, ${name}. ` : ''}Empezamos cuando quieras. ¿Por qué parte de la casa quieres empezar? Dímelo o tócalo en la pantalla.`,
    next: 'Terminamos aquí. ¿A dónde vamos ahora?',
    /** Opened again from the review, for a space that was left out. */
    more: '¿Qué espacio falta?',
    looking: 'Déjame ver qué hay.',
    seen: 'Esto es lo que vi.',
  },
  en: {
    askName: 'Hi! Before we start, what is your name?',
    greet: (name) =>
      `${name ? `Hi, ${name}. ` : ''}We can start whenever you like. Which part of the home do you want to start with? Tell me or tap it on the screen.`,
    // Not "which space next?": "next" moves the walk on, and the phone hears itself.
    next: 'We are finished here. Where do we go now?',
    more: 'Which space is missing?',
    looking: 'Let me see what is here.',
    seen: 'Here is what I saw.',
  },
};

/**
 * "Ya es todo", "that's all": every space has been shown.
 *
 * Only listened for while the chooser is open, and only once something has
 * been filmed. "Terminamos" is deliberately not one of them: the bot says
 * "Terminamos aquí" itself after every room.
 */
const FINISH_WALK =
  /\b(ya es todo|eso es todo|es todo|ya esta todo|eso seria todo|ya no hay mas|no hay mas|nada mas|that'?s all|that is all|that'?s it|that is it|that'?s everything|that is everything|all done|nothing else)\b/;

export function wantsToFinishWalk(heard: string): boolean {
  return FINISH_WALK.test(normalize(heard));
}

/** Particles that live inside names: "José de la Cruz", "Van der Berg". */
const NAME_PARTICLES = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'da', 'do', 'dos', 'van', 'von', 'der', 'di', 'le']);

/**
 * Words that are never somebody's name: the question itself, greetings,
 * answers, fillers, and the walk's own commands. The question has to be in
 * here — "¿cómo te llamas?" heard back is three words, and three words is a
 * perfectly good name.
 */
const NOT_A_NAME = new Set([
  // The question and the greeting, both languages.
  'como', 'te', 'llamas', 'llamo', 'cual', 'es', 'tu', 'su', 'nombre', 'antes', 'empezar', 'empezamos', 'hola',
  'what', 'whats', "what's", 'is', 'your', 'name', 'before', 'we', 'start', 'hi', 'hello', 'hey',
  // Answers and fillers.
  'si', 'no', 'ok', 'okay', 'vale', 'claro', 'bueno', 'gracias', 'eh', 'este', 'pues', 'mira', 'oye', 'ya', 'nada',
  'yes', 'yeah', 'nope', 'sure', 'thanks', 'thank', 'you', 'um', 'uh', 'well',
  'prefiero', 'decirlo', 'decir', 'quiero', 'paso', 'pass', 'skip', 'rather', 'not', 'say',
  // The walk's own words.
  'listo', 'siguiente', 'saltar', 'foto', 'toma', 'dale', 'ready', 'next', 'photo', 'todo', 'all', 'done',
  'tienes', 'mascotas', 'ninos', 'casa', 'parte', 'cuando', 'quieras', 'que', 'por', 'el', 'un', 'una', 'me', 'mi',
  'yo', 'soy', 'the', 'a', 'an', 'it', 'its', "it's", 'this', 'that', 'my', 'i', 'im', "i'm", 'call',
  // Everything else the walk says, which the tests pass through here too.
  'anotado', 'seguimos', 'muy', 'bien', 'noted', 'let', 'us', 'carry', 'on', 'great',
]);

/** "Me llamo Ana", "soy Luis", "my name is Ana", or just "Ana". */
const NAME_PREFIX = /^(?:hola |hi |hello )?(?:me llamo|mi nombre es|yo soy|soy|my name is|my name's|i am|i'm|it's|it is|this is|call me) (.+)$/;

/**
 * The person's name, from what they said or typed — or null when it is not
 * clearly a name.
 *
 * Only for the greeting ("Hola, Ana") and for the company's lead. It never
 * reaches the model or the price: the price comes from what the camera saw,
 * never from who the customer is.
 */
export function parseName(heard: string): string | null {
  const raw = heard.replace(/[.,;:!?¿¡"()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  const said = normalize(raw).split(' ');
  const prefixed = said.join(' ').match(NAME_PREFIX);
  // The same words in their original spelling, so "José" keeps its accent.
  const from = prefixed ? said.length - prefixed[1].split(' ').length : 0;
  const words = said.slice(from);
  const original = raw.split(' ').slice(from);

  if (words.length === 0 || words.length > 4 || original.length !== words.length) return null;
  if (NAME_PARTICLES.has(words[0]) || NAME_PARTICLES.has(words[words.length - 1])) return null;
  if (words.some((w) => !/^[a-z'-]+$/.test(w) || NOT_A_NAME.has(w))) return null;
  if (words.join(' ').length > 30) return null;
  // A room is an answer to a different question.
  if (findRoom(words.join(' '))) return null;

  return original
    .map((w, i) => (i > 0 && NAME_PARTICLES.has(words[i]) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

// ── The closing chat ─────────────────────────────────────────────────────────
//
// Asked once the rooms are filmed: who lives there (children, pets), how often
// it is cleaned, with what, when, and with whose vacuum. None of it changes
// the minutes. All of it is what the company would ask on the phone before
// agreeing to a time — asked here, it arrives with the lead instead of
// costing a call.

export type WhenPreference = 'asap' | 'this_week' | 'next_week' | 'date';
export type TimeOfDay = 'morning' | 'afternoon' | 'any';
/** Whose vacuum and mop. */
export type ToolsPreference = 'customer' | 'bring';
export type PetsAnswer = 'none' | 'dog' | 'cat' | 'both' | 'other';
/** How often the home gets cleaned now, by whoever cleans it. */
export type CleaningFrequency = 'weekly' | 'biweekly' | 'monthly' | 'rarely';

/**
 * What the customer said in the closing chat.
 *
 * Children, pets and how often the home is cleaned (owner's decision, 29 nov
 * 2026) are for the company and the crew — which products, which doors to
 * keep shut, what to expect at the door. None of it changes the price. The
 * dirt is priced from what the camera saw; pricing from who lives there is
 * pricing from personal data, which New York requires to be declared next to
 * the price (see CLAUDE.md).
 */
export interface VisitDetails {
  when?: WhenPreference;
  /** YYYY-MM-DD, when `when` is 'date'. */
  date?: string;
  timeOfDay?: TimeOfDay;
  products?: ProductPreference;
  tools?: ToolsPreference;
  kids?: boolean;
  pets?: PetsAnswer;
  frequency?: CleaningFrequency;
}

export const WHEN_LABELS: Record<Lang, Record<WhenPreference, string>> = {
  es: { asap: 'Lo antes posible', this_week: 'Esta semana', next_week: 'La semana que viene', date: 'Elegir día' },
  en: { asap: 'As soon as possible', this_week: 'This week', next_week: 'Next week', date: 'Pick a day' },
};
export const TIME_LABELS: Record<Lang, Record<TimeOfDay, string>> = {
  es: { morning: 'Por la mañana', afternoon: 'Por la tarde', any: 'Me da igual la hora' },
  en: { morning: 'In the morning', afternoon: 'In the afternoon', any: 'Any time' },
};
export const PRODUCT_LABELS: Record<Lang, Record<ProductPreference, string>> = {
  es: { standard: 'Los normales', eco: 'Ecológicos', unscented: 'Sin olor', own: 'Uso los míos' },
  en: { standard: 'The usual', eco: 'Eco-friendly', unscented: 'Unscented', own: 'I will use mine' },
};
export const TOOLS_LABELS: Record<Lang, Record<ToolsPreference, string>> = {
  es: { customer: 'Tengo, pueden usarlos', bring: 'Tráiganlos ustedes' },
  en: { customer: 'I have them, use mine', bring: 'Please bring yours' },
};
export const KIDS_LABELS: Record<Lang, Record<'yes' | 'no', string>> = {
  es: { yes: 'Sí, hay niños', no: 'No hay niños' },
  en: { yes: 'Yes, there are kids', no: 'No kids' },
};
export const PET_LABELS: Record<Lang, Record<PetsAnswer, string>> = {
  es: { none: 'No tengo', dog: 'Perro', cat: 'Gato', both: 'Perro y gato', other: 'Otra mascota' },
  en: { none: 'No pets', dog: 'Dog', cat: 'Cat', both: 'Dog and cat', other: 'Another pet' },
};
export const FREQUENCY_LABELS: Record<Lang, Record<CleaningFrequency, string>> = {
  es: { weekly: 'Cada semana', biweekly: 'Cada dos semanas', monthly: 'Una vez al mes', rarely: 'Hace tiempo que no' },
  en: { weekly: 'Every week', biweekly: 'Every two weeks', monthly: 'Once a month', rarely: 'Not in a while' },
};

/**
 * Whether children live there. A number is a yes ("dos"); the bare word is
 * not, because the question says it ("¿Viven niños en la casa?").
 */
export function parseKids(heard: string): boolean | null {
  const t = normalize(heard);
  if (/\b(no hay ninos|no tengo (hijos|ninos)|no tenemos (hijos|ninos)|sin ninos|ninguno|no kids|no children|none)\b/.test(t)) {
    return false;
  }
  if (/\b(tengo|tenemos) (un |una |dos |tres |cuatro |\d+ )?(hijos?|hijas?|ninos?|ninas?|bebes?|nenes?)\b/.test(t)) return true;
  if (/\b(i|we) have (a |one |two |three |four |\d+ )?(kids?|children|child|baby|babies|toddlers?)\b/.test(t)) return true;
  if (/\b(un|una|uno|dos|tres|cuatro|cinco|one|two|three|four|five|[1-9])\b/.test(t) && !/\bno\b/.test(t)) return true;
  return parseYesNo(t);
}

const DOG_WORDS = /\b(perros?|perritos?|perras?|cachorros?|dogs?|puppy|puppies)\b/;
const CAT_WORDS = /\b(gatos?|gatitos?|gatas?|cats?|kittens?|kitty)\b/;
const OTHER_PETS = /\b(pajaros?|loros?|conejos?|hamsters?|peces|pez|tortugas?|cuyos?|birds?|parrots?|rabbits?|bunny|fish|turtles?|guinea pigs?)\b/;

/**
 * Which pets. A plain "sí" is not an answer: it says nothing about which, and
 * the options are on the screen. "No tengo perro" is a no, "no, pero tengo un
 * gato" is a cat.
 */
export function parsePets(heard: string): PetsAnswer | null {
  const t = normalize(heard);
  const denied = /^(no|nop|nope|ninguna|ninguno|none|sin)\b/.test(t) || /\b(no tengo|no tenemos|no hay|don'?t have|do not have|no pets)\b/.test(t);
  if (denied && !/\b(pero|but)\b/.test(t)) return 'none';
  const dog = DOG_WORDS.test(t);
  const cat = CAT_WORDS.test(t);
  if (dog && cat) return 'both';
  if (dog) return 'dog';
  if (cat) return 'cat';
  if (OTHER_PETS.test(t)) return 'other';
  return parseYesNo(t) === false ? 'none' : null;
}

/** How often the home is cleaned: "cada dos semanas", "once a month", "hace tiempo que no". */
export function parseFrequency(heard: string): CleaningFrequency | null {
  const t = normalize(heard);
  if (
    /\b(cada (dos|2) semanas|cada (quince|15) dias|quincenal\w*|dos veces al mes|every (two|2|other) weeks?|biweekly|twice a month)\b/.test(t)
  ) {
    return 'biweekly';
  }
  if (
    /\b(cada semana|todas las semanas|semanal\w*|\w+ veces (a|por) (la )?semana|todos los dias|a diario|every week|weekly|once a week|\w+ times a week|every day|daily)\b/.test(
      t,
    )
  ) {
    return 'weekly';
  }
  if (/\b(cada mes|una vez al mes|mensual\w*|every month|monthly|once a month)\b/.test(t)) return 'monthly';
  if (
    /\b(hace (tiempo|mucho|meses|un ano|anos)|casi nunca|nunca|rara vez|de vez en cuando|not in a while|a long time|rarely|never|hardly ever|once in a while)\b/.test(
      t,
    )
  ) {
    return 'rarely';
  }
  return null;
}

/** "esta semana por la mañana", "next week in the afternoon" — either part, both, or neither. */
export function parseWhen(heard: string): { when?: WhenPreference; timeOfDay?: TimeOfDay } {
  const t = normalize(heard);
  const out: { when?: WhenPreference; timeOfDay?: TimeOfDay } = {};
  if (/\b(lo antes posible|cuanto antes|lo mas pronto|urgente|pronto|as soon as possible|asap|soon|urgent|right away)\b/.test(t)) {
    out.when = 'asap';
  } else if (/\b(proxima semana|semana que viene|siguiente semana|semana siguiente|next week)\b/.test(t)) {
    out.when = 'next_week';
  } else if (/\b(esta semana|this week)\b/.test(t)) {
    out.when = 'this_week';
  }
  if (/\b(por|en) la manana\b|\bmorning\b/.test(t)) out.timeOfDay = 'morning';
  else if (/\b(por|en) la tarde\b|\bafternoon\b/.test(t)) out.timeOfDay = 'afternoon';
  else if (/\b(me da igual|da igual|cualquier hora|any ?time|doesn'?t matter|don'?t mind|whenever)\b/.test(t)) {
    out.timeOfDay = 'any';
  }
  return out;
}

export function parseProducts(heard: string): ProductPreference | null {
  const t = normalize(heard);
  if (/\b(los mios|las mias|mis productos|tengo los mios|uso los mios|my own|mine|our own)\b/.test(t)) return 'own';
  if (/\b(sin olor|sin perfume|sin fragancia|neutros?|unscented|fragrance[ -]free|scent[ -]free|no smell|no scent)\b/.test(t)) {
    return 'unscented';
  }
  if (/\b(ecologic\w*|eco\w*|naturales?|natural|green|non[ -]toxic)\b/.test(t)) return 'eco';
  if (/\b(normales?|los de siempre|cualquiera|da igual|usual|regular|standard|whatever)\b/.test(t)) return 'standard';
  return null;
}

export function parseTools(heard: string): ToolsPreference | null {
  const t = normalize(heard);
  // "No tengo" before "tengo", "don't have" before "have": the longer phrase
  // carries the meaning.
  if (
    /\b(no tengo|no hay|traiganlos|traiganlas|traigan|traelos|los traen|traiganla|don'?t have|do not have|bring them|bring yours|bring your own|please bring|you bring)\b/.test(
      t,
    )
  ) {
    return 'bring';
  }
  if (/\b(tengo|si hay|pueden usar|usen los mios|usen las mias|i have|we have|i do|we do|use mine|use ours|you can use)\b/.test(t)) {
    return 'customer';
  }
  const yes = parseYesNo(t);
  return yes === true ? 'customer' : yes === false ? 'bring' : null;
}

/** The depth of clean, from the closing question. Slugs match the services. */
export function parseDepth(heard: string): string | null {
  const t = normalize(heard);
  if (/\b(mudanza|entrega|vacia|vacio|move[ -]out|moving out|moving|empty)\b/.test(t)) return 'move-out-cleaning';
  if (/\b(a fondo|profunda|profundo|completa|completo|deep|thorough|top to bottom)\b/.test(t)) return 'deep-cleaning';
  if (/\b(por encima|normal|mantenimiento|basica|basico|ligera|ligero|standard|regular|light|basic|upkeep)\b/.test(t)) {
    return 'house-cleaning';
  }
  return null;
}

/** "2026-12-03" as a person says it: "jueves 3 de diciembre". */
export function spokenDate(iso: string): string {
  const day = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(day.getTime())) return iso;
  try {
    return day.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' }).replace(',', '');
  } catch {
    return iso;
  }
}

/**
 * One paragraph for the company: what the customer said in the closing chat.
 * Undefined when they said nothing, so an empty sentence never reaches a lead.
 *
 * Always Spanish, whatever the customer spoke: it is read by the company, not
 * by the customer, and the company that reads it today reads Spanish. A
 * tenant that works in English is a setting for later, not a guess now.
 */
export function visitNote(details: VisitDetails): string | undefined {
  const parts: string[] = [];
  const labels = { when: WHEN_LABELS.es, time: TIME_LABELS.es, products: PRODUCT_LABELS.es };

  const day =
    details.when === 'date' && details.date
      ? `el ${spokenDate(details.date)}`
      : details.when && details.when !== 'date'
        ? labels.when[details.when].toLowerCase()
        : undefined;
  const time = details.timeOfDay && details.timeOfDay !== 'any' ? labels.time[details.timeOfDay].toLowerCase() : undefined;
  if (day || time) parts.push(`Día: ${[day, time].filter(Boolean).join(', ')}.`);

  if (details.products) {
    parts.push(
      details.products === 'own'
        ? 'Productos: usa los del cliente.'
        : `Productos: ${labels.products[details.products].toLowerCase()}.`,
    );
  }
  if (details.tools) {
    parts.push(
      details.tools === 'customer'
        ? 'Aspiradora y trapeador: los tiene el cliente.'
        : 'Aspiradora y trapeador: hay que llevarlos.',
    );
  }
  if (details.kids !== undefined) parts.push(`Niños en casa: ${details.kids ? 'sí' : 'no'}.`);
  if (details.pets) parts.push(`Mascotas: ${PET_NOTE[details.pets]}.`);
  if (details.frequency) parts.push(`Cada cuánto se limpia: ${FREQUENCY_LABELS.es[details.frequency].toLowerCase()}.`);

  return parts.length ? parts.join(' ') : undefined;
}

const PET_NOTE: Record<PetsAnswer, string> = {
  none: 'no',
  dog: 'perro',
  cat: 'gato',
  both: 'perro y gato',
  other: 'otra mascota',
};

/**
 * A question as it is said out loud: the question, then what a yes costs.
 *
 * The card shows the minutes in small print. Said aloud it has to be part of
 * the sentence, or a hands-free yes is a yes to an amount nobody heard.
 */
export function spokenQuestion(q: { prompt: string; extraMinutes: number }, lang: Lang = 'es'): string {
  if (q.extraMinutes <= 0) return q.prompt;
  return lang === 'en'
    ? `${q.prompt} That is about ${q.extraMinutes} more minutes.`
    : `${q.prompt} Serían unos ${q.extraMinutes} minutos más.`;
}
