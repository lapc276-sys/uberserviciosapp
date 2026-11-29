import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SAY_CHAT,
  parseDepth,
  parseFrequency,
  parseKids,
  parseName,
  parsePets,
  parseProducts,
  parseTools,
  parseWhen,
  parseYesNo,
  spokenQuestion,
  visitNote,
  wantsToContinue,
  wantsToFinishWalk,
} from '../lib/capture/conversation';
import { templateFromSpeech } from '../lib/capture/guide';
import { promptFor } from '../lib/vision/upsell';
import { OBJECT_TIME_COST } from '../lib/vision/model';
import { ROOM_TYPES } from '../lib/vision/types';
import { normalize } from '../lib/vision/voice-commands';

/**
 * Answering the room questions out loud.
 *
 * The rule the parser is held to: a misheard yes adds minutes to somebody's
 * bill, so anything that is not plainly a yes or a no stays unanswered.
 */

test('plain answers are understood', () => {
  for (const yes of ['Sí', 'si', 'Sí, por favor', 'claro', 'Dale', 'vale', 'claro que sí', 'de acuerdo']) {
    assert.equal(parseYesNo(yes), true, yes);
  }
  for (const no of ['No', 'no, gracias', 'mejor no', 'claro que no', 'para nada', 'tampoco']) {
    assert.equal(parseYesNo(no), false, no);
  }
});

test('anything unclear stays unanswered', () => {
  for (const unclear of ['no sé', 'No estoy segura', 'mmm', '', 'sí, pero no el horno', 'el horno']) {
    assert.equal(parseYesNo(unclear), null, unclear);
  }
});

test('moving on is not an answer', () => {
  assert.equal(wantsToContinue('sigue'), true);
  assert.equal(wantsToContinue('Listo'), true);
  assert.equal(wantsToContinue('siguiente'), true);
  assert.equal(wantsToContinue('sí'), false);
});

test('a question said aloud carries its minutes', () => {
  // On screen the minutes are small print; spoken, they must be in the
  // sentence or a hands-free yes is a yes to a number nobody heard.
  assert.equal(
    spokenQuestion({ prompt: '¿Quieres que limpiemos el horno por dentro?', extraMinutes: 14 }),
    '¿Quieres que limpiemos el horno por dentro? Serían unos 14 minutos más.',
  );
  assert.equal(spokenQuestion({ prompt: '¿Algo?', extraMinutes: 0 }), '¿Algo?');
});

test('the bot never answers its own question', () => {
  // The speaker reaches the microphone. A question containing "sí" or "no"
  // could be heard as its own answer if the speaking guard ever slipped.
  const offenders: string[] = [];
  for (const name of Object.keys(OBJECT_TIME_COST)) {
    for (const room of ROOM_TYPES) {
      const prompt = promptFor(name, room);
      if (prompt && parseYesNo(prompt) !== null) offenders.push(prompt);
    }
  }
  for (const line of [...Object.values(SAY_CHAT.es), ...Object.values(SAY_CHAT.en)]) {
    if (parseYesNo(line) !== null || wantsToContinue(line)) offenders.push(line);
  }
  // And the same questions in English.
  for (const name of Object.keys(OBJECT_TIME_COST)) {
    for (const room of ROOM_TYPES) {
      const prompt = promptFor(name, room, 'en');
      if (prompt && parseYesNo(spokenQuestion({ prompt, extraMinutes: 12 }, 'en')) !== null) offenders.push(prompt);
    }
  }
  assert.deepEqual([...new Set(offenders)], []);
  // Sanity: the check above is looking at real sentences.
  assert.ok(normalize(promptFor('oven', 'kitchen') ?? '').includes('horno'));
});

// ── The closing chat ────────────────────────────────────────────────────────

test('when: either part, both, or neither', () => {
  assert.deepEqual(parseWhen('esta semana por la mañana'), { when: 'this_week', timeOfDay: 'morning' });
  assert.deepEqual(parseWhen('La semana que viene'), { when: 'next_week' });
  assert.deepEqual(parseWhen('lo antes posible, por la tarde'), { when: 'asap', timeOfDay: 'afternoon' });
  assert.deepEqual(parseWhen('me da igual'), { timeOfDay: 'any' });
  assert.deepEqual(parseWhen('el horno'), {});
});

test('products, tools and depth are understood', () => {
  assert.equal(parseProducts('ecológicos'), 'eco');
  assert.equal(parseProducts('sin olor, por favor'), 'unscented');
  assert.equal(parseProducts('uso los míos'), 'own');
  assert.equal(parseProducts('los normales'), 'standard');
  assert.equal(parseProducts('el martes'), null);

  assert.equal(parseTools('sí, tengo'), 'customer');
  assert.equal(parseTools('No tengo'), 'bring');
  assert.equal(parseTools('tráiganlos'), 'bring');
  assert.equal(parseTools('no'), 'bring');
  assert.equal(parseTools('mmm'), null);

  assert.equal(parseDepth('a fondo'), 'deep-cleaning');
  assert.equal(parseDepth('por encima nomás'), 'house-cleaning');
  assert.equal(parseDepth('es de mudanza'), 'move-out-cleaning');
  assert.equal(parseDepth('no sé'), null);
});

test('nothing the bot says can be heard back as an answer', () => {
  // The speaking guard is a timer, and a result arriving a second after the
  // phone stops talking gets past it. "¿Por encima, a fondo o de mudanza?"
  // heard back would have booked a move-out clean.
  for (const line of [...Object.values(SAY_CHAT.es), ...Object.values(SAY_CHAT.en)]) {
    assert.equal(parseYesNo(line), null, `yes/no: ${line}`);
    assert.equal(wantsToContinue(line), false, `continue: ${line}`);
    assert.deepEqual(parseWhen(line), {}, `when: ${line}`);
    assert.equal(parseProducts(line), null, `products: ${line}`);
    assert.equal(parseTools(line), null, `tools: ${line}`);
    assert.equal(parseDepth(line), null, `depth: ${line}`);
    assert.equal(parseKids(line), null, `kids: ${line}`);
    assert.equal(parsePets(line), null, `pets: ${line}`);
    assert.equal(parseFrequency(line), null, `frequency: ${line}`);
    assert.equal(parseName(line), null, `name: ${line}`);
    assert.equal(wantsToFinishWalk(line), false, `finish: ${line}`);
    assert.equal(templateFromSpeech(line), null, `room: ${line}`);
  }
});

// ── Who lives there, and how it is kept ─────────────────────────────────────

test('children: a yes, a no, or a number — never the bare word the question says', () => {
  for (const yes of ['sí', 'dos', 'tengo dos hijos', 'sí, un bebé', 'tenemos niños', 'yes', 'two', 'we have kids']) {
    assert.equal(parseKids(yes), true, yes);
  }
  for (const no of ['no', 'no hay niños', 'no tenemos hijos', 'ninguno', 'no kids', 'none']) {
    assert.equal(parseKids(no), false, no);
  }
  for (const unclear of ['niños', 'children', 'no sé', 'a veces vienen mis nietos']) {
    assert.equal(parseKids(unclear), null, unclear);
  }
});

test('pets: which ones, and a plain yes is not an answer', () => {
  assert.equal(parsePets('un perro'), 'dog');
  assert.equal(parsePets('tengo dos gatos'), 'cat');
  assert.equal(parsePets('perro y gato'), 'both');
  assert.equal(parsePets('a dog and two cats'), 'both');
  assert.equal(parsePets('un conejo'), 'other');
  assert.equal(parsePets('no'), 'none');
  assert.equal(parsePets('no tengo perro'), 'none');
  assert.equal(parsePets('no, pero tengo un gato'), 'cat');
  assert.equal(parsePets("we don't have pets"), 'none');
  assert.equal(parsePets('sí'), null);
  assert.equal(parsePets('mascotas'), null);
});

test('how often the home is cleaned', () => {
  assert.equal(parseFrequency('cada semana'), 'weekly');
  assert.equal(parseFrequency('dos veces por semana'), 'weekly');
  assert.equal(parseFrequency('cada dos semanas'), 'biweekly');
  assert.equal(parseFrequency('cada quince días'), 'biweekly');
  assert.equal(parseFrequency('una vez al mes'), 'monthly');
  assert.equal(parseFrequency('hace tiempo que no'), 'rarely');
  assert.equal(parseFrequency('casi nunca'), 'rarely');
  assert.equal(parseFrequency('every other week'), 'biweekly');
  assert.equal(parseFrequency('once a month'), 'monthly');
  assert.equal(parseFrequency('not in a while'), 'rarely');
  assert.equal(parseFrequency('no sé'), null);
});

test('the household goes to the company in Spanish, and a "no" is said as a no', () => {
  assert.equal(
    visitNote({ kids: false, pets: 'dog', frequency: 'rarely' }),
    'Niños en casa: no. Mascotas: perro. Cada cuánto se limpia: hace tiempo que no.',
  );
  assert.equal(visitNote({ kids: true }), 'Niños en casa: sí.');
});

test('the company gets one readable paragraph, or nothing', () => {
  assert.equal(visitNote({}), undefined);
  assert.equal(
    visitNote({ when: 'this_week', timeOfDay: 'morning', products: 'eco', tools: 'customer' }),
    'Día: esta semana, por la mañana. Productos: ecológicos. Aspiradora y trapeador: los tiene el cliente.',
  );
  assert.equal(visitNote({ when: 'date', date: '2026-12-03' }), 'Día: el jueves 3 de diciembre.');
  // Chose "Elegir día" and never picked one: say nothing rather than "el undefined".
  assert.equal(visitNote({ when: 'date' }), undefined);
  assert.equal(visitNote({ products: 'own', tools: 'bring' }), 'Productos: usa los del cliente. Aspiradora y trapeador: hay que llevarlos.');
});

// ── English ─────────────────────────────────────────────────────────────────

test('English answers are understood, and Spanish ones still are', () => {
  for (const yes of ['Yes', 'yeah', 'Sure', 'yes please', 'of course', 'go ahead', 'sí']) {
    assert.equal(parseYesNo(yes), true, yes);
  }
  for (const no of ['No', 'nope', 'no thanks', 'not really', 'no thank you']) {
    assert.equal(parseYesNo(no), false, no);
  }
  for (const unclear of ["I don't know", 'not sure', 'maybe', 'the oven']) {
    assert.equal(parseYesNo(unclear), null, unclear);
  }
  assert.equal(wantsToContinue('next'), true);
  assert.equal(wantsToContinue('keep going'), true);
});

test('"next week" is a day, not "move on" — in either language', () => {
  // The chat used to check "move on" first: "next week" skipped the question.
  assert.equal(wantsToContinue('next week'), false);
  assert.equal(wantsToContinue('la semana siguiente'), false);
  assert.equal(wantsToContinue('la siguiente semana'), false);
  assert.deepEqual(parseWhen('next week in the afternoon'), { when: 'next_week', timeOfDay: 'afternoon' });
  assert.deepEqual(parseWhen('as soon as possible'), { when: 'asap' });
  assert.deepEqual(parseWhen('this week, any time'), { when: 'this_week', timeOfDay: 'any' });
});

test('English products, tools and depth are understood', () => {
  assert.equal(parseProducts('eco-friendly please'), 'eco');
  assert.equal(parseProducts('fragrance free'), 'unscented');
  assert.equal(parseProducts('I will use mine'), 'own');
  assert.equal(parseProducts('the usual'), 'standard');
  assert.equal(parseTools('yes, I have them'), 'customer');
  assert.equal(parseTools("I don't have a vacuum"), 'bring');
  assert.equal(parseTools('please bring yours'), 'bring');
  assert.equal(parseDepth('a deep clean'), 'deep-cleaning');
  assert.equal(parseDepth("we're moving out"), 'move-out-cleaning');
  assert.equal(parseDepth('just standard'), 'house-cleaning');
});

test('the minutes are said in the walk\'s language', () => {
  assert.equal(
    spokenQuestion({ prompt: 'Would you like us to clean the inside of the oven?', extraMinutes: 14 }, 'en'),
    'Would you like us to clean the inside of the oven? That is about 14 more minutes.',
  );
});
