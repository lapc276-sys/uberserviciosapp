import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MotionCounter, motionBetween, MOTION_RULES, type MotionSample } from '../lib/workers/motion';

/**
 * The step and bend counter, against synthetic signals.
 *
 * These prove the arithmetic does what it says — a walk is counted, a still
 * phone is not, a nod is not a bend. They do NOT prove the thresholds are
 * right for a cleaner in a Brooklyn walk-up: that takes a real job with the
 * steps counted by hand, and the rules are named hypotheses until then.
 */

const G = 9.81;
const HZ = 60;

/** Samples at 60 Hz from t0 for `seconds`, from a function of time in seconds. */
function signal(t0: number, seconds: number, at: (s: number) => [number, number, number]): MotionSample[] {
  const out: MotionSample[] = [];
  for (let i = 0; i < seconds * HZ; i++) {
    const s = i / HZ;
    const [x, y, z] = at(s);
    out.push({ t: t0 + s * 1000, x, y, z });
  }
  return out;
}

/** Deterministic noise, so a failure can be reproduced. */
function noise(seed: number) {
  let n = seed;
  return (amp: number) => {
    n = (n * 1103515245 + 12345) % 2147483648;
    return ((n / 2147483648) * 2 - 1) * amp;
  };
}

/** Upright phone (gravity along y), walking at `hz` footfalls a second. */
function walk(t0: number, seconds: number, hz = 2, amp = 2.5, seed = 1) {
  const jitter = noise(seed);
  return signal(t0, seconds, (s) => [
    0.6 * Math.sin(Math.PI * hz * s) + jitter(0.15),
    G + amp * Math.sin(2 * Math.PI * hz * s) + jitter(0.15),
    jitter(0.15),
  ]);
}

/** Gravity tilted `deg` forward from upright, with a little noise. */
function tilted(t0: number, seconds: number, deg: (s: number) => number, seed = 2) {
  const jitter = noise(seed);
  return signal(t0, seconds, (s) => {
    const a = (deg(s) * Math.PI) / 180;
    return [jitter(0.05), G * Math.cos(a) + jitter(0.05), G * Math.sin(a) + jitter(0.05)];
  });
}

function count(samples: MotionSample[]) {
  const c = new MotionCounter();
  for (const s of samples) c.push(s);
  return c;
}

test('a walk is counted, one step per footfall', () => {
  // 30 s at two footfalls a second: 60 steps.
  const c = count(walk(0, 30));
  assert.ok(c.steps >= 56 && c.steps <= 61, `counted ${c.steps}`);
  assert.equal(c.bends, 0, 'walking upright is not bending');
});

test('a still phone, and a phone being shaken a little, count nothing', () => {
  const jitter = noise(7);
  assert.equal(count(signal(0, 60, () => [jitter(0.1), G + jitter(0.1), jitter(0.1)])).steps, 0);
  // Wiping a counter: a quick, small shake, under the footfall threshold.
  const wipe = count(signal(0, 30, (s) => [0.5 * Math.sin(2 * Math.PI * 4 * s), G + 0.8 * Math.sin(2 * Math.PI * 4 * s), 0]));
  assert.equal(wipe.steps, 0);
});

test('isolated jolts are not a walk: footfalls only count in a run', () => {
  // A hard knock every 2.5 s — putting a bucket down, closing a cupboard.
  const knocks = signal(0, 40, (s) => {
    const phase = s % 2.5;
    return [0, G + (phase < 0.08 ? 6 : 0), 0];
  });
  assert.equal(count(knocks).steps, 0);
  // Three steps and a stop is not counted; four is. (Each walk ends in a
  // trough, so the cut itself is not a footfall.)
  const three = count([...signal(0, 2, () => [0, G, 0]), ...walk(2000, 1.375), ...signal(3375, 3, () => [0, G, 0])]);
  assert.equal(three.steps, 0, `three footfalls counted ${three.steps}`);
  const four = count([...signal(0, 2, () => [0, G, 0]), ...walk(2000, 1.875), ...signal(3875, 3, () => [0, G, 0])]);
  assert.equal(four.steps, MOTION_RULES.minRun, `four footfalls counted ${four.steps}`);
});

test('soft steps, and a heel strike with its second bump, are each one step', () => {
  // Short steps carrying things: a soft ±1 m/s².
  const soft = count(walk(0, 30, 2, 1.0));
  assert.ok(soft.steps >= 57 && soft.steps <= 61, `soft walk counted ${soft.steps}`);

  // A sharp heel strike and a smaller push-off 150 ms later, 2.5 steps a second.
  const bump = (x: number) => Math.exp(-(x * x) / (2 * 0.035 * 0.035));
  const heel = count(
    signal(0, 30, (s) => {
      const ph = s % 0.4;
      return [0, G - 1 + 3 * bump(ph - 0.05) + 2.1 * bump(ph - 0.2), 0];
    }),
  );
  assert.ok(heel.steps >= 72 && heel.steps <= 76, `heel-strike walk (75) counted ${heel.steps}`);
});

test('what is not walking counts nothing: a sideways wipe, a mop, a fast bounce', () => {
  assert.equal(count(signal(0, 30, (s) => [3 * Math.sin(2 * Math.PI * 3 * s), G, 0])).steps, 0, 'wipe');
  assert.equal(
    count(signal(0, 30, (s) => [4 * Math.sin(2 * Math.PI * s), G + 0.4 * Math.sin(4 * Math.PI * s), 0])).steps,
    0,
    'mop',
  );
  // Up and down three and a half times a second: a rhythm, but not a walk.
  assert.equal(count(signal(0, 30, (s) => [0, G + 2 * Math.sin(2 * Math.PI * 3.5 * s), 0])).steps, 0, 'bounce');
});

test('bending down to the floor is a bend; looking down at a counter, or a nod, is not', () => {
  // Learn upright, then five bends of 70° held for 1.2 s, with 2 s upright between.
  const parts: MotionSample[] = [...tilted(0, 3, () => 0)];
  let t = 3000;
  for (let i = 0; i < 5; i++) {
    parts.push(...tilted(t, 1.2, () => 70));
    t += 1200;
    parts.push(...tilted(t, 2, () => 0));
    t += 2000;
  }
  assert.equal(count(parts).bends, 5);

  // Looking down at a counter: 30° for a long time.
  assert.equal(count([...tilted(0, 3, () => 0), ...tilted(3000, 10, () => 30)]).bends, 0);
  // A nod: 60° for a third of a second.
  assert.equal(count([...tilted(0, 3, () => 0), ...tilted(3000, 0.3, () => 60), ...tilted(3300, 3, () => 0)]).bends, 0);
  // Wobbling around the threshold while bent is still one bend.
  const wobble = count([...tilted(0, 3, () => 0), ...tilted(3000, 4, (s) => 50 + 8 * Math.sin(2 * Math.PI * 1.5 * s)), ...tilted(7000, 2, () => 0)]);
  assert.equal(wobble.bends, 1);
});

test('upright is learned from the mount, whichever way round the phone sits', () => {
  // Phone sideways in the chest mount: "down" is along x, not y.
  const sideways = (t0: number, seconds: number, deg: number) =>
    signal(t0, seconds, () => {
      const a = (deg * Math.PI) / 180;
      return [G * Math.cos(a), 0, G * Math.sin(a)];
    });
  const c = count([...sideways(0, 3, 0), ...sideways(3000, 1.5, 75), ...sideways(4500, 2, 0)]);
  assert.equal(c.bends, 1);
});

test('walking, a bend, more walking: both are counted', () => {
  const c = count([...walk(0, 10), ...tilted(10000, 1.5, () => 80), ...walk(11500, 10, 2, 2.5, 9)]);
  assert.equal(c.bends, 1);
  assert.ok(c.steps >= 34 && c.steps <= 41, `counted ${c.steps}`);
});

test('the screen going off and on again is not a step', () => {
  // Walk, nothing for 5 s, then the phone resumes at a different reading.
  const c = count([...walk(0, 10), ...signal(15000, 5, () => [0, G + 3, 0]), ...walk(20000, 10)]);
  assert.ok(c.steps >= 34 && c.steps <= 41, `counted ${c.steps}`);
  assert.equal(c.bends, 0);
});

test('garbage samples are ignored, and a segment is the difference of two snapshots', () => {
  const c = new MotionCounter();
  c.push({ t: 0, x: Number.NaN, y: G, z: 0 });
  c.push({ t: 10, x: 0, y: Number.POSITIVE_INFINITY, z: 0 });
  assert.equal(c.samples, 0);
  assert.deepEqual(motionBetween({ steps: 120, bends: 4 }, { steps: 300, bends: 9 }), { steps: 180, bends: 5 });
  assert.deepEqual(motionBetween({ steps: 300, bends: 9 }, { steps: 120, bends: 4 }), { steps: 0, bends: 0 });
});
