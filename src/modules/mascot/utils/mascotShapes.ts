import type { MascotMood } from '@/shared/types';

/**
 * The mascot's geometry. Every shape is the same number of points around the
 * centre, so morphing from one to another is a per-point interpolation and the
 * path can be rebuilt every animation frame.
 */

export type MascotShape = 'drop' | 'star' | 'heart' | 'cloud' | 'puddle' | 'gear';

export type MascotPoint = { x: number; y: number };

/** How many points describe a shape; enough for the gear's teeth and the star's tips to stay crisp. */
const POINT_COUNT = 48;

/** The shape each mood settles into. */
export const MOOD_SHAPES: Record<MascotMood, MascotShape> = {
  idle: 'drop',
  talking: 'heart',
  working: 'gear',
  worried: 'puddle',
  success: 'star',
  sleepy: 'cloud',
};

/** How each mood moves: wobble amplitude (fraction of the radius), wobble speed (rad/s) and bounce height (fraction of the size). */
export const MOOD_MOTION: Record<MascotMood, { wobble: number; speed: number; bounce: number }> = {
  idle: { wobble: 0.03, speed: 1.6, bounce: 0.02 },
  talking: { wobble: 0.06, speed: 5, bounce: 0.04 },
  working: { wobble: 0.025, speed: 3, bounce: 0.01 },
  worried: { wobble: 0.045, speed: 7, bounce: 0 },
  success: { wobble: 0.05, speed: 4, bounce: 0.08 },
  sleepy: { wobble: 0.02, speed: 0.8, bounce: 0.012 },
};

/** Builds a closed outline from a radius function of the angle, with a squash/offset to give each shape its proportions. */
function fromRadius(
  radiusAt: (angle: number) => number,
  scaleX = 1,
  scaleY = 1,
  offsetY = 0,
): MascotPoint[] {
  return Array.from({ length: POINT_COUNT }, (_, index) => {
    const angle = (index / POINT_COUNT) * Math.PI * 2;
    const radius = radiusAt(angle);
    return { x: Math.cos(angle) * radius * scaleX, y: Math.sin(angle) * radius * scaleY + offsetY };
  });
}

/** The heart has no tidy polar formula, so it is read off the classic parametric curve: the farthest point in each angular slice. */
function heartPoints(): MascotPoint[] {
  const samples: MascotPoint[] = [];
  for (let step = 0; step < 720; step += 1) {
    const t = (step / 720) * Math.PI * 2;
    samples.push({
      x: (16 * Math.sin(t) ** 3) / 17,
      // Screen y grows downward, so the curve is flipped and recentred on its middle.
      y: -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)) / 17 + 0.1,
    });
  }
  const radii = new Array<number>(POINT_COUNT).fill(0.6);
  for (const sample of samples) {
    const angle = (Math.atan2(sample.y, sample.x) + Math.PI * 2) % (Math.PI * 2);
    const slice = Math.round((angle / (Math.PI * 2)) * POINT_COUNT) % POINT_COUNT;
    radii[slice] = Math.max(radii[slice], Math.hypot(sample.x, sample.y));
  }
  return fromRadius((angle) => radii[Math.round((angle / (Math.PI * 2)) * POINT_COUNT) % POINT_COUNT], 1, 1, 0.02);
}

// The angle that points straight up on screen, where the drop's tip and the star's first tip sit.
const UP = -Math.PI / 2;

/** The outline of each shape, unit-sized (roughly within -1..1 on both axes). Built once. */
export const SHAPE_POINTS: Record<MascotShape, MascotPoint[]> = {
  drop: fromRadius((angle) => 0.8 + 0.3 * Math.max(0, Math.cos(angle - UP)) ** 6, 0.95, 1, 0.1),
  star: fromRadius((angle) => 0.72 + 0.28 * Math.cos(5 * (angle - UP))),
  heart: heartPoints(),
  cloud: fromRadius((angle) => 0.74 + 0.14 * Math.cos(3 * angle + 0.6) + 0.07 * Math.cos(5 * angle), 1.12, 0.82),
  puddle: fromRadius((angle) => 0.8 + 0.07 * Math.cos(3 * angle), 1.2, 0.55, 0.3),
  gear: fromRadius((angle) => 0.76 + 0.15 * Math.tanh(4 * Math.sin(8 * angle))),
};

/** Linear blend of two outlines; `amount` 0 gives `from`, 1 gives `to`. */
export function mixShapes(from: MascotPoint[], to: MascotPoint[], amount: number): MascotPoint[] {
  return from.map((point, index) => ({
    x: point.x + (to[index].x - point.x) * amount,
    y: point.y + (to[index].y - point.y) * amount,
  }));
}

/** Eases a 0..1 progress so a morph starts and ends gently. */
export function easeInOut(progress: number): number {
  const clamped = Math.min(1, Math.max(0, progress));
  return clamped * clamped * (3 - 2 * clamped);
}

/**
 * Turns an outline into a smooth closed SVG path (Catmull-Rom converted to cubic
 * Béziers). `radius` is the pixel size of a unit, `time` drives the wobble that
 * makes the blob breathe, and `bounce` lifts it.
 */
export function buildBlobPath(
  points: MascotPoint[],
  centerX: number,
  centerY: number,
  radius: number,
  time: number,
  motion: { wobble: number; speed: number; bounce: number },
): string {
  const lift = -Math.abs(Math.sin(time * motion.speed * 0.5)) * motion.bounce * radius;
  const placed = points.map((point, index) => {
    // A travelling wave over the outline: neighbouring points move together, so it reads as jelly rather than noise.
    const wave = 1 + motion.wobble * Math.sin(index * 0.4 + time * motion.speed);
    return { x: centerX + point.x * radius * wave, y: centerY + point.y * radius * wave + lift };
  });
  const count = placed.length;
  const format = (value: number) => value.toFixed(2);
  let path = `M${format(placed[0].x)},${format(placed[0].y)}`;
  for (let index = 0; index < count; index += 1) {
    const previous = placed[(index - 1 + count) % count];
    const current = placed[index];
    const next = placed[(index + 1) % count];
    const afterNext = placed[(index + 2) % count];
    const controlOne = { x: current.x + (next.x - previous.x) / 6, y: current.y + (next.y - previous.y) / 6 };
    const controlTwo = { x: next.x - (afterNext.x - current.x) / 6, y: next.y - (afterNext.y - current.y) / 6 };
    path += `C${format(controlOne.x)},${format(controlOne.y)} ${format(controlTwo.x)},${format(controlTwo.y)} ${format(next.x)},${format(next.y)}`;
  }
  return `${path}Z`;
}
