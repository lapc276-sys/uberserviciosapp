/**
 * Which OpenAI model reads the photos, and how to ask each family for a reply.
 *
 * GPT-4o and its relatives take a temperature and `max_tokens`. The newer
 * reasoning models — gpt-6.1-terra, gpt-6.3-astra and the rest of gpt-6 —
 * refuse both, and a refused request is not a slower quote but no quote at
 * all: the analyzer gets no rooms and the customer is told to try again with
 * better light. Checked against the live API on 12 and 29 dec 2026:
 *
 *   max_tokens             → 400 unsupported_parameter, "use max_completion_tokens"
 *   temperature 0.2        → 400 unsupported_value, "only the default (1)"
 *   reasoning_effort none  → 400 on Astra and Sol, accepted by Terra and Luna
 *   reasoning_effort       → 400 on GPT-4o, which has never heard of it
 *   a retired model        → 404 model_not_found
 *
 * So the second family gets `max_completion_tokens`, how much to think, and
 * no temperature. That budget also pays for the model's thinking before it
 * answers, so it gets headroom on top of the answer it was asked for: a
 * budget spent thinking returns an empty reply, which prices nothing.
 *
 * The temperature it cannot have is the real difference, not the names: the
 * app asked for little improvisation so that two looks at one kitchen say the
 * same thing. Terra stays that steady without it: 196–206 minutes over the
 * same 13 photos in seventeen looks, against 152–161 in six from GPT-4o.
 */

/**
 * What answers when no setting names a model: the analysis that sets the
 * minutes, the quick look at each room, and the chat assistant.
 *
 * gpt-6.1-terra since 29 dec 2026 (owner's decision), because OpenAI shuts
 * GPT-4o down on 14 jan 2027. Of the four that could replace it, Terra gave
 * the most for the money: it counted 12 to 17 of the 15–17 dishes in the test
 * sink, where GPT-4o said 10, it places things where they are in the photo,
 * and it says nearly the same minutes on every look.
 *
 * Those minutes are NOT GPT-4o's: 30 % more over 13 made-up photos; on one real
 * stove and microwave, 25 % more before they were cleaned and 40 % more after.
 * Half of it is things that are in the photos and GPT-4o never listed. The
 * other half is a harsher eye: that stove, just cleaned, scores 10 for grease
 * with GPT-4o and 35 with Terra, because the metal is old. WEAR_RULE (appa.ts)
 * narrows that without closing it. Prices from before and after do not
 * compare, and the tables are not moved to hide it: whether the minutes are
 * right is for the clock to say (/pilot/tiempo), not for the old model.
 * `scripts/vision-retest.ts --against gpt-4o` says by how much, and why, for
 * any set of photos.
 */
export const DEFAULT_MODEL = 'gpt-6.1-terra';

/**
 * Published shutdown dates for the names this app has shipped with or that
 * its documents ever suggested (OpenAI → Deprecations, read 29 dec 2026).
 * Only to say so in /admin/vision: what happens on the day is `askModel`.
 */
const SHUTDOWNS: [RegExp, string][] = [[/^gpt-4(o|\.1)(-mini)?(-\d{4}-\d{2}-\d{2})?$/, '2027-01-14']];

/** The day OpenAI switches this model off, as "2027-01-14", when it has said so. */
export function shutdownDate(model: string): string | null {
  return SHUTDOWNS.find(([name]) => name.test(model.trim().toLowerCase()))?.[1] ?? null;
}

export type ModelFamily = 'classic' | 'reasoning';

/** GPT-4o and GPT-4.1, GPT-3.5: the names that still take a temperature. Anything else is asked the new way. */
export function modelFamily(model: string): ModelFamily {
  return /^(gpt-4|gpt-3\.5|chatgpt-4)/.test(model.trim().toLowerCase()) ? 'classic' : 'reasoning';
}

/**
 * Room for a reasoning model's thinking, on top of the answer. A ceiling, not
 * a target: what was really spent is in each analysis's provenance (usage).
 * A HYPOTHESIS, like every number in this engine, set by the comparison.
 */
export const REASONING_HEADROOM_TOKENS = 8000;

/**
 * How much a reasoning model thinks before it answers.
 *
 * Their own default is "medium", and it buys nothing here but waiting: over
 * the same 13 photos Terra took 20 s at medium and 13 s at low, for the same
 * minutes (203–206 and 201–202).
 */
export type Effort = 'none' | 'low';

export interface Wanted {
  temperature: number;
  maxTokens: number;
  effort: Effort;
  /**
   * Somebody is standing there waiting: OpenAI's fast mode, which bills every
   * token at double and answers in half the time. Measured on Terra, 29 dec
   * 2026: a kitchen's quick look went from 11 s to 5, the final analysis of 13
   * photos from 14 to 7, and a full walk of 36 takes 14 to 17. That is about 6
   * cents more for a whole walk. When their servers are busy they answer at
   * the normal speed and price, and the provenance says which it was (`tier`).
   */
  fast?: boolean;
}

/** Terra and Luna can answer without thinking. The rest refuse "none", and "low" is the least they take. */
function effortFor(model: string, wanted: Effort): Effort {
  return wanted === 'none' && !/-(terra|luna)\b/.test(model.trim().toLowerCase()) ? 'low' : wanted;
}

/**
 * The part of a request that differs by family: what to send, and what to
 * record in the provenance config.
 *
 * For the classic family both are exactly what the app sent before this file
 * existed — the same parameters and the same config keys — so its config hash
 * did not move. For the other family the config says what was really sent,
 * temperature included: "default" is the honest value, not a 0.2 nobody
 * passed.
 */
export function samplingFor(
  model: string,
  wanted: Wanted,
): { request: Record<string, number | string>; config: Record<string, number | string> } {
  if (modelFamily(model) === 'classic') {
    return {
      request: { temperature: wanted.temperature, max_tokens: wanted.maxTokens },
      config: { temperature: wanted.temperature, maxTokens: wanted.maxTokens },
    };
  }
  const budget = wanted.maxTokens + REASONING_HEADROOM_TOKENS;
  const effort = effortFor(model, wanted.effort);
  return {
    request: {
      max_completion_tokens: budget,
      reasoning_effort: effort,
      ...(wanted.fast ? { service_tier: 'fast' } : {}),
    },
    // Not the speed: it changes when the answer arrives, never what it says.
    config: { temperature: 'default', maxCompletionTokens: budget, reasoningEffort: effort },
  };
}

/**
 * One request to a model, and what happens when that model is gone.
 *
 * Providers retire models on a date, and the name in a server's settings
 * outlives everybody's memory of having put it there. On that day every quote
 * would fail at once, in a customer's kitchen, with "try again with better
 * light". So when OpenAI says the model does not exist, the same request goes
 * to `fallback` and the log says which setting to fix. The quote is then
 * recorded under the model that really answered.
 *
 * Leave `fallback` out when somebody named the model on purpose — a
 * comparison between two models must fail rather than quietly compare one
 * with itself.
 */
export async function askModel(ask: {
  apiKey: string;
  model: string;
  fallback?: string;
  wanted: Wanted;
  /** The rest of the request: messages, response_format. */
  body: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<{ res: Response; model: string; config: Record<string, number | string> }> {
  const { apiKey, model, fallback, wanted, body, signal } = ask;
  const { request, config } = samplingFor(model, wanted);
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    signal,
    body: JSON.stringify({ model, ...request, ...body }),
  });
  if (res.status === 404 && fallback && fallback !== model) {
    console.error(
      `[openai] "${model}" does not exist any more, or this key cannot use it. Asking "${fallback}" instead. ` +
        'Fix the setting that names it: OPENAI_VISION_MODEL, OPENAI_SCOUT_MODEL or OPENAI_MODEL.',
    );
    return askModel({ ...ask, model: fallback, fallback: undefined });
  }
  return { res, model, config };
}
