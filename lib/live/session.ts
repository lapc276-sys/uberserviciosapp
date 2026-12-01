import type { Lang } from '../capture/lang';
import { LIVE_TOOLS, liveInstructions } from './protocol';

/**
 * The server half of the live conversation: one short-lived key per
 * walkthrough.
 *
 * The phone talks to OpenAI directly — WebRTC, audio both ways, the lowest
 * delay there is — but it must never hold OPENAI_API_KEY. So the server asks
 * OpenAI for a client secret with the session already set (model, voice,
 * instructions, tools) and the phone gets only that. The secret is good for
 * opening one connection, for a few minutes.
 *
 * Off unless OPENAI_API_KEY is set, and switched off with LIVE_VOICE=off. Off,
 * the walkthrough is what it was: the phone's own recogniser and voice.
 *
 * Costs money per minute of talk (about 30 ¢ to $1 a walkthrough at the
 * prices of Dec 2026), so it is rate-limited per address and per day, and the
 * phone hangs up on its own after LIVE_MAX_MS.
 */

/**
 * The realtime models to try, newest first. `gpt-realtime` retires on
 * 2027-01-20 and is here only so a project without access to the newer one
 * still talks until then. OPENAI_REALTIME_MODEL replaces the list.
 */
export const LIVE_MODELS = ['gpt-realtime-2.1', 'gpt-realtime'];

/**
 * What writes down what the person said, which is what the answers that
 * change the job are checked against (see checkToolCall). Shuts down on
 * 2027-02-26: set OPENAI_REALTIME_TRANSCRIBE_MODEL to its replacement before
 * then. Without a transcript nothing breaks — those answers are asked on the
 * screen instead.
 */
export const LIVE_TRANSCRIBE_MODEL = 'gpt-4o-mini-transcribe';

export const LIVE_VOICE = 'marin';

/**
 * How long the person may pause before the model takes its turn. Low: people
 * think out loud while filming ("eh… la cocina… no, mejor el baño"), and a
 * voice that jumps in mid-thought is the phone running ahead again. A
 * hypothesis, measured on nobody yet.
 */
export const LIVE_EAGERNESS = 'low';

/** Per address. A walkthrough opens one; a dropped connection may open another. */
export const LIVE_PER_IP = 6;
export const LIVE_PER_IP_WINDOW_MS = 60 * 60 * 1000;

/**
 * Per server instance and day, across everybody: the ceiling on what a loop
 * of fresh addresses can cost. Past it, walkthroughs run on the phone's own
 * voice. LIVE_DAILY_LIMIT changes it.
 */
export const LIVE_DAILY_DEFAULT = 200;

export function liveEnabled(): boolean {
  return Boolean(process.env.OPENAI_API_KEY) && process.env.LIVE_VOICE !== 'off';
}

/** LIVE_DAILY_LIMIT, or the default when it is unset, empty or not a number. 0 lets none through. */
export function dailyLimit(): number {
  const raw = process.env.LIVE_DAILY_LIMIT?.trim();
  if (!raw) return LIVE_DAILY_DEFAULT;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : LIVE_DAILY_DEFAULT;
}

/** One way of asking for a session: which model, and how much of the audio setup to ask for. */
export interface LiveShape {
  model: string;
  transcribe: string | null;
  noiseReduction: boolean;
}

/**
 * The shapes to try, most complete first. A field the API turns out not to
 * take (a model this project cannot use, a setting renamed) costs one 400 and
 * the next shape, instead of the live conversation never starting.
 */
export function liveShapes(env: Record<string, string | undefined> = process.env): LiveShape[] {
  const models = env.OPENAI_REALTIME_MODEL ? [env.OPENAI_REALTIME_MODEL] : LIVE_MODELS;
  const transcribe = env.OPENAI_REALTIME_TRANSCRIBE_MODEL === 'off' ? null : (env.OPENAI_REALTIME_TRANSCRIBE_MODEL || LIVE_TRANSCRIBE_MODEL);
  const shapes: LiveShape[] = [];
  for (const model of models) {
    if (transcribe) shapes.push({ model, transcribe, noiseReduction: true }, { model, transcribe, noiseReduction: false });
    shapes.push({ model, transcribe: null, noiseReduction: false });
  }
  return shapes;
}

/** The session as OpenAI's client_secrets endpoint takes it. */
export function sessionBody(shape: LiveShape, lang: Lang, voice: string = process.env.OPENAI_REALTIME_VOICE || LIVE_VOICE) {
  return {
    session: {
      type: 'realtime',
      model: shape.model,
      instructions: liveInstructions(lang),
      tools: LIVE_TOOLS,
      tool_choice: 'auto',
      audio: {
        input: {
          turn_detection: { type: 'semantic_vad', eagerness: LIVE_EAGERNESS },
          // The language hint makes a lone "sí" come back as "sí", not "See."
          ...(shape.transcribe ? { transcription: { model: shape.transcribe, language: lang } } : {}),
          // The phone is held at arm's length, pointed away.
          ...(shape.noiseReduction ? { noise_reduction: { type: 'far_field' } } : {}),
        },
        output: { voice },
      },
    },
  };
}

export type LiveSessionResult =
  | { ok: true; key: string; expiresAt: number | null; model: string; transcribed: boolean }
  | { ok: false; reason: 'off' | 'refused' | 'unreachable' };

/** The shape that worked last, so only the first walkthrough after a deploy pays for the trying. */
let working: LiveShape | null = null;

/** For tests. */
export function forgetWorkingShape() {
  working = null;
}

/**
 * A client secret for one live walkthrough, or why not. Never throws: every
 * failure is a walkthrough that runs on the phone's own voice.
 */
export async function createLiveSession(lang: Lang, fetcher: typeof fetch = fetch): Promise<LiveSessionResult> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!liveEnabled() || !apiKey) return { ok: false, reason: 'off' };

  const shapes = liveShapes();
  const ordered = working ? [working, ...shapes.filter((s) => JSON.stringify(s) !== JSON.stringify(working))] : shapes;

  for (const shape of ordered) {
    let res: Response;
    try {
      res = await fetcher('https://api.openai.com/v1/realtime/client_secrets', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(sessionBody(shape, lang)),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return { ok: false, reason: 'unreachable' };
    }

    if (res.ok) {
      const data = (await res.json().catch(() => null)) as { value?: unknown; expires_at?: unknown } | null;
      if (!data || typeof data.value !== 'string') return { ok: false, reason: 'refused' };
      if (!working || JSON.stringify(working) !== JSON.stringify(shape)) {
        console.info(
          `[live] sessions open with ${shape.model}${shape.transcribe ? `, transcribed by ${shape.transcribe}` : ', without a transcript'}`,
        );
      }
      working = shape;
      return {
        ok: true,
        key: data.value,
        expiresAt: typeof data.expires_at === 'number' ? data.expires_at : null,
        model: shape.model,
        transcribed: Boolean(shape.transcribe),
      };
    }

    // A shape this project cannot use: try the next. Anything else — a bad
    // key, no quota, OpenAI down — is the same for every shape.
    const detail = await res.text().catch(() => '');
    if (res.status !== 400 && res.status !== 404) {
      console.warn(`[live] client secret refused (${res.status}): ${detail.slice(0, 200)}`);
      return { ok: false, reason: 'refused' };
    }
    console.warn(`[live] ${shape.model}${shape.transcribe ? ' + transcript' : ''}${shape.noiseReduction ? ' + noise reduction' : ''} refused: ${detail.slice(0, 200)}`);
    if (working && JSON.stringify(working) === JSON.stringify(shape)) working = null;
  }
  return { ok: false, reason: 'refused' };
}
