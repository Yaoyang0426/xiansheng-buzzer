// Pure ranking helpers. Keeping this separate makes the fairness rule easy to
// inspect and unit-test without a network.

import crypto from 'node:crypto';

/**
 * @typedef {Object} BuzzEntry
 * @property {string} playerId
 * @property {string} name
 * @property {number} receivedAt   Server time (ms) at which the buzz arrived.
 * @property {number} adjustedAt   Estimated real press time after latency compensation.
 * @property {number} rttMs        Baseline RTT used for compensation.
 */

/**
 * Rank valid buzzes by latency-adjusted press time.
 *
 * If several buzzes land within `tieWindowMs` of the best adjusted time, the
 * order inside that leading group is chosen uniformly at random. This avoids
 * pretending that millisecond-level timestamps are more precise than the
 * network can support.
 *
 * @param {Object} input
 * @param {BuzzEntry[]} input.entries
 * @param {number} [input.tieWindowMs]
 * @param {(maxExclusive: number) => number} [input.randomInt]
 */
export function rankBuzzes({ entries, tieWindowMs = 0, randomInt = defaultRandomInt }) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ranking: [], tiedTop: false, decidedBy: 'none', tiedCount: 0 };
  }

  const sorted = entries
    .map((entry) => ({ ...entry }))
    .sort((a, b) => {
      if (a.adjustedAt !== b.adjustedAt) return a.adjustedAt - b.adjustedAt;
      if (a.receivedAt !== b.receivedAt) return a.receivedAt - b.receivedAt;
      return String(a.playerId).localeCompare(String(b.playerId));
    });

  let tiedCount = 1;
  if (Number.isFinite(tieWindowMs) && tieWindowMs > 0) {
    const best = sorted[0].adjustedAt;
    while (tiedCount < sorted.length && sorted[tiedCount].adjustedAt - best <= tieWindowMs) {
      tiedCount += 1;
    }
  }

  const ordered = sorted.slice();
  if (tiedCount > 1) {
    // Fisher-Yates shuffle only the leading uncertainty group.
    for (let i = tiedCount - 1; i > 0; i -= 1) {
      const j = randomInt(i + 1);
      if (!Number.isInteger(j) || j < 0 || j > i) {
        throw new RangeError('randomInt must return an integer in [0, maxExclusive)');
      }
      [ordered[i], ordered[j]] = [ordered[j], ordered[i]];
    }
  }

  const ranking = ordered.map((entry, index) => ({
    ...entry,
    rank: index + 1,
    tiedTop: index < tiedCount && tiedCount > 1,
  }));

  return {
    ranking,
    tiedTop: tiedCount > 1,
    decidedBy: tiedCount > 1 ? 'tie-random' : 'time',
    tiedCount,
  };
}

function defaultRandomInt(maxExclusive) {
  // crypto.randomInt is uniform and rejection-sampled.
  return crypto.randomInt(maxExclusive);
}

export function roundMs(value, digits = 1) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
