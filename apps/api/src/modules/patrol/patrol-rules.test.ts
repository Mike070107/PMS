import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { evaluatePatrol, PatrolRule, Sample } from './patrol-rules';
const route = [
  { lat: 30, lng: 120 },
  { lat: 30.001, lng: 120 },
];
const rule: PatrolRule = {
  route,
  tolerance: 20,
  coverage: 90,
  points: [
    { name: '门岗', vertex: 0, seconds: 10, photo: true, confirm: false },
  ],
};
const sample = (delta: number, time: number): Sample => ({
  lat: 30 + delta,
  lng: 120,
  time,
  accuracy: 4,
});
const track = [
  sample(0, 1000),
  sample(0, 6000),
  sample(0, 11000),
  ...Array.from({ length: 10 }, (_, i) =>
    sample(0.0001 * (i + 1), 16000 + i * 5000),
  ),
];
test('一次执行须同时满足线路、连续停留和现场照片', () => {
  assert.equal(evaluatePatrol(rule, track, []).passed, false);
  const report = evaluatePatrol(rule, track, [
    { point: 0, time: 6000, kind: 'photo', image: 'photo' },
  ]);
  assert.equal(report.passed, true);
  assert.equal(report.coverage, 100);
});
test('断档、远处照片和重复走半程不构成完成', () => {
  assert.equal(
    evaluatePatrol(rule, [track[0], sample(0.001, 121000)], []).coverage,
    0,
  );
  assert.equal(
    evaluatePatrol(rule, track, [
      { point: 0, time: 61000, kind: 'photo', image: 'photo' },
    ]).passed,
    false,
  );
  assert.ok(
    evaluatePatrol(rule, [...track.slice(0, 7), ...track.slice(0, 7)], [])
      .coverage < 60,
  );
});
