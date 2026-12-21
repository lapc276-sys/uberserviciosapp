import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan,
  nextSpaceKey,
  openSpace,
  planFrameCount,
  stepsFromSeen,
  captionFor,
  templateFromSpeech,
  MAX_GUIDED_FRAMES,
  OPEN_RESERVE_FRAMES,
  OPEN_WALK_FRAMES,
  SPACE_TEMPLATES,
  type CaptureStep,
} from '../lib/capture/guide';
import { coerceScout } from '../lib/vision/scout';
import {
  COMMANDS,
  SAY_CHAT,
  SAY_CHOOSE,
  parseName,
  parseYesNo,
  wantsToContinue,
  wantsToFinishWalk,
} from '../lib/capture/conversation';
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

// ── The open walk: spaces added as the person reaches them ─────────────────

/** Adds spaces one after another the way the chooser does, until one does not fit. */
function walk(kinds: string[]): { steps: CaptureStep[]; added: string[]; refused: string[]; lightened: string[] } {
  let steps: CaptureStep[] = [];
  const added: string[] = [];
  const refused: string[] = [];
  const lightened: string[] = [];
  for (const kind of kinds) {
    const space = openSpace(kind, steps, OPEN_WALK_FRAMES - planFrameCount(steps));
    if (!space) {
      refused.push(kind);
      continue;
    }
    steps = [...steps, ...space.steps];
    added.push(space.steps[0].spaceKey);
    if (space.lightened) lightened.push(space.steps[0].spaceKey);
  }
  return { steps, added, refused, lightened };
}

test('an open walk numbers a second space of a kind, and names it so', () => {
  const { steps, added } = walk(['kitchen', 'bathroom', 'bathroom']);
  assert.deepEqual(added, ['kitchen-1', 'bathroom-1', 'bathroom-2']);
  assert.equal(steps.find((s) => s.spaceKey === 'bathroom-1')?.spaceLabel, 'Baño');
  assert.equal(steps.find((s) => s.spaceKey === 'bathroom-2')?.spaceLabel, 'Baño 2');
  assert.equal(steps.find((s) => s.spaceKey === 'bathroom-2')?.en.spaceLabel, 'Bathroom 2');
  // A removed space frees its number for the next one.
  assert.equal(nextSpaceKey([{ spaceKey: 'bathroom-2' }], 'bathroom').key, 'bathroom-1');
});

test('a typical home fits whole, and the walk never passes the frame budget', () => {
  const home = walk(['kitchen', 'bathroom', 'bathroom', 'bedroom', 'bedroom', 'living_room', 'dining_room']);
  assert.deepEqual(home.refused, []);
  assert.ok(planFrameCount(home.steps) <= OPEN_WALK_FRAMES);
  // Kitchens and bathrooms keep every shot; what gives is the later bedrooms and the dining room.
  assert.ok(!home.lightened.some((k) => k.startsWith('kitchen') || k.startsWith('bathroom')), home.lightened.join());
  // Every space added keeps its sweep: the one frame of the whole room.
  for (const key of home.added) {
    assert.ok(home.steps.some((s) => s.spaceKey === key && s.mode === 'pan'), `${key} lost its sweep`);
  }

  // Keep adding rooms: they get lighter, then stop — and the budget holds throughout.
  const big = walk([...Array(20)].map((_, i) => SPACE_TEMPLATES[i % SPACE_TEMPLATES.length].key));
  assert.ok(planFrameCount(big.steps) <= OPEN_WALK_FRAMES);
  assert.ok(big.refused.length > 0, 'a walk that never says no has no budget');
  // Room is left for "¿me salté algo?" at the review.
  assert.ok(OPEN_WALK_FRAMES < MAX_GUIDED_FRAMES);
});

test('a bedroom gives way to what is still to come; a kitchen and a closet do not halve', () => {
  // Plenty left: the whole set.
  assert.equal(openSpace('bedroom', [], 30)?.lightened, false);
  // Not enough to keep the reserve afterwards: sweep and one close-up.
  const tight = openSpace('bedroom', [], 5 + OPEN_RESERVE_FRAMES - 1);
  assert.equal(tight?.lightened, true);
  assert.equal(tight?.steps.filter((s) => s.mode !== 'pan').length, 1);
  // Only the sweep left.
  const sweep = openSpace('bedroom', [], 2);
  assert.deepEqual(sweep?.steps.map((s) => s.mode), ['pan']);
  // Not even that.
  assert.equal(openSpace('bedroom', [], 1), null);

  // A kitchen short of frames drops optional shots, and only as many as it must.
  const whole = openSpace('kitchen', [], 99)!;
  const kitchen = openSpace('kitchen', [], 8)!;
  const required = (list: CaptureStep[]) => list.filter((s) => s.mode !== 'pan' && !s.optional).length;
  assert.equal(kitchen.lightened, true);
  assert.equal(planFrameCount(kitchen.steps), 8);
  assert.equal(required(kitchen.steps), required(whole.steps), 'optional shots go first');
  assert.equal(kitchen.steps[0].mode, 'pan');

  // A closet is closed, open, top and bottom — or nothing.
  assert.equal(openSpace('closet', [], 3), null);
  assert.equal(openSpace('closet', [], 4)?.steps.length, 4);
});

test('a spoken room names a kind of space, any number of times', () => {
  assert.equal(templateFromSpeech('vamos al baño'), 'bathroom');
  assert.equal(templateFromSpeech('el baño dos'), 'bathroom');
  assert.equal(templateFromSpeech('la cocina'), 'kitchen');
  assert.equal(templateFromSpeech('the bedroom'), 'bedroom');
  assert.equal(templateFromSpeech('la sala'), 'living_room');
  assert.equal(templateFromSpeech('el clóset del pasillo'), 'closet');
  assert.equal(templateFromSpeech('el cuarto de lavado'), 'laundry');
  assert.equal(templateFromSpeech('el lavadero'), 'laundry');
  assert.equal(templateFromSpeech('las escaleras'), 'hallway');
  assert.equal(templateFromSpeech('no sé'), null);
  assert.equal(templateFromSpeech('espera un momento'), null);
});

test('"ya es todo" ends the walk; nothing the bot says does', () => {
  for (const said of ['ya es todo', 'Eso es todo', 'ya está todo', 'nada más', "that's all", 'that is it', 'nothing else']) {
    assert.equal(wantsToFinishWalk(said), true, said);
  }
  for (const said of ['la cocina', 'todavía no', 'falta el baño', 'terminamos aquí']) {
    assert.equal(wantsToFinishWalk(said), false, said);
  }
});

test('the walk understands a name, and never its own question as one', () => {
  assert.equal(parseName('Me llamo Ana'), 'Ana');
  assert.equal(parseName('soy josé de la cruz'), 'José de la Cruz');
  assert.equal(parseName('Ana María'), 'Ana María');
  assert.equal(parseName('Hola, soy Luis'), 'Luis');
  assert.equal(parseName('my name is John'), 'John');
  assert.equal(parseName("I'm Maria"), 'Maria');
  for (const said of ['¿Cómo te llamas?', 'cómo te llamas', 'what is your name', 'me llamo', 'hola', 'no', 'sí', 'la cocina',
    'prefiero no decirlo', 'no sé', 'soy de Brooklyn', 'uno dos tres cuatro cinco']) {
    assert.equal(parseName(said), null, said);
  }
});

test('nothing said while asking where to go names a room or ends the walk', () => {
  for (const lang of ['es', 'en'] as const) {
    const say = SAY_CHOOSE[lang];
    const lines = [say.askName, say.greet(null), say.greet('Ana'), say.next, say.more, say.looking, say.seen, SAY_CHAT[lang].done];
    for (const line of lines) {
      assert.equal(templateFromSpeech(line), null, `${line} would add a room`);
      assert.equal(wantsToFinishWalk(line), false, `${line} would end the walk`);
      assert.equal(parseYesNo(line), null, line);
      assert.equal(wantsToContinue(line), false, line);
      const words = normalize(line).split(' ');
      assert.ok(!COMMANDS[lang].capture.some((w) => words.includes(w)), `${line} would take a shot`);
      assert.ok(!COMMANDS[lang].skip.some((w) => normalize(line).includes(w)), `${line} would skip`);
    }
    // The question about the name, heard back whole or in part, is no name.
    for (const part of [say.askName, ...say.askName.split(/[!?¿¡,.]/)]) {
      assert.equal(parseName(part), null, part);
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
