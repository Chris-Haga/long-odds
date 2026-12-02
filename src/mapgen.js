/*
 * Long Odds - map generator. Pure and seeded: no DOM, no Math.random, no Date.
 * Load order: rng.js, data.js, mapgen.js, sim.js.
 *
 * LO.createMap(mapSeed) -> map          always succeeds: tries mapSeed, rerolls up to
 *                                        data.mapgen.tries times, then falls back to a known-good seed
 * LO.generateMap(mapSeed, attempt) -> { map } | { fail: reason }   one attempt, no reroll
 * LO.legacyMap() -> map                  the v1 12 x 7 rectangle board (tests, baselines)
 * LO.CELL                                cell kinds (below)
 * LO.shapeOffsets(shapeId, rot) -> [[dc, dr], ...]  footprint cells after rot quarter turns,
 *                                        normalised so the first cell (smallest row, then column) is [0, 0]
 * LO.shapeRotations(shapeId) -> [rot]    rotations that give distinct cell sets
 *
 * map = {
 *   seed, attempt, legacy, cols, rows, gridMinX, gridMinZ,
 *   kind: Uint8Array(cols * rows)    LO.CELL value per cell
 *   level: Uint8Array(cols * rows)   terrace level: 0 road / verge / water, 1..3 land
 *   road: Float64Array               closed polyline [x0, z0, x1, z1, ...], dense, starting at the gate
 *                                    (s = 0) and running in the direction of travel
 *   roadWidth, beaconCells: [a, b], stats: { buildable, coverage, coverageMax, pathLength }
 * }
 * Cell index = row * cols + col; cell (col, row) centre = (gridMinX + col + 0.5, gridMinZ + row + 0.5).
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};
  const CELL = Object.freeze({ WATER: 0, GROUND: 1, ROAD: 2, BUILD: 3, BEACON: 4, ROCK: 5, POND: 6, GROVE: 7 });
  const TAU = Math.PI * 2;

  // ---------------------------------------------------------------- footprints
  const shapeCache = new Map();
  function shapeOffsets(id, rot) {
    rot = ((rot | 0) % 4 + 4) % 4;
    const key = id + '/' + rot;
    let r = shapeCache.get(key);
    if (r) return r;
    const base = LO.data.footprints[id];
    if (!base) return null;
    let pts = base.map((p) => [p[0], p[1]]);
    for (let k = 0; k < rot; k++) pts = pts.map(([c, rr]) => [-rr, c]);   // quarter turn
    pts.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    const c0 = pts[0][0], r0 = pts[0][1];
    r = Object.freeze(pts.map(([c, rr]) => Object.freeze([c - c0, rr - r0])));
    shapeCache.set(key, r);
    return r;
  }
  function shapeRotations(id) {
    const key = id + '/rots';
    let r = shapeCache.get(key);
    if (r) return r;
    const seen = new Set(); r = [];
    for (let k = 0; k < 4; k++) {
      const s = shapeOffsets(id, k);
      if (!s) return [];
      const sig = s.map((p) => p.join(',')).join(';');
      if (!seen.has(sig)) { seen.add(sig); r.push(k); }
    }
    shapeCache.set(key, r);
    return r;
  }

  // ---------------------------------------------------------------- helpers
  function makeNoise(rng, w, h, wl) {
    const gw = Math.ceil(w / wl) + 3, gh = Math.ceil(h / wl) + 3;
    const g = new Float64Array(gw * gh);
    for (let i = 0; i < g.length; i++) g[i] = rng.next() * 2 - 1;
    const sm = (t) => t * t * (3 - 2 * t);
    return function (x, z) {
      const fx = x / wl + 1, fz = z / wl + 1;
      let ix = Math.floor(fx), iz = Math.floor(fz);
      const tx = sm(fx - ix), tz = sm(fz - iz);
      ix = Math.max(0, Math.min(gw - 2, ix)); iz = Math.max(0, Math.min(gh - 2, iz));
      const a = g[iz * gw + ix], b = g[iz * gw + ix + 1], c = g[(iz + 1) * gw + ix], d = g[(iz + 1) * gw + ix + 1];
      return (a + (b - a) * tx) + ((c + (d - c) * tx) - (a + (b - a) * tx)) * tz;
    };
  }
  function polyLength(p) {
    let L = 0;
    const n = p.length / 2;
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; L += Math.hypot(p[j * 2] - p[i * 2], p[j * 2 + 1] - p[i * 2 + 1]); }
    return L;
  }
  // Uniform arc-length resample of a closed polyline into n points.
  function resample(p, n) {
    const m = p.length / 2;
    const cum = new Float64Array(m + 1);
    for (let i = 0; i < m; i++) { const j = (i + 1) % m; cum[i + 1] = cum[i] + Math.hypot(p[j * 2] - p[i * 2], p[j * 2 + 1] - p[i * 2 + 1]); }
    const L = cum[m], out = new Float64Array(n * 2);
    let k = 0;
    for (let i = 0; i < n; i++) {
      const s = i * L / n;
      while (k < m - 1 && cum[k + 1] < s) k++;
      const j = (k + 1) % m, seg = cum[k + 1] - cum[k] || 1, t = (s - cum[k]) / seg;
      out[i * 2] = p[k * 2] + (p[j * 2] - p[k * 2]) * t;
      out[i * 2 + 1] = p[k * 2 + 1] + (p[j * 2 + 1] - p[k * 2 + 1]) * t;
    }
    return out;
  }
  function segDist2(px, pz, ax, az, bx, bz) {
    const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
    let t = l2 > 0 ? ((px - ax) * dx + (pz - az) * dz) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = ax + dx * t - px, qz = az + dz * t - pz;
    return qx * qx + qz * qz;
  }
  function polyDist(p, x, z) {
    const n = p.length / 2;
    let best = Infinity;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const d = segDist2(x, z, p[i * 2], p[i * 2 + 1], p[j * 2], p[j * 2 + 1]);
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  }
  function inside(p, x, z) {
    const n = p.length / 2;
    let c = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = p[i * 2], zi = p[i * 2 + 1], xj = p[j * 2], zj = p[j * 2 + 1];
      if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) c = !c;
    }
    return c;
  }

  // Coverage and placement metrics, shared by the generator and the tests.
  function coverageOf(map, range) {
    const P = map.road, n = P.length / 2, r2 = range * range;
    const step = Math.max(1, Math.floor(n / 360));
    let sum = 0, max = 0, cnt = 0;
    for (let c = 0; c < map.kind.length; c++) {
      if (map.kind[c] !== CELL.BUILD) continue;
      const x = map.gridMinX + (c % map.cols) + 0.5, z = map.gridMinZ + ((c / map.cols) | 0) + 0.5;
      let hit = 0, tot = 0;
      for (let i = 0; i < n; i += step) { tot++; const dx = P[i * 2] - x, dz = P[i * 2 + 1] - z; if (dx * dx + dz * dz <= r2) hit++; }
      const f = hit / tot;
      sum += f; cnt++; if (f > max) max = f;
    }
    return { mean: cnt ? sum / cnt : 0, max, cells: cnt };
  }
  // Mean road fraction within `range` of the `count` best buildable cells.
  function premiumOf(map, range, count) {
    const P = map.road, n = P.length / 2, r2 = range * range, step = Math.max(1, Math.floor(n / 360)), v = [];
    for (let c = 0; c < map.kind.length; c++) {
      if (map.kind[c] !== CELL.BUILD) continue;
      const x = map.gridMinX + (c % map.cols) + 0.5, z = map.gridMinZ + ((c / map.cols) | 0) + 0.5;
      let hit = 0, tot = 0;
      for (let i = 0; i < n; i += step) { tot++; const dx = P[i * 2] - x, dz = P[i * 2 + 1] - z; if (dx * dx + dz * dz <= r2) hit++; }
      v.push(hit / tot);
    }
    v.sort((a, b) => b - a);
    const k = Math.min(count, v.length);
    let sum = 0; for (let i = 0; i < k; i++) sum += v[i];
    return k ? sum / k : 0;
  }
  function placementCount(map, shape) {
    const { cols, rows, kind, level } = map;
    let n = 0;
    for (const rot of shapeRotations(shape)) {
      const off = shapeOffsets(shape, rot);
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        let ok = true, lv = -1;
        for (const [dc, dr] of off) {
          const cc = c + dc, rr = r + dr;
          if (cc < 0 || rr < 0 || cc >= cols || rr >= rows) { ok = false; break; }
          const i = rr * cols + cc;
          if (kind[i] !== CELL.BUILD) { ok = false; break; }
          if (lv < 0) lv = level[i]; else if (level[i] !== lv) { ok = false; break; }
        }
        if (ok) n++;
      }
    }
    return n;
  }

  // ---------------------------------------------------------------- legacy board
  function legacyMap() {
    const b = LO.data.board;
    const cols = b.cols, rows = b.rows;
    const hx = cols / 2 + b.ringMargin, hz = rows / 2 + b.ringMargin, r = b.cornerRadius;
    const pts = [];
    const line = (x0, z0, x1, z1) => { const l = Math.hypot(x1 - x0, z1 - z0), n = Math.max(1, Math.ceil(l / 0.05)); for (let i = 0; i < n; i++) pts.push(x0 + (x1 - x0) * i / n, z0 + (z1 - z0) * i / n); };
    const arc = (cx, cz, a0) => { const n = Math.ceil(Math.PI / 2 * r / 0.05); for (let i = 0; i < n; i++) { const a = a0 + Math.PI / 2 * i / n; pts.push(cx + r * Math.cos(a), cz + r * Math.sin(a)); } };
    line(0, -hz, hx - r, -hz); arc(hx - r, -hz + r, -Math.PI / 2);
    line(hx, -hz + r, hx, hz - r); arc(hx - r, hz - r, 0);
    line(hx - r, hz, -(hx - r), hz); arc(-(hx - r), hz - r, Math.PI / 2);
    line(-hx, hz - r, -hx, -(hz - r)); arc(-(hx - r), -(hz - r), Math.PI);
    line(-(hx - r), -hz, 0, -hz);
    const kind = new Uint8Array(cols * rows).fill(CELL.BUILD), level = new Uint8Array(cols * rows).fill(1);
    const bc = [];
    for (let rr = b.beacon.row; rr < b.beacon.row + b.beacon.h; rr++) for (let cc = b.beacon.col; cc < b.beacon.col + b.beacon.w; cc++) { kind[rr * cols + cc] = CELL.BEACON; bc.push(rr * cols + cc); }
    const map = { seed: 'legacy', attempt: 0, legacy: true, cols, rows, gridMinX: -cols / 2, gridMinZ: -rows / 2, kind, level, road: Float64Array.from(pts), roadWidth: b.trackWidth, beaconCells: bc };
    const cov = coverageOf(map, LO.data.mapgen.coverageRange);
    map.stats = { buildable: cols * rows - bc.length, coverage: cov.mean, coverageMax: cov.max, pathLength: polyLength(map.road) };
    return map;
  }

  // ---------------------------------------------------------------- generator
  function generateMap(seed, attempt) {
    const P = LO.data.mapgen;
    const rng = LO.createRng(String(seed) + ':map:' + (attempt | 0));

    // 1. Road loop: closed polar curve, stretched, scaled to the target length.
    const N = 900;
    const amps = P.amps.map((a) => rng.range(a * 0.25, a));
    const phs = P.amps.map(() => rng.range(0, TAU));
    const spin = rng.range(0, TAU);
    const sx = Math.sqrt(P.aspect), sz = 1 / sx;
    let raw = new Float64Array(N * 2);
    for (let i = 0; i < N; i++) {
      const t = i / N * TAU;
      let rr = 1;
      for (let k = 0; k < amps.length; k++) rr += amps[k] * Math.cos((k + 2) * (t + spin) + phs[k]);
      raw[i * 2] = rr * Math.cos(t) * sx; raw[i * 2 + 1] = rr * Math.sin(t) * sz;
    }
    const targetL = rng.range(P.pathLength[0] + 0.5, P.pathLength[1] - 0.5);
    const scale = targetL / polyLength(raw);
    for (let i = 0; i < raw.length; i++) raw[i] *= scale;
    const nRoad = Math.round(targetL / 0.1);
    let road = resample(raw, nRoad);
    const ds = targetL / nRoad;

    // 2. Road checks: turn radius and non-adjacent gap.
    const k = Math.max(2, Math.round(0.4 / ds));
    let minR = Infinity;
    for (let i = 0; i < nRoad; i++) {
      const a = ((i - k) % nRoad + nRoad) % nRoad, c = (i + k) % nRoad;
      const ax = road[a * 2], az = road[a * 2 + 1], bx = road[i * 2], bz = road[i * 2 + 1], cx = road[c * 2], cz = road[c * 2 + 1];
      const area2 = Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax));
      if (area2 < 1e-9) continue;
      const R = Math.hypot(bx - ax, bz - az) * Math.hypot(cx - bx, cz - bz) * Math.hypot(cx - ax, cz - az) / (2 * area2);
      if (R < minR) minR = R;
    }
    if (minR < P.minTurnRadius) return { fail: 'turn_radius' };
    const sep = Math.round(P.gapArc / ds), stp = 3;
    for (let i = 0; i < nRoad; i += stp) {
      for (let j = i + sep; j < nRoad; j += stp) {
        if (nRoad - (j - i) < sep) break;
        const dx = road[i * 2] - road[j * 2], dz = road[i * 2 + 1] - road[j * 2 + 1];
        if (dx * dx + dz * dz < P.minGap * P.minGap) return { fail: 'gap' };
      }
    }

    // 3. Lattice around the road, centred on the origin.
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < nRoad; i++) { const x = road[i * 2], z = road[i * 2 + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z; }
    const cols = Math.ceil(x1 - x0 + 2 * P.margin), rows = Math.ceil(z1 - z0 + 2 * P.margin);
    const gx0 = -cols / 2, gz0 = -rows / 2;
    const offX = gx0 + P.margin - x0 + ((cols - (x1 - x0 + 2 * P.margin)) / 2);
    const offZ = gz0 + P.margin - z0 + ((rows - (z1 - z0 + 2 * P.margin)) / 2);
    for (let i = 0; i < nRoad; i++) { road[i * 2] += offX; road[i * 2 + 1] += offZ; }
    const nC = cols * rows;
    const cx = (c) => gx0 + (c % cols) + 0.5, cz = (c) => gz0 + ((c / cols) | 0) + 0.5;
    const noiseCoast = makeNoise(rng, cols, rows, 3.2);
    const noiseLvl = makeNoise(rng, cols, rows, P.terraceWavelength);
    const noiseLvl2 = makeNoise(rng, cols, rows, P.terraceWavelength * 0.5);
    const noiseTrim = makeNoise(rng, cols, rows, 2.5);

    const dist = new Float64Array(nC), inn = new Uint8Array(nC);
    for (let c = 0; c < nC; c++) { dist[c] = polyDist(road, cx(c), cz(c)); inn[c] = inside(road, cx(c), cz(c)) ? 1 : 0; }

    // 4. Island mask, road, verge.
    const kind = new Uint8Array(nC).fill(CELL.WATER), level = new Uint8Array(nC);
    for (let c = 0; c < nC; c++) {
      const lx = (c % cols), lz = (c / cols) | 0;
      const land = inn[c] || dist[c] <= P.coast + noiseCoast(lx, lz) * P.coastNoise;
      if (!land) continue;
      if (dist[c] < P.roadCell) { kind[c] = CELL.ROAD; continue; }
      kind[c] = CELL.GROUND;
      if (dist[c] < P.buildMin) continue;                       // verge, level 0
      const v = P.levelBase + P.levelPerDist * dist[c] + P.levelNoise * (noiseLvl(lx, lz) + 0.45 * noiseLvl2(lx, lz));
      level[c] = Math.max(1, Math.min(3, 1 + Math.floor(v)));
      const max = inn[c] ? P.buildMaxIn : P.buildMaxOut;
      if (dist[c] <= max) kind[c] = CELL.BUILD;
    }
    // coast cells stay unbuildable beach so the shore reads cleanly
    const nb4 = (c) => { const col = c % cols, row = (c / cols) | 0, o = []; if (col > 0) o.push(c - 1); if (col < cols - 1) o.push(c + 1); if (row > 0) o.push(c - cols); if (row < rows - 1) o.push(c + cols); return o; };
    const nb8 = (c) => { const col = c % cols, row = (c / cols) | 0, o = []; for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { if (!dc && !dr) continue; const cc = col + dc, rr = row + dr; if (cc >= 0 && rr >= 0 && cc < cols && rr < rows) o.push(rr * cols + cc); } return o; };
    for (let c = 0; c < nC; c++) {
      if (kind[c] !== CELL.BUILD) continue;
      const col = c % cols, row = (c / cols) | 0;
      if (col === 0 || row === 0 || col === cols - 1 || row === rows - 1 || nb4(c).some((o) => kind[o] === CELL.WATER)) kind[c] = CELL.GROUND;
    }

    // 5. Beacon: 2 x 1 site on the interior pair farthest from the road.
    let bestB = -1, bestD = -1;
    for (let c = 0; c < nC - 1; c++) {
      if (!inn[c] || !inn[c + 1] || (c % cols) === cols - 1) continue;
      if (kind[c] === CELL.WATER || kind[c] === CELL.ROAD || kind[c + 1] === CELL.WATER || kind[c + 1] === CELL.ROAD) continue;
      const d = Math.min(dist[c], dist[c + 1]);
      if (d > bestD + 1e-9) { bestD = d; bestB = c; }
    }
    if (bestB < 0 || bestD < P.beaconMinDist) return { fail: 'beacon' };
    const beaconCells = [bestB, bestB + 1];
    const bl = Math.max(1, level[bestB]);
    for (const b of beaconCells) { kind[b] = CELL.BEACON; level[b] = bl; }
    const bc0 = bestB % cols, br0 = (bestB / cols) | 0, fr = P.beaconFlat;
    for (let rr = br0 - fr; rr <= br0 + fr; rr++) for (let cc = bc0 - fr; cc <= bc0 + 1 + fr; cc++) {
      if (cc < 0 || rr < 0 || cc >= cols || rr >= rows) continue;
      const o = rr * cols + cc;
      if ((kind[o] === CELL.BUILD || kind[o] === CELL.GROUND) && dist[o] >= P.buildMin) level[o] = bl;
    }

    // 6. Smooth terraces: a cell with at most one same-level neighbour joins the majority.
    for (let pass = 0; pass < 3; pass++) {
      for (let c = 0; c < nC; c++) {
        if (kind[c] !== CELL.BUILD && kind[c] !== CELL.GROUND) continue;
        if (level[c] === 0) continue;
        const ns = nb4(c).filter((o) => level[o] > 0 && kind[o] !== CELL.WATER && kind[o] !== CELL.ROAD);
        const same = ns.filter((o) => level[o] === level[c]).length;
        if (same <= 1 && ns.length >= 2) {
          const cnt = [0, 0, 0, 0];
          for (const o of ns) cnt[level[o]]++;
          let bestL = level[c];
          for (let l = 1; l <= 3; l++) if (cnt[l] > cnt[bestL]) bestL = l;
          level[c] = bestL;
        }
      }
    }

    // 7. Scenery clusters: rock peaks, ponds, groves on build candidates away from the road.
    const cand = [];
    for (let c = 0; c < nC; c++) if (kind[c] === CELL.BUILD && dist[c] >= P.sceneryMinDist) cand.push(c);
    const nClusters = P.scenery[0] + rng.int(P.scenery[1] - P.scenery[0] + 1);
    for (let i = 0; i < nClusters && cand.length; i++) {
      const seedC = cand[rng.int(cand.length)];
      if (kind[seedC] !== CELL.BUILD) continue;
      const roll = rng.next();
      const sk = roll < 0.4 ? CELL.GROVE : roll < 0.75 ? CELL.ROCK : CELL.POND;
      const size = 1 + rng.int(3);
      const q = [seedC];
      let n = 0;
      while (q.length && n < size) {
        const c = q.shift();
        if (kind[c] !== CELL.BUILD) continue;
        kind[c] = sk; n++;
        if (sk === CELL.ROCK) level[c] = Math.min(3, level[c] + 1);
        for (const o of nb4(c)) if (kind[o] === CELL.BUILD && level[o] === level[seedC]) q.push(o);
      }
    }

    // 8. Hot spots: cells on the inside of tight bends see far more road than the rest; they
    //    become scenery so no single cell is a must-have.
    {
      const tmp = { road, cols, rows, gridMinX: gx0, gridMinZ: gz0, kind, level };
      const r2 = P.coverageRange * P.coverageRange, nr = nRoad, step = 2;
      const covC = new Float64Array(nC);
      let sum = 0, cnt = 0;
      for (let c = 0; c < nC; c++) {
        if (kind[c] !== CELL.BUILD) continue;
        let hit = 0, tot = 0;
        for (let i = 0; i < nr; i += step) { tot++; const dx = road[i * 2] - cx(c), dz = road[i * 2 + 1] - cz(c); if (dx * dx + dz * dz <= r2) hit++; }
        covC[c] = hit / tot; sum += covC[c]; cnt++;
      }
      const lim = P.hotSpot * (sum / Math.max(1, cnt));
      for (let c = 0; c < nC; c++) if (kind[c] === CELL.BUILD && covC[c] > lim) { kind[c] = CELL.ROCK; level[c] = Math.min(3, level[c] + 1); }
      void tmp;
    }

    // 9. Trim to the target buildable count: drop the outer, noisiest candidates first, remove
    //    pockets of fewer than 3 cells, then refill next to the remaining areas.
    const hi = P.buildTarget + P.buildTolerance, lo = P.buildTarget - P.buildTolerance;
    const score = (c) => (inn[c] ? 0 : P.trimOutside) + dist[c] * 0.45 + noiseTrim(c % cols, (c / cols) | 0) * 0.8 + (dist[c] < 1.6 ? -1 : 0);
    const trimmed = [];
    const countBuild = () => { let n = 0; for (let c = 0; c < nC; c++) if (kind[c] === CELL.BUILD) n++; return n; };
    const removePockets = () => {
      const seen = new Uint8Array(nC);
      for (let c = 0; c < nC; c++) {
        if (kind[c] !== CELL.BUILD || seen[c]) continue;
        const comp = [c]; seen[c] = 1;
        for (let i = 0; i < comp.length; i++) for (const o of nb4(comp[i])) if (kind[o] === CELL.BUILD && !seen[o]) { seen[o] = 1; comp.push(o); }
        if (comp.length < 3) for (const o of comp) { kind[o] = CELL.GROUND; trimmed.push(o); }
      }
    };
    {
      const builds = [];
      for (let c = 0; c < nC; c++) if (kind[c] === CELL.BUILD) builds.push(c);
      if (builds.length > P.buildTarget) {
        builds.sort((a, b) => score(b) - score(a) || a - b);
        const drop = builds.length - P.buildTarget;
        for (let i = 0; i < drop; i++) { kind[builds[i]] = CELL.GROUND; trimmed.push(builds[i]); }
      }
      removePockets();
      for (let round = 0; round < 6 && countBuild() < P.buildTarget; round++) {
        const pool = trimmed.filter((c) => kind[c] === CELL.GROUND && nb4(c).some((o) => kind[o] === CELL.BUILD))
          .sort((a, b) => score(a) - score(b) || a - b);
        let need = P.buildTarget - countBuild();
        for (const c of pool) { if (need <= 0) break; kind[c] = CELL.BUILD; need--; }
        removePockets();
      }
      // dropped cells become groves or open ground, half and half
      for (const c of trimmed) if (kind[c] === CELL.GROUND && rng.next() < 0.45) kind[c] = CELL.GROVE;
    }
    const buildable = countBuild();
    if (buildable < lo || buildable > hi) return { fail: 'build_count:' + buildable };

    // 10. Gate: s = 0 where the road passes closest to the open sea.
    let gi = 0, gd = Infinity;
    const waterCells = [];
    for (let c = 0; c < nC; c++) if (kind[c] === CELL.WATER) waterCells.push(c);
    for (let i = 0; i < nRoad; i += 2) {
      const x = road[i * 2], z = road[i * 2 + 1];
      let d = Infinity;
      for (const w of waterCells) { const dx = cx(w) - x, dz = cz(w) - z, q = dx * dx + dz * dz; if (q < d) d = q; }
      if (d < gd) { gd = d; gi = i; }
    }
    const rolled = new Float64Array(nRoad * 2);
    for (let i = 0; i < nRoad; i++) { const j = (i + gi) % nRoad; rolled[i * 2] = road[j * 2]; rolled[i * 2 + 1] = road[j * 2 + 1]; }
    road = rolled;

    const map = { seed, attempt: attempt | 0, legacy: false, cols, rows, gridMinX: gx0, gridMinZ: gz0, kind, level, road, roadWidth: LO.data.board.trackWidth, beaconCells };

    // 11. Validate coverage and footprint room.
    const cov = coverageOf(map, P.coverageRange);
    if (Math.abs(cov.mean - P.coverageRef) > P.coverageTol * P.coverageRef) return { fail: 'coverage:' + cov.mean.toFixed(3) };
    if (cov.max > P.coverageMaxRatio * cov.mean) return { fail: 'coverage_max' };
    // premium spots: the best cells must reach enough road at Legendary range, else the map
    // plays much harder than the rest (balance runs: this predicts per-map win rate best)
    const prem = premiumOf(map, P.premiumRange, P.premiumCells);
    if (prem < P.premiumMin) return { fail: 'premium:' + prem.toFixed(3) };
    for (const shape of Object.keys(LO.data.footprints)) {
      const need = LO.data.footprints[shape].length >= 5 ? P.minPlacements5 : P.minPlacements;
      if (placementCount(map, shape) < need) return { fail: 'room:' + shape };
    }
    map.stats = { buildable, coverage: cov.mean, coverageMax: cov.max, premium: prem, pathLength: targetL };
    return { map };
  }

  const mapCache = new Map();
  function createMap(seed) {
    if (seed === 'legacy') return legacyMap();
    const key = String(seed);
    if (mapCache.has(key)) return mapCache.get(key);
    const P = LO.data.mapgen;
    let map = null;
    for (let a = 0; a < P.tries && !map; a++) { const r = generateMap(seed, a); if (r.map) map = r.map; }
    if (!map) {
      const kg = P.knownGood;
      const pick = kg[LO.hashSeed(seed) % kg.length];
      const r = generateMap(pick[0], pick[1]);
      map = r.map || legacyMap();
      map.seed = seed; map.fallback = pick;
    }
    if (mapCache.size > 24) mapCache.delete(mapCache.keys().next().value);
    mapCache.set(key, map);
    return map;
  }

  LO.CELL = CELL;
  LO.shapeOffsets = shapeOffsets;
  LO.shapeRotations = shapeRotations;
  LO.generateMap = generateMap;
  LO.createMap = createMap;
  LO.legacyMap = legacyMap;
  LO.mapCoverage = coverageOf;
  LO.mapPlacementCount = placementCount;
  LO.mapPremium = premiumOf;
})();
