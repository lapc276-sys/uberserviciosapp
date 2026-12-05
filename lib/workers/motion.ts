/**
 * Steps and bends, counted on the phone from its accelerometer while
 * hands-free mode films a job (owner's request, 5 dec 2026).
 *
 * Minutes say how long a job took; they do not say what it cost the body.
 * Two hours wiping counters and two hours carrying toys from room to room are
 * the same minutes and not the same day. Sport measures this as EXTERNAL load
 * — what was done: steps, bends, accelerations — beside INTERNAL load, how
 * hard it was for that person (the "¿qué tan duro fue?" asked at "Me voy").
 * This file is the external half.
 *
 * Only in hands-free mode, on purpose. A web page stops receiving motion when
 * the screen turns off, and in the normal timer the phone goes into a pocket
 * between rooms: counts from there would be a fraction of the walking that
 * looks like all of it. Hands-free keeps the screen awake (wake lock) because
 * it is filming.
 *
 * Measured per person, never predicted from who the person is: no age, no
 * body. See CLAUDE.md and docs/APRENDIZAJE.md §5b.
 *
 * Every number in MOTION_RULES is a HYPOTHESIS — set by hand, checked only
 * against synthetic signals in tests/motion.test.ts, not against a real job.
 * The raw sensors are recorded beside (SensorChunk), so a better counter can
 * recount every job later; MOTION_VERSION says which rules produced a count.
 */

export const MOTION_VERSION = 'motion-1';

export const MOTION_RULES = {
  /** Smoothing of the acceleration's size. Footfalls live around 1.5–2.5 Hz. */
  smoothMs: 40,
  /** The slow baseline taken away from it: gravity and drift. */
  baselineMs: 1000,
  /**
   * How far a footfall must rise from the valley before it, m/s². A swing,
   * not a height: footfalls come in different shapes (a sharp heel, a soft
   * shuffle), and a height threshold that suits one misses the other. Low
   * enough for the short steps of somebody carrying things; a wipe or a mop
   * moves the phone sideways, which barely changes the size of the
   * acceleration, and a heel strike's second bump rises from a shallow
   * valley and is not counted twice.
   */
  minSwing: 1.2,
  /**
   * A full swing sooner than this after the last one is a rhythm too fast to
   * be walking — 330 ms is three steps a second, a hurry — and it breaks the
   * run instead of counting.
   */
  minStepGapMs: 330,
  /** A gap longer than this ends a walk. */
  maxStepGapMs: 1500,
  /**
   * Footfalls only count in a run of at least this many. Scrubbing shakes the
   * phone too, but not four times in a regular rhythm while moving.
   */
  minRun: 4,
  /** Gravity's direction, smoothed over this: posture, not shaking. */
  postureMs: 400,
  /** Tilt away from upright that counts as bending down, in degrees. */
  bendDeg: 45,
  /** Back under this ends the bend, so wobbling around 45° is one bend. */
  releaseDeg: 25,
  /** Bent for at least this long: a nod is not a bend. */
  minBendMs: 600,
  /** How slowly "upright" follows the posture while walking. */
  uprightMs: 3000,
  /** A gap in the samples longer than this (screen off, app left): start the filters again. */
  resetGapMs: 1000,
} as const;

/** accelerationIncludingGravity, m/s², at time t in ms. */
export interface MotionSample {
  t: number;
  x: number;
  y: number;
  z: number;
}

export interface MotionCounts {
  steps: number;
  bends: number;
}

type Vec = [number, number, number];

function norm(v: Vec): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function unit(v: Vec): Vec | null {
  const n = norm(v);
  return n > 1e-6 ? [v[0] / n, v[1] / n, v[2] / n] : null;
}

function angleDeg(a: Vec, b: Vec): number {
  const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  return (Math.acos(dot) * 180) / Math.PI;
}

/** Exponential smoothing that does not care how fast the phone samples. */
function follow(current: number, target: number, dtMs: number, tauMs: number): number {
  return current + (1 - Math.exp(-dtMs / tauMs)) * (target - current);
}

/**
 * Feed it samples in time order; read `steps` and `bends` whenever.
 *
 * Streaming, so the phone does not keep three hours of samples in memory, and
 * so a test can feed the same counter a synthetic walk.
 */
export class MotionCounter {
  steps = 0;
  bends = 0;
  samples = 0;

  private readonly rules: typeof MOTION_RULES;
  private lastT: number | null = null;
  private startT = 0;

  // Steps.
  private smooth = 0;
  private base = 0;
  private prev: { t: number; d: number } | null = null;
  private prev2: { t: number; d: number } | null = null;
  /** The lowest point since the last full swing. */
  private valley = Number.POSITIVE_INFINITY;
  private lastSwingT = Number.NEGATIVE_INFINITY;
  private run: number[] = [];

  // Bends.
  private gravity: Vec = [0, 0, 0];
  private upright: Vec | null = null;
  private bentSince: number | null = null;
  private bendCounted = false;

  constructor(rules: Partial<typeof MOTION_RULES> = {}) {
    this.rules = { ...MOTION_RULES, ...rules };
  }

  snapshot(): MotionCounts {
    return { steps: this.steps, bends: this.bends };
  }

  push(s: MotionSample): void {
    if (![s.t, s.x, s.y, s.z].every(Number.isFinite)) return;
    const r = this.rules;
    const v: Vec = [s.x, s.y, s.z];
    const magnitude = norm(v);

    if (this.lastT === null || s.t - this.lastT > r.resetGapMs || s.t < this.lastT) {
      // First sample, or the phone stopped sending (screen off, app left).
      // Start the filters from here; what was counted stays counted.
      this.lastT = s.t;
      if (this.samples === 0) this.startT = s.t;
      this.smooth = magnitude;
      this.base = magnitude;
      this.gravity = v;
      this.prev = this.prev2 = null;
      this.valley = Number.POSITIVE_INFINITY;
      this.run = [];
      this.bentSince = null;
      this.samples += 1;
      return;
    }

    const dt = s.t - this.lastT;
    this.lastT = s.t;
    this.samples += 1;

    // ── Steps: peaks of the size of the acceleration, in a regular run ────
    this.smooth = follow(this.smooth, magnitude, dt, r.smoothMs);
    this.base = follow(this.base, this.smooth, dt, r.baselineMs);
    const d = this.smooth - this.base;
    if (this.prev && this.prev2 && this.prev.d > this.prev2.d && this.prev.d >= d) {
      this.peak(this.prev.t, this.prev.d);
    }
    this.valley = Math.min(this.valley, d);
    this.prev2 = this.prev;
    this.prev = { t: s.t, d };

    // ── Bends: how far the phone's "down" has turned from upright ─────────
    this.gravity = [
      follow(this.gravity[0], v[0], dt, r.postureMs),
      follow(this.gravity[1], v[1], dt, r.postureMs),
      follow(this.gravity[2], v[2], dt, r.postureMs),
    ];
    const down = unit(this.gravity);
    if (!down) return;

    // Upright is learned, not assumed: the phone can sit in the mount any
    // way round. It starts as the posture of the first second, and follows
    // the posture while walking, because nobody walks bent double.
    if (!this.upright) {
      if (s.t - this.startT >= 1000) this.upright = down;
      return;
    }
    if (this.walking(s.t)) {
      const u = this.upright;
      this.upright =
        unit([
          follow(u[0], down[0], dt, r.uprightMs),
          follow(u[1], down[1], dt, r.uprightMs),
          follow(u[2], down[2], dt, r.uprightMs),
        ]) ?? u;
    }

    const tilt = angleDeg(down, this.upright);
    if (this.bentSince === null) {
      if (tilt >= r.bendDeg) {
        this.bentSince = s.t;
        this.bendCounted = false;
      }
    } else if (tilt <= r.releaseDeg) {
      this.bentSince = null;
    } else if (!this.bendCounted && s.t - this.bentSince >= r.minBendMs) {
      this.bends += 1;
      this.bendCounted = true;
    }
  }

  /** A local maximum of the smoothed signal: a footfall, a bump, or a shake. */
  private peak(t: number, height: number): void {
    const r = this.rules;
    if (height - this.valley < r.minSwing) return;
    const tooFast = t - this.lastSwingT < r.minStepGapMs;
    this.lastSwingT = t;
    this.valley = height;
    if (tooFast) {
      // Bouncing, not walking: whatever run this was is not a walk.
      this.run = [];
      return;
    }
    this.footfall(t);
  }

  private footfall(t: number): void {
    const r = this.rules;
    const last = this.run[this.run.length - 1];
    if (last !== undefined && t - last > r.maxStepGapMs) this.run = [];
    this.run.push(t);
    // The first footfalls of a run are held back until the run proves to be
    // walking; then they all count at once, and every one after that singly.
    if (this.run.length === r.minRun) this.steps += r.minRun;
    else if (this.run.length > r.minRun) this.steps += 1;
  }

  private walking(t: number): boolean {
    const last = this.run[this.run.length - 1];
    return this.run.length >= this.rules.minRun && last !== undefined && t - last <= this.rules.maxStepGapMs;
  }
}

/** The difference between two snapshots: what happened in between. */
export function motionBetween(from: MotionCounts, to: MotionCounts): MotionCounts {
  return { steps: Math.max(0, to.steps - from.steps), bends: Math.max(0, to.bends - from.bends) };
}

export interface MotionMeter {
  /** Counts since the meter started, or null while no sample has arrived. */
  snapshot(): MotionCounts | null;
  stop(): void;
}

/**
 * The counter wired to the phone. Null where there is no accelerometer. On
 * an iPhone the permission must already have been asked inside a tap —
 * hands-free asks in its consent screen (`unlockSensors`).
 *
 * `snapshot()` stays null until a sample arrives: "0 steps" from a phone that
 * never sent anything would be a measurement of nothing that looks like one.
 */
export function startMotionMeter(): MotionMeter | null {
  if (typeof window === 'undefined' || !('DeviceMotionEvent' in window)) return null;
  const counter = new MotionCounter();
  const onMotion = (e: DeviceMotionEvent) => {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x === null || a.y === null || a.z === null) return;
    counter.push({ t: e.timeStamp, x: a.x, y: a.y, z: a.z });
  };
  window.addEventListener('devicemotion', onMotion);
  return {
    snapshot: () => (counter.samples > 0 ? counter.snapshot() : null),
    stop: () => window.removeEventListener('devicemotion', onMotion),
  };
}
