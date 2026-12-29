/**
 * Before changing OPENAI_VISION_MODEL or OPENAI_SCOUT_MODEL: does that model
 * take the app's own requests?
 *
 *   npx tsx scripts/vision-check.ts gpt-6.3-astra
 *
 * Two calls through the real code, with one plain 64×48 frame: the final
 * analysis (lib/vision/analyzer.ts) and the room scan (lib/vision/scout.ts).
 * It says whether each was accepted, how long it took and what it spent. A
 * model that refuses the request here would leave every customer without a
 * price (lib/vision/models.ts says why that happened with gpt-6.3-astra).
 *
 * It cannot say whether the model SEES well — a blank frame has nothing to
 * see. That is the comparison with real photos, scripts/vision-retest.ts.
 *
 * Needs OPENAI_API_KEY (on Replit and Vercel it is already set). From a
 * Claude cloud session whose proxy injects the key, run it with
 * NODE_USE_ENV_PROXY=1 OPENAI_API_KEY=proxy-injected.
 */

import { deflateSync } from 'node:zlib';
import { DEFAULT_MODEL, modelFamily, shutdownDate } from '../lib/vision/models';

/** CRC-32, written out so the script runs on any Node the app runs on. */
function crc32(bytes: Buffer): number {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** A plain beige 64×48 PNG: a real image, with nothing in it to describe. */
function plainFrame(): string {
  const w = 64;
  const h = 48;
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.from([0, ...Array.from({ length: w }, () => [200, 190, 170]).flat()])));
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

async function main() {
  const model = process.argv[2]?.trim() || process.env.OPENAI_VISION_MODEL?.trim() || DEFAULT_MODEL;
  if (!process.env.OPENAI_API_KEY) {
    console.log('Falta OPENAI_API_KEY. En Replit va en Secrets; en Vercel, en Environment Variables.');
    process.exit(1);
  }
  // The scan reads the settings, as it does in production: its own first.
  process.env.OPENAI_VISION_MODEL = model;
  process.env.OPENAI_SCOUT_MODEL = model;
  const { visionLlmAnalyzer } = await import('../lib/vision/analyzer');
  const { scoutRoom } = await import('../lib/vision/scout');
  const frame = plainFrame();

  console.log(`Modelo: ${model} (${modelFamily(model) === 'classic' ? 'familia de GPT-4o' : 'familia nueva: sin temperatura, con margen para pensar'})`);
  const off = shutdownDate(model);
  if (off) console.log(`OpenAI apaga este modelo el ${off}.`);

  let ok = true;
  const t0 = Date.now();
  const analysis = await visionLlmAnalyzer.analyze({
    frames: [frame],
    captions: ['[kitchen-1] kitchen — Vista general (Cocina)'],
    serviceSlug: 'house-cleaning',
    model,
  });
  const seconds = ((Date.now() - t0) / 1000).toFixed(1);
  if (analysis.provenance) {
    const u = analysis.provenance.usage;
    console.log(
      `Análisis final: aceptado en ${seconds} s · contestó ${analysis.provenance.version ?? model}` +
        (u ? ` · ${u.input ?? '?'} tokens de entrada, ${u.output ?? '?'} de salida` : '') +
        (analysis.provenance.tier === 'fast' ? ' · modo rápido' : ''),
    );
  } else {
    ok = false;
    console.log(`Análisis final: RECHAZADO (${analysis.warnings.join(' ')}). El error de OpenAI está en la línea [vision] de arriba.`);
  }

  const t1 = Date.now();
  const scan = await scoutRoom([frame], 'kitchen');
  const scanSeconds = ((Date.now() - t1) / 1000).toFixed(1);
  if (scan.ok) {
    console.log(`Mirada rápida: aceptada en ${scanSeconds} s${Number(scanSeconds) > 12 ? ' — más de 12 s: el recorrido seguiría con el guion fijo' : ''}`);
  } else {
    ok = false;
    console.log('Mirada rápida: RECHAZADA. El error de OpenAI está en la línea [scout] de arriba.');
  }

  console.log(
    ok
      ? 'Este modelo acepta las peticiones de la app.'
      : 'No cambies OPENAI_VISION_MODEL ni OPENAI_SCOUT_MODEL a este modelo todavía.',
  );
  process.exit(ok ? 0 : 1);
}

main();
