/**
 * How to ask each family of OpenAI model for a reply.
 *
 * GPT-4o and its relatives take a temperature and `max_tokens`. The newer
 * reasoning models — gpt-6.3-astra (11 dec 2026), the rest of gpt-6, gpt-5,
 * the o-series — refuse both, and a refused request is not a slower quote but
 * no quote at all: the analyzer gets no rooms and the customer is told to try
 * again with better light. Checked against the live API on 12 dec 2026 with
 * gpt-6.3-astra:
 *
 *   max_tokens        → 400 unsupported_parameter, "use max_completion_tokens"
 *   temperature 0.2   → 400 unsupported_value, "only the default (1)"
 *   with both changed → a JSON reply in about 3 s
 *
 * So the second family gets `max_completion_tokens` and no temperature. That
 * budget also pays for the model's thinking before it answers, so it gets
 * headroom on top of the answer it was asked for: a budget spent thinking
 * returns an empty reply, which prices nothing.
 *
 * The temperature it cannot have is the real difference, not the names: the
 * app asked for little improvisation so that two looks at one kitchen say the
 * same thing. Whether a reasoning model stays that steady at its default is
 * what the repetition test (scripts/vision-retest.ts) measures before
 * OPENAI_VISION_MODEL is changed in production.
 */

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
 * The part of a request that differs by family: what to send, and what to
 * record in the provenance config.
 *
 * For the classic family both are exactly what the app sent before this file
 * existed — the same parameters and the same config keys — so a GPT-4o quote
 * hashes to the same engine version as yesterday's. For the other family the
 * config says what was really sent, temperature included: "default" is the
 * honest value, not a 0.2 nobody passed.
 */
export function samplingFor(
  model: string,
  wanted: { temperature: number; maxTokens: number },
): { request: Record<string, number>; config: Record<string, number | string> } {
  if (modelFamily(model) === 'classic') {
    return {
      request: { temperature: wanted.temperature, max_tokens: wanted.maxTokens },
      config: { temperature: wanted.temperature, maxTokens: wanted.maxTokens },
    };
  }
  const budget = wanted.maxTokens + REASONING_HEADROOM_TOKENS;
  return {
    request: { max_completion_tokens: budget },
    config: { temperature: 'default', maxCompletionTokens: budget },
  };
}
