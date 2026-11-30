import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SAY } from '../lib/capture/quality';
import { COMMANDS, SAY_CHAT, SAY_WAIT } from '../lib/capture/conversation';

/**
 * The walkthrough listens and speaks at the same time, on a device whose
 * speaker reaches its own microphone. That combination shipped: six
 * instructions opened with "Ahora", every confirmation said "Listo, ya puedes
 * cerrarlo", and all three of those words meant "take the shot". The step
 * fired while reading its own instruction, at whatever the camera happened to
 * face, and the bad frame became a price.
 *
 * Checked against the source text rather than by running the component,
 * because what broke was a collision between two files that were each fine on
 * their own — the command list and the spoken script. A test that renders the
 * UI would never compare them.
 */

const GUIDE = readFileSync(new URL('../lib/capture/guide.ts', import.meta.url), 'utf8');
const CAPTURE = readFileSync(new URL('../components/capture/GuidedCapture.tsx', import.meta.url), 'utf8');
const SPEECH = readFileSync(new URL('../lib/speech.ts', import.meta.url), 'utf8');

/**
 * The command words, both languages together: a line said in either language
 * must not contain a command in either, because bilingual households switch
 * and the recogniser does not always know which one it is hearing.
 */
function captureWords(): string[] {
  return [...new Set([...COMMANDS.es.capture, ...COMMANDS.en.capture])];
}

/** Every line the phone says out loud, from both `spoken` and `after`. */
function spokenLines(): string[] {
  return [...GUIDE.matchAll(/(?:spoken|after):\s*'((?:[^'\\]|\\.)*)'/g)].map((m) =>
    m[1].replace(/\\'/g, "'"),
  );
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[.,;:!?¿¡]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

test('nothing the phone says can trigger the shutter', () => {
  const words = captureWords();
  const offenders: string[] = [];

  for (const line of spokenLines()) {
    const spoken = normalize(line).split(' ');
    for (const w of words) {
      if (spoken.includes(w)) offenders.push(`"${line}" contains the command "${w}"`);
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `The app would hear itself and fire:\n  ${offenders.join('\n  ')}`,
  );
});

test('nothing the bot says about a bad shot can trigger the shutter', () => {
  // "Sujeta el teléfono quieto para la foto" would take the photo it asks for,
  // pointed wherever the phone is while the person reads the sentence.
  const words = captureWords();
  const offenders: string[] = [];
  for (const line of [...Object.values(SAY.es), ...Object.values(SAY.en), SAY_CHAT.es.done, SAY_CHAT.en.done]) {
    const spoken = normalize(line).split(' ');
    for (const w of words) if (spoken.includes(w)) offenders.push(`"${line}" contains "${w}"`);
  }
  assert.deepEqual(offenders, [], offenders.join('\n'));
});

test('nothing said while the walk waits can move it on, skip, or make it repeat itself', () => {
  // These are said exactly when the person is about to answer: at the
  // doorway, and while a close-up waits. Heard back, "avísame cuando estés
  // listo" would start the sweep the phone just asked them to wait for.
  const offenders: string[] = [];
  const lines = [
    ...Object.values(SAY_WAIT.es),
    ...Object.values(SAY_WAIT.en),
    ...spokenLines(),
    ...Object.values(SAY.es),
    ...Object.values(SAY.en),
  ];
  for (const lang of ['es', 'en'] as const) {
    const { capture, skip, repeat } = COMMANDS[lang];
    for (const line of lines) {
      const text = normalize(line);
      const words = text.split(' ');
      for (const w of capture) if (words.includes(w)) offenders.push(`"${line}" would take the shot ("${w}")`);
      for (const w of skip) if (text.includes(w)) offenders.push(`"${line}" would skip ("${w}")`);
      for (const w of repeat) {
        if (w.includes(' ') ? text.includes(w) : words.includes(w)) offenders.push(`"${line}" would repeat itself ("${w}")`);
      }
    }
  }
  assert.deepEqual([...new Set(offenders)], [], offenders.join('\n'));
});

test('time passing alone never takes a close-up', () => {
  // A real kitchen, 30 nov 2026: "la estufa", "la nevera", with the person
  // still at the door. The nine-second blind shot is gone; what is left is a
  // reminder, and the person.
  assert.ok(!/SETTLE_TIMEOUT_MS/.test(CAPTURE), 'the blind timeout must not come back');
  assert.ok(/REMIND_MS/.test(CAPTURE), 'a close-up that waits says so, once');
  assert.ok(/if \(!armed\) return;/.test(CAPTURE), 'a sweep films only after the person starts it');
});

test('a phone put away goes quiet', () => {
  assert.ok(/document\.hidden\) return;/.test(CAPTURE), 'nothing is said while the page is out of sight');
  assert.ok(/visibilitychange/.test(CAPTURE), 'leaving the app pauses the walk');
});

test('commands are not words said by accident', () => {
  // Somebody walking a homeowner through their kitchen says these constantly
  // without addressing the app. Muting the microphone while the phone talks
  // does not help here — the person is the one saying them.
  const filler = ['ya', 'ok', 'okay', 'ahora', 'si', 'bueno', 'claro', 'yes', 'yeah', 'now', 'so', 'well', 'right'];
  for (const w of captureWords()) {
    assert.ok(!filler.includes(w), `"${w}" is conversational filler, not a command`);
  }
});

test('the recogniser ignores itself while the phone is speaking', () => {
  assert.ok(SPEECH.includes('export function isSpeaking'), 'speech.ts must expose a speaking guard');
  assert.ok(
    /if \(isSpeaking\(\)\) return;/.test(CAPTURE),
    'the voice handler must drop results heard while the phone talks',
  );
});

test('the speaking guard expires on its own', () => {
  // `onend` does not fire reliably everywhere, and a stuck flag would kill
  // voice control for the rest of the walkthrough — a worse failure than the
  // one being fixed, and a silent one.
  assert.ok(
    SPEECH.includes('speakingUntil = Date.now() +'),
    'the guard must be a deadline, not a boolean that can stick',
  );
  assert.ok(SPEECH.includes('utterance.onerror'), 'a failed utterance must clear the guard');
});

test('voice honours the same lead-in as the shutter', () => {
  // Without this a command arriving mid-instruction shoots while somebody is
  // still walking to the next counter.
  assert.ok(
    /stepStartedAt\.current < LEAD_IN_MS/.test(CAPTURE),
    'the voice handler must respect LEAD_IN_MS',
  );
});

test('voice control still exists', () => {
  // The obvious overcorrection is muting the microphone and never unmuting.
  for (const lang of ['es', 'en'] as const) {
    assert.ok(COMMANDS[lang].capture.length >= 3, `too few ${lang} commands left to drive the walkthrough`);
  }
  assert.ok(COMMANDS.es.capture.includes('listo'), '"listo" is the documented command and must survive');
  assert.ok(COMMANDS.en.capture.includes('ready'), '"ready" is the documented English command');
});
