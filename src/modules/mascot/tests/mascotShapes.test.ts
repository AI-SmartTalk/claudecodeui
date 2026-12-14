import assert from 'node:assert/strict';

import { test } from 'vitest';

import { MOOD_MOTION, MOOD_SHAPES, SHAPE_POINTS, buildBlobPath, easeInOut, mixShapes } from '@/modules/mascot/utils/mascotShapes';

test('every shape has the same number of finite points, so any two can morph', () => {
  const lengths = new Set(Object.values(SHAPE_POINTS).map((points) => points.length));
  assert.equal(lengths.size, 1);
  for (const points of Object.values(SHAPE_POINTS)) {
    assert.ok(points.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y)));
  }
});

test('every mood maps to a shape and a motion', () => {
  for (const mood of Object.keys(MOOD_MOTION) as Array<keyof typeof MOOD_SHAPES>) {
    assert.ok(SHAPE_POINTS[MOOD_SHAPES[mood]]);
  }
});

test('mixing returns the endpoints at 0 and 1', () => {
  const { drop, star } = SHAPE_POINTS;
  assert.deepEqual(mixShapes(drop, star, 0), drop);
  mixShapes(drop, star, 1).forEach((point, index) => {
    assert.ok(Math.abs(point.x - star[index].x) < 1e-9 && Math.abs(point.y - star[index].y) < 1e-9);
  });
  assert.equal(easeInOut(-1), 0);
  assert.equal(easeInOut(2), 1);
});

test('the blob path is a closed curve of finite numbers', () => {
  const path = buildBlobPath(SHAPE_POINTS.heart, 50, 50, 36, 1.5, MOOD_MOTION.talking);
  assert.ok(path.startsWith('M') && path.endsWith('Z'));
  assert.ok(!path.includes('NaN'));
  assert.equal(path.split('C').length - 1, SHAPE_POINTS.heart.length);
});
