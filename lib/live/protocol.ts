import type { Lang } from '../capture/lang';
import {
  parseDepth,
  parseYesNo,
  type CleaningFrequency,
  type PetsAnswer,
  type TimeOfDay,
  type ToolsPreference,
  type VisitDetails,
  type WhenPreference,
} from '../capture/conversation';
import { SPACE_TEMPLATES } from '../capture/guide';
import type { ProductPreference } from '../vision/types';

/**
 * The live conversation's contract (owner's decision, 1 dec 2026: "como
 * cuando estamos hablando en vivo tú y yo").
 *
 * A real-time voice model talks and listens; the walkthrough still decides.
 * The model never moves anything itself: it asks for an action through one
 * of the tools below, and the walkthrough checks it against what is on the
 * screen right now before doing it. What it is told comes as STATE messages
 * built here, from the same state the screen shows.
 *
 * Three things the model is never trusted with, whatever it says:
 *
 *   - The price. It is not told one, cannot set one, and is instructed never
 *     to estimate one. The minutes and the money stay in estimate.ts.
 *   - An answer that changes the job. A "sí" to "¿el horno por dentro?" adds
 *     minutes to somebody's bill, so the model's word is checked against
 *     what the person was heard saying (the transcript), with the same
 *     parsers the rest of the walkthrough uses. Unclear is refused, with a
 *     reason the model can act on: ask again, or tap it on the screen.
 *   - Who the company is. No name: the walkthrough is the engine's, and the
 *     day it talks on another company's page it must not introduce itself as
 *     Klaudy (see lib/config/engine.ts).
 */

// ── What the walkthrough looks like right now ───────────────────────────────

export type LiveStage = 'hello' | 'choose' | 'guiding' | 'looking' | 'questions' | 'review' | 'chat' | 'depth' | 'other';

/** The closing questions the model can record, in the order they are asked. */
export type LiveChatTopic = 'kids' | 'pets' | 'frequency' | 'products' | 'when' | 'tools';

export interface LiveQuestion {
  id: string;
  prompt: string;
  /** Minutes a yes adds. Above zero, the answer changes the job and is checked. */
  extraMinutes: number;
  answered: boolean;
}

export interface LiveSnapshot {
  stage: LiveStage;
  lang: Lang;
  /** Where the chooser was opened from. */
  chooseFrom?: 'start' | 'space' | 'review';
  /** Spaces filmed so far, by name. */
  filmed?: string[];
  /** Kinds of space that still fit in the walk (template keys). */
  kinds?: string[];
  /** The step on screen. */
  space?: string;
  stepTitle?: string;
  instruction?: string;
  stepNumber?: number;
  stepCount?: number;
  mode?: 'pan' | 'settle';
  sweeping?: boolean;
  optional?: boolean;
  /** Questions about the space being left. */
  questions?: LiveQuestion[];
  /** The space being left did not look like what was asked for. */
  mismatch?: { saw: string; space: string } | null;
  /** The closing question open now. */
  chatTopic?: LiveChatTopic | null;
}

// ── What the model may ask for ──────────────────────────────────────────────

export type LiveAction =
  | { type: 'name'; name: string | null }
  | { type: 'choose'; kind: string }
  | { type: 'finish' }
  | { type: 'sweep' }
  | { type: 'shot' }
  | { type: 'skip' }
  | { type: 'answer'; id: string; yes: boolean }
  | { type: 'continue' }
  | { type: 'mismatch'; choice: 'redo' | 'remove' | 'keep' }
  | { type: 'detail'; detail: Partial<VisitDetails> }
  | { type: 'service'; slug: string }
  | { type: 'review' };

export type ToolCheck = { ok: true; action: LiveAction } | { ok: false; reason: string };

const SERVICES = ['house-cleaning', 'deep-cleaning', 'move-out-cleaning'] as const;
const PETS: PetsAnswer[] = ['none', 'dog', 'cat', 'both', 'other'];
const FREQUENCIES: CleaningFrequency[] = ['weekly', 'biweekly', 'monthly', 'rarely'];
const PRODUCTS: ProductPreference[] = ['standard', 'eco', 'unscented', 'own'];
const WHENS: Exclude<WhenPreference, 'date'>[] = ['asap', 'this_week', 'next_week'];
const TIMES: TimeOfDay[] = ['morning', 'afternoon', 'any'];
const TOOLS: ToolsPreference[] = ['customer', 'bring'];

/** Every kind of space, as the chooser offers them. */
export const SPACE_KINDS = SPACE_TEMPLATES.map((t) => t.key);

function fn(name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) {
  return {
    type: 'function' as const,
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
  };
}

/**
 * The tools, as the Realtime API takes them. Every one is a request; the
 * walkthrough answers each with {ok:true} and what to say next, or
 * {ok:false, reason}.
 */
export const LIVE_TOOLS = [
  fn('set_name', 'Record the name the person just told you.', {
    name: { type: 'string', description: 'Their first name, as they said it.' },
  }, ['name']),
  fn('skip_name', 'The person would rather not give a name.'),
  fn('choose_space', 'Go to the space the person said they are going to show now.', {
    kind: {
      type: 'string',
      enum: SPACE_KINDS,
      description: SPACE_TEMPLATES.map((t) => `${t.key} = ${t.label} / ${t.labelEn}`).join('; '),
    },
  }, ['kind']),
  fn('finish_walk', 'The person said they have shown every space ("ya es todo").'),
  fn('start_sweep', 'The person is at the doorway and ready: start the slow sweep of the room.'),
  fn('take_shot', 'Take the close-up now. Only when the person says it is ready, or a camera check clearly shows the target. During a sweep, ends it early.'),
  fn('skip_step', 'Skip the current step: that thing is not in this home, or the person wants to skip it.'),
  fn('answer_question', 'Record a clear yes or no to one of the open questions.', {
    question_id: { type: 'string', description: 'The id given in the STATE message.' },
    answer: { type: 'string', enum: ['yes', 'no'] },
  }, ['question_id', 'answer']),
  fn('continue_walk', 'Move on: the questions about this space are done, or the person wants to continue.'),
  fn('room_mismatch_choice', 'What to do with a space that did not look like what was asked for.', {
    choice: { type: 'string', enum: ['redo', 'remove', 'keep'] },
  }, ['choice']),
  fn('set_home_detail', 'Record an answer to a closing question about the home or the visit. These never change the price.', {
    kids: { type: 'boolean', description: 'Children live in the home.' },
    pets: { type: 'string', enum: PETS },
    frequency: { type: 'string', enum: FREQUENCIES, description: 'How often the home is cleaned now.' },
    products: { type: 'string', enum: PRODUCTS },
    when: { type: 'string', enum: WHENS },
    time_of_day: { type: 'string', enum: TIMES },
    tools: { type: 'string', enum: TOOLS, description: 'customer = they have a vacuum and mop to use; bring = the crew brings them.' },
  }),
  fn('choose_service', 'Record the type of cleaning the person chose.', {
    service: { type: 'string', enum: [...SERVICES], description: 'house-cleaning = por encima; deep-cleaning = a fondo; move-out-cleaning = mudanza.' },
  }, ['service']),
  fn('review_continue', 'The person checked the photos and wants to continue.'),
];

/** Tools whose answer changes the job, and so must match what the person was heard saying. */
export function needsHeard(name: string, args: Record<string, unknown>, snap: LiveSnapshot): boolean {
  if (name === 'choose_service') return true;
  if (name === 'answer_question') {
    const q = snap.questions?.find((x) => x.id === args.question_id);
    return Boolean(q && q.extraMinutes > 0);
  }
  return false;
}

/** A tool call's arguments, which arrive as a JSON string; anything unreadable is no arguments. */
export function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** A name as somebody would write it: letters, spaces, apostrophes, hyphens; four words at most. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/[^\p{L}\s'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!clean || !/\p{L}/u.test(clean) || clean.split(' ').length > 4) return null;
  return clean;
}

function notNow(snap: LiveSnapshot): ToolCheck {
  return { ok: false, reason: `Not now. ${stateMessage(snap)}` };
}

/**
 * Whether the model may do this now, and what exactly. `heard` is what the
 * person was last heard saying (null when the transcript is not there): the
 * answers that change the job are only taken when it says the same thing.
 */
export function checkToolCall(name: string, rawArgs: unknown, snap: LiveSnapshot, heard: string | null): ToolCheck {
  const args = parseArgs(rawArgs);
  const st = snap.stage;

  switch (name) {
    case 'set_name': {
      if (st !== 'hello') return notNow(snap);
      const clean = cleanName(args.name);
      return clean ? { ok: true, action: { type: 'name', name: clean } } : { ok: false, reason: 'That is not a name. Ask again, or call skip_name.' };
    }
    case 'skip_name':
      return st === 'hello' ? { ok: true, action: { type: 'name', name: null } } : notNow(snap);

    case 'choose_space': {
      if (st !== 'choose') return notNow(snap);
      const kind = String(args.kind ?? '');
      if (!SPACE_KINDS.includes(kind)) return { ok: false, reason: `Unknown space. Use one of: ${SPACE_KINDS.join(', ')}.` };
      if (!snap.kinds?.includes(kind)) {
        return { ok: false, reason: 'There is no room left in this walkthrough for that space. Tell the person, and suggest writing it in the note at the end.' };
      }
      return { ok: true, action: { type: 'choose', kind } };
    }
    case 'finish_walk':
      if (st !== 'choose') return notNow(snap);
      if (!snap.filmed?.length) return { ok: false, reason: 'Nothing has been filmed yet. Ask which part of the home to start with.' };
      return { ok: true, action: { type: 'finish' } };

    case 'start_sweep':
      if (st !== 'guiding' || snap.mode !== 'pan') return notNow(snap);
      if (snap.sweeping) return { ok: false, reason: 'The sweep is already running. Stay quiet until it ends.' };
      return { ok: true, action: { type: 'sweep' } };

    case 'take_shot':
      if (st !== 'guiding') return notNow(snap);
      if (snap.mode === 'pan' && !snap.sweeping) {
        return { ok: false, reason: 'This step is the sweep, and it has not started. When they are at the doorway, call start_sweep.' };
      }
      return { ok: true, action: { type: 'shot' } };

    case 'skip_step':
      return st === 'guiding' ? { ok: true, action: { type: 'skip' } } : notNow(snap);

    case 'answer_question': {
      if (st !== 'questions') return notNow(snap);
      const id = String(args.question_id ?? '');
      const q = snap.questions?.find((x) => x.id === id && !x.answered);
      if (!q) {
        const open = (snap.questions ?? []).filter((x) => !x.answered).map((x) => x.id);
        return { ok: false, reason: open.length ? `No open question with that id. Open: ${open.join(', ')}.` : 'All questions are answered. Call continue_walk.' };
      }
      if (args.answer !== 'yes' && args.answer !== 'no') return { ok: false, reason: 'The answer must be yes or no.' };
      const yes = args.answer === 'yes';
      // A yes or a no here changes the job: it has to be what they said.
      if (q.extraMinutes > 0) {
        const said = heard ? parseYesNo(heard) : null;
        if (said === null) {
          return {
            ok: false,
            reason: `I could not confirm a clear yes or no in what they said${heard ? ` («${heard}»)` : ''}. Ask again, or tell them they can tap Sí or No on the screen.`,
          };
        }
        if (said !== yes) return { ok: false, reason: `What they said («${heard}») sounds like the opposite. Ask again.` };
      }
      return { ok: true, action: { type: 'answer', id, yes } };
    }

    case 'continue_walk':
      if (st !== 'questions' && st !== 'chat') return notNow(snap);
      // A space that did not look like itself is kept, filmed again or taken
      // out by asking — never by a stray "sigamos".
      if (st === 'questions' && snap.mismatch) {
        return { ok: false, reason: 'First ask whether to film it again, take it out or keep it, and call room_mismatch_choice.' };
      }
      return { ok: true, action: { type: 'continue' } };

    case 'room_mismatch_choice': {
      if (st !== 'questions' || !snap.mismatch) return notNow(snap);
      const choice = args.choice;
      if (choice !== 'redo' && choice !== 'remove' && choice !== 'keep') return { ok: false, reason: 'choice must be redo, remove or keep.' };
      return { ok: true, action: { type: 'mismatch', choice } };
    }

    case 'set_home_detail': {
      if (st !== 'chat') return notNow(snap);
      const detail: Partial<VisitDetails> = {};
      if (typeof args.kids === 'boolean') detail.kids = args.kids;
      if (PETS.includes(args.pets as PetsAnswer)) detail.pets = args.pets as PetsAnswer;
      if (FREQUENCIES.includes(args.frequency as CleaningFrequency)) detail.frequency = args.frequency as CleaningFrequency;
      if (PRODUCTS.includes(args.products as ProductPreference)) detail.products = args.products as ProductPreference;
      if (WHENS.includes(args.when as Exclude<WhenPreference, 'date'>)) detail.when = args.when as WhenPreference;
      if (TIMES.includes(args.time_of_day as TimeOfDay)) detail.timeOfDay = args.time_of_day as TimeOfDay;
      if (TOOLS.includes(args.tools as ToolsPreference)) detail.tools = args.tools as ToolsPreference;
      if (Object.keys(detail).length === 0) return { ok: false, reason: 'Nothing recognisable to record. Ask again, or let them tap it on the screen.' };
      return { ok: true, action: { type: 'detail', detail } };
    }

    case 'choose_service': {
      if (st !== 'depth') return notNow(snap);
      const slug = String(args.service ?? '');
      if (!(SERVICES as readonly string[]).includes(slug)) return { ok: false, reason: `service must be one of ${SERVICES.join(', ')}.` };
      // The type of cleaning changes the price: it has to be what they said.
      const said = heard ? parseDepth(heard) : null;
      if (said !== slug) {
        return {
          ok: false,
          reason: `I could not confirm that in what they said${heard ? ` («${heard}»)` : ''}. Ask them to say it plainly — por encima, a fondo, or mudanza — or to tap it on the screen.`,
        };
      }
      return { ok: true, action: { type: 'service', slug } };
    }

    case 'review_continue':
      return st === 'review' ? { ok: true, action: { type: 'review' } } : notNow(snap);

    default:
      return { ok: false, reason: `Unknown tool ${name}.` };
  }
}

// ── What the model is told ──────────────────────────────────────────────────

/**
 * What the person says to move the walk on. A voice that says them itself can
 * hear itself through its own speaker and obey: the same rule as every line
 * of the scripted walkthrough (tests/voice.test.ts), told to the model instead.
 */
export const SELF_HEARD_WORDS = ['listo', 'lista', 'siguiente', 'saltar', 'ya es todo', 'ready', 'next', 'skip', "that's all"];

const LANG_RULE: Record<Lang, string> = {
  es: 'Always speak Spanish as it is spoken in Latin America: neutral, warm, using "tú". Never use Spain-only words.',
  en: 'Always speak English: plain, warm, everyday words.',
};

/**
 * The session's standing instructions. In English for the model; it speaks
 * the customer's language. No company name: see the note at the top.
 */
export function liveInstructions(lang: Lang): string {
  return [
    "You are the voice of a cleaning company's video walkthrough. A customer is filming their own home with their phone, and you guide them space by space so the company can price the cleaning. You hear them and they hear you.",
    LANG_RULE[lang],
    'Speak like a calm, friendly person: short sentences, at most two per turn. Never rush. Wait for the person; nothing moves on until they say so.',
    'STATE messages tell you where the walkthrough is and what can happen next. They are the truth: follow them, and act only through the tools. Never say you did something you did not do with a tool.',
    'SAY messages are things to tell the person now. Say them in your own words with exactly the same meaning; add no facts.',
    `Never say these words yourself, in any language: ${SELF_HEARD_WORDS.join(', ')}. The person uses them to move the camera on, and the phone's speaker reaches its own microphone.`,
    'Never give, estimate or hint at a price, a duration or a discount. If asked: the price comes at the end, from what the camera saw.',
    'Never say whether the home is clean or dirty. Never describe people, faces, bodies or personal belongings. Never mention brands. Talk only about what to film and how.',
    'CAMERA CHECK messages carry what the camera shows. Use them only to decide whether the target is clearly in view, and to coach in one short sentence: closer, open it, more light, hold still.',
    'Answers that change the job — yes or no to the questions, and the type of cleaning — must be clear. If you are not sure what they said, ask again. When a tool call is refused, follow the reason it gives.',
    'If the person says something unrelated, answer in one sentence and bring them back to the walkthrough.',
  ].join('\n');
}

const CHAT_TOPICS: Record<LiveChatTopic, string> = {
  kids: 'whether children live in the home (set_home_detail kids: true/false)',
  pets: `whether they have pets (set_home_detail pets: ${PETS.join(' | ')}); a plain "yes" is not enough — ask which`,
  frequency: `how often the home gets cleaned now (set_home_detail frequency: ${FREQUENCIES.join(' | ')})`,
  products: `which products they prefer (set_home_detail products: ${PRODUCTS.join(' | ')})`,
  when: `which day suits them (set_home_detail when: ${WHENS.join(' | ')}, and time_of_day: ${TIMES.join(' | ')}); a specific date they pick on the screen`,
  tools: `whether they have a vacuum and mop the crew can use (set_home_detail tools: ${TOOLS.join(' | ')})`,
};

function labelOf(kind: string, lang: Lang): string {
  const t = SPACE_TEMPLATES.find((x) => x.key === kind);
  return t ? (lang === 'en' ? t.labelEn : t.label) : kind;
}

/** What the walkthrough looks like now, for the model. */
export function stateMessage(s: LiveSnapshot): string {
  const filmed = s.filmed?.length ? ` Filmed so far: ${s.filmed.join(', ')}.` : '';
  switch (s.stage) {
    case 'hello':
      return 'STATE: greeting. Ask the person their name. When they say it, call set_name; if they would rather not, call skip_name.';
    case 'choose': {
      const kinds = (s.kinds ?? []).map((k) => `${k} (${labelOf(k, s.lang)})`).join(', ');
      const space = kinds
        ? `Spaces that can still be filmed: ${kinds}. When they name one, call choose_space with its key.`
        : 'No more spaces fit in this walkthrough; tell them, and call finish_walk when they agree.';
      if (s.chooseFrom === 'start') {
        return `STATE: choosing where to start. Ask which part of the home they want to start with, without naming or suggesting any space: the options are on the screen. ${space} Nothing has been filmed yet.`;
      }
      const lead = s.chooseFrom === 'review' ? 'The person came back to add a space that was missing.' : 'The last space is done.';
      return `STATE: ${lead}${filmed} Ask where to go now, without naming or suggesting any space: the options are on the screen. ${space} When they say that is everything, call finish_walk.`;
    }
    case 'guiding': {
      const where = `${s.space}, step ${s.stepNumber} of ${s.stepCount}`;
      if (s.mode === 'pan' && !s.sweeping) {
        return `STATE: ${where}: the slow sweep from the doorway. Instruction: «${s.instruction}». Wait until they say they are at the doorway and ready, then call start_sweep. Do not call it before.`;
      }
      if (s.mode === 'pan') return `STATE: ${where}: the sweep is running for a few seconds. Stay silent until the next STATE.`;
      return `STATE: ${where}: «${s.stepTitle}». Instruction: «${s.instruction}». When they say it is ready, or a camera check clearly shows it, call take_shot. If it does not exist here, call skip_step${s.optional ? ' (this one is optional)' : ''}.`;
    }
    case 'looking':
      return `STATE: looking at the sweep of the ${s.space} to see what is there. Say one short line, then wait.`;
    case 'questions': {
      if (s.mismatch) {
        return `STATE: the sweep of the ${s.mismatch.space} looks like ${s.mismatch.saw}. Tell them, and ask whether to film it again (redo), take it out (remove) or keep it anyway (keep); call room_mismatch_choice.`;
      }
      const open = (s.questions ?? []).filter((q) => !q.answered);
      if (!open.length) return 'STATE: the questions about this space are answered. Call continue_walk.';
      const list = open
        .map((q) => `[${q.id}] «${q.prompt}»${q.extraMinutes > 0 ? ` (a yes adds about ${q.extraMinutes} minutes — say so)` : ''}`)
        .join('; ');
      return `STATE: leaving the ${s.space}. Ask these one at a time: ${list}. Record each with answer_question only after a clear yes or no. When they are done, or want to move on, call continue_walk.`;
    }
    case 'review':
      return `STATE: the filming is done.${filmed} The person is looking at the photos on the screen. Ask if anything is missing; when they want to continue, call review_continue.`;
    case 'chat':
      return s.chatTopic
        ? `STATE: closing questions for the crew; they never change the price. Ask now about ${CHAT_TOPICS[s.chatTopic]}. If they want to skip the questions, call continue_walk.`
        : 'STATE: the closing questions are done. Thank them in one sentence.';
    case 'depth':
      return 'STATE: last question: the type of cleaning — por encima (house-cleaning), a fondo (deep-cleaning) or mudanza (move-out-cleaning). Call choose_service only when they say it clearly.';
    default:
      return 'STATE: nothing to do right now. Wait.';
  }
}

/** Something the walkthrough wants said now. */
export function sayMessage(lines: string[]): string {
  return `SAY NOW, in your own words, same meaning, briefly: ${lines.map((l) => `«${l}»`).join(' ')}`;
}

/** Sent with a frame when somebody points and holds still. */
export function checkMessage(stepTitle: string): string {
  return `CAMERA CHECK for «${stepTitle}»: the image just sent is what the camera shows now. If it clearly shows it, close enough to see how clean it is, call take_shot. If not, tell the person in one short sentence what to adjust. Describe nothing else.`;
}
