/*
 * Long Odds - seeded random numbers.
 *
 * LO.createRng(seed)  seed: number or string. Returns an rng object:
 *   rng.next()          float in [0, 1)
 *   rng.int(n)          integer in [0, n)
 *   rng.range(a, b)     float in [a, b)
 *   rng.chance(p)       true with probability p
 *   rng.pick(arr)       uniform element of arr (undefined for empty)
 *   rng.shuffle(arr)    in-place Fisher-Yates, returns arr
 *   rng.state           get/set the 32-bit internal state (for hashing / snapshots)
 * LO.weightedPick(rng, list)  list: [[key, weight], ...] -> key. Weights need not sum to 1.
 * LO.hashSeed(seed)           number|string -> uint32 used as initial state.
 *
 * Generator: mulberry32. Never use Math.random anywhere in the sim.
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};

  function hashSeed(seed) {
    if (typeof seed === 'number' && isFinite(seed)) {
      // Mix the number so seeds 1, 2, 3 start far apart.
      let h = (Math.floor(seed) ^ 0x9e3779b9) >>> 0;
      h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
      h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
      return (h ^ (h >>> 16)) >>> 0;
    }
    const str = String(seed);
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function createRng(seed) {
    let a = hashSeed(seed === undefined ? 1 : seed);
    const rng = {
      get state() { return a >>> 0; },
      set state(v) { a = v >>> 0; },
      next() {
        a = (a + 0x6D2B79F5) | 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      },
      int(n) { return Math.floor(rng.next() * n); },
      range(lo, hi) { return lo + rng.next() * (hi - lo); },
      chance(p) { return rng.next() < p; },
      pick(arr) { return arr.length ? arr[Math.floor(rng.next() * arr.length)] : undefined; },
      shuffle(arr) {
        for (let i = arr.length - 1; i > 0; i--) {
          const j = Math.floor(rng.next() * (i + 1));
          const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
        }
        return arr;
      },
    };
    return rng;
  }

  function weightedPick(rng, list) {
    let total = 0;
    for (let i = 0; i < list.length; i++) total += list[i][1];
    if (total <= 0) return undefined;
    let r = rng.next() * total;
    for (let i = 0; i < list.length; i++) {
      r -= list[i][1];
      if (r < 0) return list[i][0];
    }
    return list[list.length - 1][0];
  }

  LO.hashSeed = hashSeed;
  LO.createRng = createRng;
  LO.weightedPick = weightedPick;
})();


