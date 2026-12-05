import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * Effort beside the minutes: steps and bends per room, the door-to-door
 * totals, and "¿qué tan duro fue?" — kept the way the store keeps minutes,
 * and never anywhere near a price or a person's age.
 */

delete process.env.DATABASE_URL;

test('each room keeps what was counted while it was open; the job keeps its totals and its rating', async () => {
  const { startSession, startRoom, closeOpenSegment, endSession } = await import('../lib/activity/store');
  const who = `effort-${Date.now()}`;

  await startSession(who, 'Casa de prueba', 'house-cleaning', { source: 'test' });
  await startRoom(who, 'kitchen');
  // Into the living room: the kitchen closes with its count.
  await startRoom(who, 'living_room', undefined, {}, { steps: 820, bends: 31 });
  // A pause: the living room closes with its count.
  await closeOpenSegment(who, { steps: 1450, bends: 12 });
  await startRoom(who, 'bedroom');
  const done = await endSession(who, {
    closing: { steps: 300, bends: 40 },
    total: { steps: 2900, bends: 90 },
    motionVersion: 'motion-1',
    effort: 7,
  });

  assert.ok(done);
  const [kitchen, living, bedroom] = done!.segments;
  assert.deepEqual([kitchen.steps, kitchen.bends], [820, 31]);
  assert.deepEqual([living.steps, living.bends], [1450, 12]);
  assert.deepEqual([bedroom.steps, bedroom.bends], [300, 40]);
  // Door to door is more than the rooms: the walking between them is effort too.
  assert.equal(done!.steps, 2900);
  assert.equal(done!.bends, 90);
  assert.equal(done!.motionVersion, 'motion-1');
  assert.equal(done!.effort, 7);
});

test('nothing counted stays empty, never zero; and a job closed late keeps no totals', async () => {
  const { startSession, startRoom, endSession, closeForgottenSession } = await import('../lib/activity/store');

  const quiet = `effort-quiet-${Date.now()}`;
  await startSession(quiet, undefined, undefined, { source: 'test' });
  await startRoom(quiet, 'bathroom');
  const plain = await endSession(quiet);
  assert.equal(plain!.segments[0].steps, undefined, 'a phone that counted nothing records nothing');
  assert.equal(plain!.steps, undefined);
  assert.equal(plain!.effort, undefined, 'an unanswered question stays unanswered');

  const late = `effort-late-${Date.now()}`;
  await startSession(late, undefined, undefined, { source: 'test' });
  await startRoom(late, 'kitchen');
  const closed = await closeForgottenSession(late);
  assert.equal(closed!.closedLate, true);
  assert.equal(closed!.steps, undefined);
  assert.equal(closed!.effort, undefined);
});

test('the route bounds what a phone may claim, and the effort is 1 to 10', () => {
  const route = readFileSync('app/api/activity/route.ts', 'utf8');
  assert.match(route, /steps: z\.number\(\)\.int\(\)\.min\(0\)\.max\(100_000\)/);
  assert.match(route, /effort: z\.number\(\)\.int\(\)\.min\(1\)\.max\(10\)/);
  // A forgotten job was not counted to its end: it takes no totals.
  assert.match(route, /body\.forgotten\s*\?\s*await closeForgottenSession\(loggedBy\)/);
});

test('effort never reaches a price, and no age or body is asked for', () => {
  // The same rule as the pace model (docs/APRENDIZAJE.md §5b): measured per
  // person, never predicted from who the person is.
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  const worker = schema.slice(schema.indexOf('model Worker {'), schema.indexOf('}', schema.indexOf('model Worker {')));
  assert.doesNotMatch(worker, /\b(age|birth|dob|weight|height|edad)\b/i, 'Worker has no age or body columns');

  for (const file of ['lib/vision/pricing.ts', 'lib/vision/estimate.ts', 'app/api/vision/analyze/route.ts']) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /workers\/motion|\.effort\b|\bsteps\b/, `${file} does not read effort`);
  }
});
