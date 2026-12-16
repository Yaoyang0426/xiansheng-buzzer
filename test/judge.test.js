import test from 'node:test';
import assert from 'node:assert/strict';
import { rankBuzzes, roundMs, clamp } from '../src/judge.js';

const base = [
  { playerId: 'a', name: '阿梨', adjustedAt: 1003, receivedAt: 1020, rttMs: 34 },
  { playerId: 'b', name: '小盐', adjustedAt: 990, receivedAt: 1008, rttMs: 36 },
  { playerId: 'c', name: '糯米', adjustedAt: 1020, receivedAt: 1040, rttMs: 40 },
];

test('rankBuzzes sorts by latency-adjusted press time, not arrival order', () => {
  const { ranking, tiedTop, decidedBy } = rankBuzzes({ entries: base, tieWindowMs: 0 });
  assert.deepEqual(ranking.map((e) => e.playerId), ['b', 'a', 'c']);
  assert.deepEqual(ranking.map((e) => e.rank), [1, 2, 3]);
  assert.equal(tiedTop, false);
  assert.equal(decidedBy, 'time');
  // Input array is not mutated.
  assert.equal(base[0].playerId, 'a');
});

test('rankBuzzes treats the leading group inside the window as tied, but not the rest', () => {
  const entries = [
    { playerId: 'a', name: 'A', adjustedAt: 100, receivedAt: 120, rttMs: 30 },
    { playerId: 'b', name: 'B', adjustedAt: 115, receivedAt: 130, rttMs: 30 },
    { playerId: 'c', name: 'C', adjustedAt: 130, receivedAt: 140, rttMs: 20 },
    { playerId: 'd', name: 'D', adjustedAt: 140, receivedAt: 150, rttMs: 20 },
  ];
  const { ranking, tiedTop, decidedBy, tiedCount } = rankBuzzes({ entries, tieWindowMs: 30 });
  assert.equal(tiedTop, true);
  assert.equal(decidedBy, 'tie-random');
  assert.equal(tiedCount, 3);
  assert.deepEqual(ranking.slice(0, 3).map((e) => e.playerId).sort(), ['a', 'b', 'c']);
  assert.ok(ranking.slice(0, 3).every((e) => e.tiedTop));
  assert.equal(ranking[3].playerId, 'd');
  assert.equal(ranking[3].rank, 4);
  assert.equal(ranking[3].tiedTop, false);
});

test('rankBuzzes handles an all-tied field and uses the injected random source uniformly', () => {
  const entries = ['a', 'b', 'c'].map((id, i) => ({
    playerId: id, name: id, adjustedAt: 100 + i, receivedAt: 110, rttMs: 20,
  }));
  // First swap index chosen as 1, then 0: deterministic result.
  const picks = [1, 0];
  const { ranking, tiedCount } = rankBuzzes({ entries, tieWindowMs: 50, randomInt: () => picks.shift() });
  assert.equal(tiedCount, 3);
  assert.deepEqual(ranking.map((e) => e.playerId), ['c', 'a', 'b']);
});

test('rankBuzzes returns an empty, neutral result when nobody buzzed', () => {
  const r = rankBuzzes({ entries: [], tieWindowMs: 30 });
  assert.deepEqual(r.ranking, []);
  assert.equal(r.tiedTop, false);
  assert.equal(r.decidedBy, 'none');
});

test('convenience helpers', () => {
  assert.equal(roundMs(123.456, 1), 123.5);
  assert.equal(roundMs(Infinity), null);
  assert.equal(clamp(7, 0, 5), 5);
});
