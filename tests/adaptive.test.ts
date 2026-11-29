import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan,
  moveSpaceNext,
  pendingSpaces,
  spaceFromSpeech,
  stepsFromSeen,
  captionFor,
  type CaptureStep,
} from '../lib/capture/guide';
import { theSpace } from '../lib/capture/roomcheck';
import { coerceScout } from '../lib/vision/scout';
import { COMMANDS, SAY_CHOOSE, parseYesNo, wantsToContinue } from '../lib/capture/conversation';
import { normalize } from '../lib/vision/voice-commands';

/** The pan of a space, as the plan builds it. */
function panOf(spaceKey: string): CaptureStep {
  const plan = buildPlan({ kitchen: 1, bathroom: 2, living_room: 1, closet: 1 });
  const pan = plan.steps.find((s) => s.spaceKey === spaceKey && s.mode === 'pan');
  assert.ok(pan, spaceKey);
  return pan;
}

const seen = (name: string, frame?: number, confidence = 0.8) => ({ name, confidence, ...(frame ? { frame } : {}) });

test('a room is guided only through what was seen, in the order it sits along the sweep, floor last', () => {
  const steps = stepsFromSeen(
    panOf('kitchen-1'),
    [seen('refrigerator', 1), seen('stove', 2), seen('oven', 2), seen('range hood', 2), seen('sink', 3), seen('cabinet', 4)],
    8,
  );
  assert.ok(steps);
  assert.deepEqual(
    steps.map((s) => s.title),
    ['Dentro de la nevera', 'Estufa y hornillas', 'Dentro del horno', 'Campana', 'Fregadero', 'Dentro de los gabinetes', 'Suelo'],
  );
  // No microwave was seen, so nobody is asked to open one.
  assert.ok(!steps.some((s) => s.title === 'Dentro del microondas'));
  // Every step belongs to the room, and its caption still groups it with the pan.
  for (const s of steps) {
    assert.equal(s.spaceKey, 'kitchen-1');
    assert.equal(s.mode, 'settle');
    assert.match(captionFor(s), /^\[kitchen-1\] kitchen — /);
  }
  assert.equal(new Set(steps.map((s) => s.id)).size, steps.length, 'ids are unique');
  assert.equal(steps.find((s) => s.title === 'Dentro del horno')?.after, 'Ya está, ciérralo.');
  assert.equal(steps.find((s) => s.title === 'Dentro del horno')?.en.spaceLabel, 'Kitchen');
});

test('fewer close-ups than were found keeps the ones that weigh most, still in sweep order', () => {
  const steps = stepsFromSeen(
    panOf('kitchen-1'),
    [seen('trash can', 1), seen('sink', 3), seen('stove', 2), seen('oven', 4), seen('countertop', 1)],
    3,
  );
  // Stove 90, oven 85, sink 80 beat the floor (70), countertops and the trash.
  assert.deepEqual(steps?.map((s) => s.title), ['Estufa y hornillas', 'Fregadero', 'Dentro del horno']);
});

test('what the scout could not place goes after what it could', () => {
  const steps = stepsFromSeen(panOf('bathroom-2'), [seen('toilet'), seen('shower', 2), seen('mirror', 1)], 4);
  assert.deepEqual(steps?.map((s) => s.title), ['Lavamanos y espejo', 'Ducha o bañera', 'Inodoro', 'Suelo']);
  assert.equal(steps?.[0].spaceLabel, 'Baño 2');
});

test('a look that found nothing to guide by, or a space with its own order, keeps the fixed script', () => {
  assert.equal(stepsFromSeen(panOf('kitchen-1'), [], 8), null);
  assert.equal(stepsFromSeen(panOf('kitchen-1'), [seen('oven', 1, 0.3)], 8), null, 'a guess is not a sighting');
  assert.equal(stepsFromSeen(panOf('kitchen-1'), [seen('sofa', 1)], 8), null, 'nothing a kitchen asks about');
  // A closet is opened in a fixed order: closed, open, top, bottom.
  const closet = buildPlan({ closet: 1 }).steps[0];
  assert.equal(stepsFromSeen(closet, [seen('closet', 1)], 4), null);
});

test('the room chooser moves one space next and keeps the rest in order', () => {
  const plan = buildPlan({ kitchen: 1, bathroom: 2, living_room: 1 }).steps;
  assert.deepEqual(
    pendingSpaces(plan, 0).map((s) => s.spaceKey),
    ['kitchen-1', 'bathroom-1', 'bathroom-2', 'living_room-1'],
  );
  const moved = moveSpaceNext(plan, 0, 'living_room-1');
  assert.equal(moved.length, plan.length);
  assert.deepEqual(
    pendingSpaces(moved, 0).map((s) => s.spaceKey),
    ['living_room-1', 'kitchen-1', 'bathroom-1', 'bathroom-2'],
  );
  // Steps of a space stay together and in their own order.
  const living = moved.filter((s) => s.spaceKey === 'living_room-1').map((s) => s.id);
  assert.deepEqual(living, plan.filter((s) => s.spaceKey === 'living_room-1').map((s) => s.id));
  // Already-filmed steps are never moved.
  const firstKitchen = plan.filter((s) => s.spaceKey === 'kitchen-1').length;
  const later = moveSpaceNext(plan, firstKitchen, 'bathroom-2');
  assert.deepEqual(later.slice(0, firstKitchen), plan.slice(0, firstKitchen));
  assert.equal(later[firstKitchen].spaceKey, 'bathroom-2');
});

test('a spoken room picks a space still to film', () => {
  const plan = buildPlan({ kitchen: 1, bathroom: 2, living_room: 1 }).steps;
  const pending = pendingSpaces(plan, 0);
  assert.equal(spaceFromSpeech('vamos al baño', pending), 'bathroom-1');
  assert.equal(spaceFromSpeech('el baño dos', pending), 'bathroom-2');
  assert.equal(spaceFromSpeech('la sala', pending), 'living_room-1');
  assert.equal(spaceFromSpeech('kitchen', pending), 'kitchen-1');
  assert.equal(spaceFromSpeech('no sé', pending), null);
  const withoutKitchen = pending.filter((s) => s.spaceKey !== 'kitchen-1');
  assert.equal(spaceFromSpeech('la cocina', withoutKitchen), null, 'a room already filmed cannot be chosen');
});

test('the chooser never says a room, so the phone cannot choose by hearing itself', () => {
  const plan = buildPlan({ kitchen: 1, bathroom: 2, living_room: 1, bedroom: 2, dining_room: 1, laundry: 1, office: 1 }).steps;
  const pending = pendingSpaces(plan, 0);
  for (const lang of ['es', 'en'] as const) {
    for (const line of [SAY_CHOOSE[lang].first, SAY_CHOOSE[lang].next, SAY_CHOOSE[lang].looking]) {
      assert.equal(spaceFromSpeech(line, pending), null, line);
      assert.equal(parseYesNo(line), null, line);
      assert.equal(wantsToContinue(line), false, line);
      const words = normalize(line).split(' ');
      assert.ok(!COMMANDS[lang].capture.some((w) => words.includes(w)), `${line} would take a shot`);
      assert.ok(!COMMANDS[lang].skip.some((w) => normalize(line).includes(w)), `${line} would skip`);
    }
  }
});

test('"vamos con…" after an unanswered chooser holds no camera command', () => {
  // Said at the start of the next instruction, where "listo" shoots and
  // "saltar" skips.
  const plan = buildPlan({ kitchen: 1, bathroom: 2, living_room: 1, bedroom: 2, dining_room: 1, laundry: 1, office: 1 }).steps;
  for (const lang of ['es', 'en'] as const) {
    for (const space of pendingSpaces(plan, 0)) {
      const label = lang === 'en' ? space.en.spaceLabel : space.spaceLabel;
      const line = SAY_CHOOSE[lang].starting(theSpace(space.roomType, label, lang));
      const text = normalize(line);
      assert.ok(!COMMANDS[lang].capture.some((w) => text.split(' ').includes(w)), `${line} would take a shot`);
      assert.ok(!COMMANDS[lang].skip.some((w) => text.includes(w)), `${line} would skip`);
    }
  }
});

test('"siguiente" keeps what is in front of the camera; skipping is said as skipping', () => {
  assert.ok(COMMANDS.es.capture.includes('siguiente'));
  assert.ok(!COMMANDS.es.skip.includes('siguiente'));
  assert.ok(COMMANDS.en.capture.includes('next'));
  assert.ok(!COMMANDS.en.skip.includes('next'));
});

test('the scout keeps where along the sweep each thing is, and drops a position it made up', () => {
  const result = coerceScout(
    {
      scene: 'kitchen',
      sceneConfidence: 0.9,
      objects: [
        { name: 'oven', count: 1, confidence: 0.9, frame: 2 },
        { name: 'sink', count: 1, confidence: 0.8, frame: 9 },
        { name: 'stove', count: 1, confidence: 0.8, frame: 1.5 },
        { name: 'refrigerator', count: 1, confidence: 0.8 },
      ],
    },
    4,
  );
  const byName = Object.fromEntries(result.objects.map((o) => [o.name, o.frame]));
  assert.deepEqual(byName, { oven: 2, sink: undefined, stove: undefined, refrigerator: undefined });
});
