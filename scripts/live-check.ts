/**
 * Does OpenAI accept the live conversation, with this key, today?
 *
 *   npx tsx scripts/live-check.ts
 *
 * One call, through the same code as /api/live/session: it asks for a
 * short-lived key with the whole session set (model, voice, transcript,
 * tools) and reports what OpenAI accepted. The key it gets is never used, so
 * no conversation is started and nothing is spoken.
 *
 * What a "no" usually means is in the message: a key without access, no
 * credit left, or a setting OpenAI stopped taking (then the server log line
 * above it says which).
 *
 * Needs OPENAI_API_KEY (on Replit it is already in Secrets). From a Claude
 * cloud session whose proxy injects the key, run it with
 * NODE_USE_ENV_PROXY=1 OPENAI_API_KEY=proxy-injected.
 */

import { createLiveSession, liveEnabled, liveShapes } from '../lib/live/session';

async function main() {
  if (!process.env.OPENAI_API_KEY) {
    console.log('Falta OPENAI_API_KEY. En Replit va en Secrets.');
    process.exit(1);
  }
  if (!liveEnabled()) {
    console.log('La conversación en vivo está apagada (LIVE_VOICE=off).');
    process.exit(1);
  }

  const result = await createLiveSession('es');
  if (result.ok) {
    const first = liveShapes()[0];
    console.log(`OK: OpenAI acepta la conversación en vivo con ${result.model}.`);
    console.log(
      result.transcribed
        ? 'Con transcripción: los "sí" que suman minutos se comprueban con lo que dijo el cliente.'
        : 'Sin transcripción: los "sí" que suman minutos se pedirán en pantalla.',
    );
    if (result.model !== first.model) console.log(`Ojo: ${first.model} no estaba disponible para esta clave.`);
    return;
  }

  console.log(
    result.reason === 'unreachable'
      ? 'No: no se pudo llegar a OpenAI desde aquí (red).'
      : 'No: OpenAI rechazó la sesión. Mira la línea [live] de arriba: 401 = clave mala, 429 = sin saldo o sin cuota, 400 = un ajuste que OpenAI ya no acepta.',
  );
  process.exit(1);
}

void main();
