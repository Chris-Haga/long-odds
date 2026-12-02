/*
 * Long Odds - map generator. Pure and seeded: no DOM, no Math.random, no Date.
 * Load order: rng.js, data.js, mapgen.js, sim.js.
 *
 * LO.createMap(mapSeed) -> map          always succeeds: tries mapSeed, rerolls up to
 *                                        data.mapgen.tries times, then falls back to a known-good seed
 * LO.generateMap(mapSeed, attempt) -> { map } | { fail: reason }   one attempt, no reroll
 * LO.legacyMap() -> map                  the v1 12 x 7 rectangle board (tests, baselines)
 * LO.CELL                                cell kinds (below)
 * LO.RAMP                                ramp codes: which side of the cell is the high side
 * LO.shapeOffsets(shapeId, rot) -> [[dc, dr], ...]  footprint cells after rot quarter turns,
 *                                        normalised so the first cell (smallest row, then column) is [0, 0]
 * LO.shapeRotations(shapeId) -> [rot]    rotations that give distinct cell sets
 *
 * The world is built from cube pillars and ramps, after the chained random walk of the
 * Roblox TerrainGeneratorService:
 *   1. The lane is the first chain: a walk on the lattice in N / S / E steps (no going back
 *      west) from the west shore to the east shore. Each leg keeps its direction for a few
 *      cells, then turns; legs stay `legGap` apart so there is land to build on between them.
 *   2. Lane heights follow the Lua rule: only the middle cell of three in a straight line may
 *      change height (one level, `laneRampChance`), and once a run starts climbing or falling it
 *      keeps going until the next corner, so straights become staircases of ramps.
 *   3. The rest of the island is filled chain by chain: each new chain starts next to a filled
 *      cell at its height (plus or minus a step), walks with the same rules, and gets the same
 *      ramp post-pass. Chains of 1-2 cells sunk below all their neighbours are raised (pits).
 *   4. Cell kinds, the Beacon, scenery, hot spots, the buildable trim and the validators are the
 *      ones the balance was tuned on.
 *
 * map = {
 *   seed, attempt, legacy, open, cols, rows, gridMinX, gridMinZ,
 *   kind: Uint8Array(cols * rows)    LO.CELL value per cell
 *   level: Uint8Array(cols * rows)   cube height in levels (on a ramp cell: its low end); 0 water
 *   ramp: Uint8Array(cols * rows)    0 flat, else the LO.RAMP side the ramp rises toward
 *   road: Float64Array               lane centreline [x0, z0, x1, z1, ...], dense, uniform spacing,
 *                                    from the entry (s = 0) to the exit; closed loop on legacy maps
 *   laneCells: Int32Array            lane cells in travel order
 *   entry, exit: { cell, x, z }      where enemies come ashore and where they portal back
 *   roadWidth, beaconCells: [a, b], stats: { buildable, coverage, coverageMax, premium, pathLength, ramps }
 * }
 * Cell index = row * cols + col; cell (col, row) centre = (gridMinX + col + 0.5, gridMinZ + row + 0.5).
 * x grows to the east, z to the south (down the screen).
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};
  const CELL = Object.freeze({ WATER: 0, GROUND: 1, ROAD: 2, BUILD: 3, BEACON: 4, ROCK: 5, POND: 6, GROVE: 7, RAMP: 8 });
  // Ramp codes. dx / dz below are indexed by code - 1.
  const RAMP = Object.freeze({ NONE: 0, N: 1, E: 2, S: 3, W: 4 });
  const DX = [0, 1, 0, -1], DZ = [-1, 0, 1, 0];       // N, E, S, W
  const N = 0, E = 1, S = 2, W = 3;
  const opposite = (d) => (d + 2) & 3;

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
  // Length of a polyline; closed adds the segment from the last point back to the first.
  function polyLength(p, closed) {
    let L = 0;
    const n = p.length / 2, m = closed ? n : n - 1;
    for (let i = 0; i < m; i++) { const j = (i + 1) % n; L += Math.hypot(p[j * 2] - p[i * 2], p[j * 2 + 1] - p[i * 2 + 1]); }
    return L;
  }
  // Uniform arc-length resample of an open polyline: points every `step`, both ends kept.
  function resampleOpen(p, step) {
    const m = p.length / 2;
    const cum = new Float64Array(m);
    for (let i = 1; i < m; i++) cum[i] = cum[i - 1] + Math.hypot(p[i * 2] - p[i * 2 - 2], p[i * 2 + 1] - p[i * 2 - 1]);
    const L = cum[m - 1], n = Math.max(2, Math.round(L / step) + 1), out = new Float64Array(n * 2);
    let k = 0;
    for (let i = 0; i < n; i++) {
      const s = i * L / (n - 1);
      while (k < m - 2 && cum[k + 1] < s) k++;
      const seg = cum[k + 1] - cum[k] || 1, t = Math.min(1, Math.max(0, (s - cum[k]) / seg));
      out[i * 2] = p[k * 2] + (p[k * 2 + 2] - p[k * 2]) * t;
      out[i * 2 + 1] = p[k * 2 + 1] + (p[k * 2 + 3] - p[k * 2 + 1]) * t;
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
  // Distance from (x, z) to an open polyline.
  function openPolyDist(p, x, z) {
    const n = p.length / 2;
    let best = Infinity;
    for (let i = 0; i < n - 1; i++) {
      const d = segDist2(x, z, p[i * 2], p[i * 2 + 1], p[i * 2 + 2], p[i * 2 + 3]);
      if (d < best) best = d;
    }
    return Math.sqrt(best);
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
    const road = Float64Array.from(pts);
    const map = {
      seed: 'legacy', attempt: 0, legacy: true, open: false, cols, rows, gridMinX: -cols / 2, gridMinZ: -rows / 2,
      kind, level, ramp: new Uint8Array(cols * rows), road, laneCells: new Int32Array(0),
      entry: { cell: -1, x: road[0], z: road[1] }, exit: { cell: -1, x: road[0], z: road[1] },
      roadWidth: b.trackWidth, beaconCells: bc,
    };
    const cov = coverageOf(map, LO.data.mapgen.coverageRange);
    map.stats = { buildable: cols * rows - bc.length, coverage: cov.mean, coverageMax: cov.max, pathLength: polyLength(road, true), ramps: 0 };
    return map;
  }

  // ---------------------------------------------------------------- lane
  // Walk the lane: N / S / E steps from column 0 to the last column. Returns [[col, row], ...]
  // in travel order, or null when no walk in this attempt's budget lands in the length band.
  function walkLane(rng, P, cols, rows) {
    const top = P.laneMargin, bot = rows - 1 - P.laneMargin;
    // A path that only ever heads one way per axis stays at least arc / sqrt(2) from its own past,
    // so the gap rule only has to look further back than legGap * sqrt(2): it then catches U-turns.
    const gapArc = Math.ceil(P.legGap * Math.SQRT2) + 1;
    // Aim at a length drawn uniformly from the band, once per attempt: drawing per walk would let
    // long targets fail more often and skew the lanes short.
    const targetL = rng.range(P.pathLength[0] + 0.5, P.pathLength[1] - 0.5);
    const target = Math.round(targetL + 1.2);
    for (let t = 0; t < P.laneTries; t++) {
      let col = 0, row = top + rng.int(bot - top + 1), dir = E;
      let keep = P.endStraight;                // cells still to place straight on this leg
      const cells = [[col, row]];
      const used = new Set([row * cols + col]);
      let ok = true;
      while (col < cols - 1) {
        const needE = cols - 1 - col, left = target - cells.length;
        const forceE = left <= needE || col < P.endStraight || col >= cols - 1 - P.endStraight;
        const cand = [];
        for (const d of forceE ? [E] : [N, E, S]) {
          if (d !== E && d === opposite(dir)) continue;          // no folding back on a leg
          const nc = col + DX[d], nr = row + DZ[d];
          if (nc >= cols || nr < top || nr > bot || used.has(nr * cols + nc)) continue;
          // stay legGap away from every part of the lane more than gapArc cells back
          let far = true;
          for (let i = 0; i <= cells.length - gapArc && far; i++) {
            const dc = cells[i][0] - nc, dr = cells[i][1] - nr;
            if (dc * dc + dr * dr < P.legGap * P.legGap) far = false;
          }
          if (far) cand.push(d);
        }
        if (!cand.length) { ok = false; break; }
        let d;
        if (keep > 0 && cand.includes(dir)) { d = dir; keep--; }
        else {
          const pE = Math.min(1, Math.max(P.eastBias, needE / Math.max(1, left)));
          const opts = cand.map((x) => [x, x === E ? pE : (1 - pE) / 2]);
          d = LO.weightedPick(rng, opts);
          if (d === undefined) d = cand[0];
          if (d !== dir) {
            const leg = d === E ? P.legE : P.legV;
            keep = leg[0] - 1 + rng.int(leg[1] - leg[0] + 1);
          }
        }
        dir = d; col += DX[d]; row += DZ[d];
        cells.push([col, row]); used.add(row * cols + col);
      }
      if (!ok) continue;
      // exact centreline length: cell steps, half a cell out at each end, minus corner rounding
      let corners = 0;
      for (let i = 1; i < cells.length - 1; i++) {
        if (cells[i][0] - cells[i - 1][0] !== cells[i + 1][0] - cells[i][0] || cells[i][1] - cells[i - 1][1] !== cells[i + 1][1] - cells[i][1]) corners++;
      }
      const L = cells.length - corners * (2 - Math.PI / 2) * P.cornerRadius;
      if (L < P.pathLength[0] + 0.05 || L > P.pathLength[1] - 0.05 || Math.abs(L - targetL) > 0.75) continue;
      return cells;
    }
    return null;
  }

  // Centreline through the lane cell centres with rounded corners, from the west edge of the
  // first cell to the east edge of the last. Returns a coarse polyline (Float64Array).
  function laneCentreline(lane, gx0, gz0, radius) {
    const pts = [];
    const c = (i) => [gx0 + lane[i][0] + 0.5, gz0 + lane[i][1] + 0.5];
    const [x0, z0] = c(0);
    pts.push(x0 - 0.5, z0);
    for (let i = 0; i < lane.length; i++) {
      const [x, z] = c(i);
      if (i === 0 || i === lane.length - 1) { pts.push(x, z); continue; }
      const ax = lane[i][0] - lane[i - 1][0], az = lane[i][1] - lane[i - 1][1];
      const bx = lane[i + 1][0] - lane[i][0], bz = lane[i + 1][1] - lane[i][1];
      if (ax === bx && az === bz) { pts.push(x, z); continue; }
      // quarter arc from (C - a r) to (C + b r) around O = C - a r + b r
      const ox = x - ax * radius + bx * radius, oz = z - az * radius + bz * radius;
      const K = 8;
      for (let k = 0; k <= K; k++) {
        const th = k / K * Math.PI / 2, cs = Math.cos(th), sn = Math.sin(th);
        pts.push(ox + radius * (-bx * cs + ax * sn), oz + radius * (-bz * cs + az * sn));
      }
    }
    const [x1, z1] = c(lane.length - 1);
    pts.push(x1 + 0.5, z1);
    return Float64Array.from(pts);
  }

  // Heights along one chain in walk order, the Lua way. `order` lists cell indices so that each
  // cell's parent comes before it; parent[c] is its parent (-1 for the chain's seed), next[c] its
  // single continuation (or -1). Writes level / ramp for every cell in `order` except the seed.
  // dirOf(a, b) is the step direction from cell a to its 4-neighbour b.
  function chainHeights(rng, order, parent, next, exitH, level, ramp, dirOf, chance, lo, hi, noRamp) {
    const streak = new Int8Array(order.length);   // per position: 0 none, +1 up, -1 down
    const pos = new Map();
    for (let i = 0; i < order.length; i++) pos.set(order[i], i);
    for (let i = 1; i < order.length; i++) {
      const c = order[i], p = parent[c];
      const cur = exitH[p];
      const nx = next[c];
      const middle = nx >= 0 && dirOf(p, c) === dirOf(c, nx) && !(noRamp && noRamp(c));
      if (!middle) { level[c] = cur; exitH[c] = cur; ramp[c] = 0; streak[i] = 0; continue; }
      const sp = streak[pos.get(p)];
      let ch = 0;
      const canUp = cur + 1 <= hi, canDown = cur - 1 >= lo;
      if (sp === 0) {
        if (rng.next() < chance) {
          if (canUp && canDown) ch = rng.next() < 0.5 ? 1 : -1;
          else if (canUp) ch = 1; else if (canDown) ch = -1;
        }
        streak[i] = ch;
      } else {
        streak[i] = sp;                                   // a run keeps its direction, even when blocked
        if ((sp > 0 && canUp) || (sp < 0 && canDown)) ch = sp;
      }
      if (!ch) { level[c] = cur; exitH[c] = cur; ramp[c] = 0; continue; }
      const d = dirOf(p, c);
      if (ch > 0) { level[c] = cur; ramp[c] = d + 1; exitH[c] = cur + 1; }        // rises along travel
      else { level[c] = cur - 1; ramp[c] = opposite(d) + 1; exitH[c] = cur - 1; } // rises back toward the parent
    }
  }

  // ---------------------------------------------------------------- generator
  function generateMap(seed, attempt) {
    const P = LO.data.mapgen;
    const rng = LO.createRng(String(seed) + ':map:' + (attempt | 0));
    const cols = P.grid[0], rows = P.grid[1], nC = cols * rows;
    const gx0 = -cols / 2, gz0 = -rows / 2;
    const cx = (c) => gx0 + (c % cols) + 0.5, cz = (c) => gz0 + ((c / cols) | 0) + 0.5;
    const colOf = (c) => c % cols, rowOf = (c) => (c / cols) | 0;
    const nb4 = (c) => { const col = c % cols, row = (c / cols) | 0, o = []; if (row > 0) o.push(c - cols); if (col < cols - 1) o.push(c + 1); if (row < rows - 1) o.push(c + cols); if (col > 0) o.push(c - 1); return o; };
    const dirOf = (a, b) => { const d = b - a; return d === -cols ? N : d === 1 ? E : d === cols ? S : W; };

    // 1. Lane walk.
    const lane = walkLane(rng, P, cols, rows);
    if (!lane) return { fail: 'lane' };
    const laneCells = Int32Array.from(lane.map(([c, r]) => r * cols + c));
    const nL = laneCells.length;
    const coarse = laneCentreline(lane, gx0, gz0, P.cornerRadius);
    const road = resampleOpen(coarse, 0.05);
    const pathLength = polyLength(road, false);
    if (pathLength < P.pathLength[0] || pathLength > P.pathLength[1]) return { fail: 'length:' + pathLength.toFixed(2) };

    const dist = new Float64Array(nC);
    for (let c = 0; c < nC; c++) dist[c] = openPolyDist(coarse, cx(c), cz(c));
    const isLane = new Uint8Array(nC);
    for (const c of laneCells) isLane[c] = 1;

    // 2. Lane heights (Lua rule). The first and last endStraight cells stay flat for the portals.
    const level = new Int16Array(nC), ramp = new Uint8Array(nC), exitH = new Int16Array(nC);
    {
      const parent = new Int32Array(nC).fill(-1), next = new Int32Array(nC).fill(-1);
      for (let i = 1; i < nL; i++) parent[laneCells[i]] = laneCells[i - 1];
      for (let i = 0; i < nL - 1; i++) next[laneCells[i]] = laneCells[i + 1];
      const h0 = P.laneLevels[0] + rng.int(P.laneStartLevels + 1);
      level[laneCells[0]] = h0; exitH[laneCells[0]] = h0;
      const flatSet = new Set();
      for (let i = 0; i < nL; i++) if (i < P.endStraight + 1 || i >= nL - P.endStraight - 1) flatSet.add(laneCells[i]);
      chainHeights(rng, Array.from(laneCells), parent, next, exitH, level, ramp, dirOf,
        P.laneRampChance, P.laneLevels[0], P.laneLevels[1], (c) => flatSet.has(c));
    }

    // 3. Island mask: land within a roughened distance of the lane, narrowing to a jetty at both ends.
    const noiseCoast = makeNoise(rng, cols, rows, 3.2);
    const land = new Uint8Array(nC);
    for (let c = 0; c < nC; c++) {
      if (isLane[c]) { land[c] = 1; continue; }
      const e = Math.min(colOf(c), cols - 1 - colOf(c));
      let allowed = P.coast + noiseCoast(colOf(c), rowOf(c)) * P.coastNoise;
      if (e < P.taper) allowed = Math.min(allowed, P.coast * (e + 1) / (P.taper + 1));
      if (dist[c] <= allowed) land[c] = 1;
    }
    // keep only land connected to the lane (no floating specks)
    {
      const seen = new Uint8Array(nC), q = Array.from(laneCells);
      for (const c of q) seen[c] = 1;
      for (let i = 0; i < q.length; i++) for (const o of nb4(q[i])) if (land[o] && !seen[o]) { seen[o] = 1; q.push(o); }
      for (let c = 0; c < nC; c++) if (!seen[c]) land[c] = 0;
    }

    // 4. Fill the island with further chains (Lua RandomWalkFromSeed), heights per chain.
    const chainOf = new Int32Array(nC).fill(-1);
    for (const c of laneCells) chainOf[c] = 0;
    const chainCells = [Array.from(laneCells)];
    const filled = (c) => chainOf[c] >= 0;
    for (let guard = 0; guard < nC; guard++) {
      const seeds = [];
      for (let c = 0; c < nC; c++) if (land[c] && !filled(c) && nb4(c).some(filled)) seeds.push(c);
      if (!seeds.length) break;
      const s = seeds[rng.int(seeds.length)];
      const nbs = nb4(s).filter(filled);
      const nb = nbs[rng.int(nbs.length)];
      // the neighbour's height on the shared edge: a ramp's low or high end, else its top
      let base = level[nb];
      if (ramp[nb]) { const hiSide = ramp[nb] - 1; if (dirOf(nb, s) === hiSide) base += 1; else if (dirOf(nb, s) !== opposite(hiSide) && rng.next() < 0.5) base += 1; }
      const step = LO.weightedPick(rng, P.seedStep);
      const h = Math.max(P.fillLevels[0], Math.min(P.fillLevels[1], base + step));
      const id = chainCells.length;
      // single-path walk with restarts from the seed on a dead end, capped at maxChainLength
      const parent = new Map(), next = new Map(), order = [s];
      chainOf[s] = id; parent.set(s, -1);
      let cur = s, prevDir = -1, straight = 0;
      while (order.length < P.maxChainLength) {
        const adj = nb4(cur).filter((o) => land[o] && !filled(o));
        if (!adj.length) {
          if (cur === s || !nb4(s).some((o) => land[o] && !filled(o))) break;
          cur = s; prevDir = -1; straight = 0;                  // new branch from the seed
          continue;
        }
        let nx = -1;
        if (prevDir >= 0 && straight < P.chainStraight) nx = adj.find((o) => dirOf(cur, o) === prevDir) ?? -1;
        if (nx < 0) nx = adj[rng.int(adj.length)];
        const d = dirOf(cur, nx);
        straight = d === prevDir ? straight + 1 : (prevDir < 0 ? 0 : straight);
        prevDir = d;
        chainOf[nx] = id; parent.set(nx, cur);
        if (cur !== s) next.set(cur, nx);                       // only the seed may have several children
        order.push(nx);
        cur = nx;
      }
      const pArr = new Int32Array(nC).fill(-1), nArr = new Int32Array(nC).fill(-1);
      for (const [k, v] of parent) pArr[k] = v;
      for (const [k, v] of next) nArr[k] = v;
      level[s] = h; exitH[s] = h;
      chainHeights(rng, order, pArr, nArr, exitH, level, ramp, dirOf, P.fillRampChance, P.fillLevels[0], P.fillLevels[1], null);
      chainCells.push(order);
    }
    // Pits: chains of 1-2 cells lower than every neighbour of another chain are raised to the lowest of them.
    for (let id = 1; id < chainCells.length; id++) {
      const cells = chainCells[id];
      if (cells.length > 2) continue;
      let lowest = Infinity, all = true, any = false;
      for (const c of cells) for (const o of nb4(c)) {
        if (!land[o] || chainOf[o] === id) continue;
        any = true;
        const top = level[o] + (ramp[o] ? 1 : 0);
        if (top <= level[c]) all = false; else lowest = Math.min(lowest, level[o]);
      }
      if (any && all) for (const c of cells) { level[c] = Math.min(P.fillLevels[1], lowest); ramp[c] = 0; }
    }

    // 5. Cell kinds.
    const kind = new Uint8Array(nC).fill(CELL.WATER);
    for (let c = 0; c < nC; c++) {
      if (!land[c]) { level[c] = 0; ramp[c] = 0; continue; }
      if (isLane[c]) { kind[c] = CELL.ROAD; continue; }
      if (ramp[c]) { kind[c] = CELL.RAMP; continue; }
      kind[c] = dist[c] >= P.buildMin && dist[c] <= P.buildMax ? CELL.BUILD : CELL.GROUND;
    }
    // the lattice rim and shore cells away from the lane stay unbuildable so the coast reads as beach;
    // shore cells close to the lane are cliff-top build spots
    for (let c = 0; c < nC; c++) {
      if (kind[c] !== CELL.BUILD) continue;
      const col = colOf(c), row = rowOf(c);
      if (col === 0 || row === 0 || col === cols - 1 || row === rows - 1) kind[c] = CELL.GROUND;
      else if (dist[c] > P.shoreBuild && nb4(c).some((o) => !land[o])) kind[c] = CELL.GROUND;
    }

    // Share of the lane within `range` of each land cell (road sampled every other point).
    const reachOf = (range) => {
      const r2 = range * range, nr = road.length / 2, out = new Float64Array(nC);
      for (let c = 0; c < nC; c++) {
        if (!land[c]) continue;
        let hit = 0, tot = 0;
        for (let i = 0; i < nr; i += 2) { tot++; const dx = road[i * 2] - cx(c), dz = road[i * 2 + 1] - cz(c); if (dx * dx + dz * dz <= r2) hit++; }
        out[c] = hit / tot;
      }
      return out;
    };
    const reachP = reachOf(P.premiumRange);

    // 6. Beacon: a flat 2 x 1 pair clear of the lane whose reach matches the reference. New units
    //    land nearest the Beacon, so its spot sets how well careless placement does.
    let bestB = -1, bestS = Infinity;
    for (let c = 0; c < nC - 1; c++) {
      if (colOf(c) === cols - 1) continue;
      const a = c, b = c + 1;
      if (kind[a] !== CELL.BUILD && kind[a] !== CELL.GROUND) continue;
      if (kind[b] !== CELL.BUILD && kind[b] !== CELL.GROUND) continue;
      if (level[a] !== level[b]) continue;
      const d = Math.min(dist[a], dist[b]);
      if (d < P.beaconMinDist || d > P.beaconMaxDist) continue;
      if (nb4(a).some((o) => !land[o]) || nb4(b).some((o) => !land[o])) continue;
      const sc = Math.abs((reachP[a] + reachP[b]) / 2 - P.beaconReach) - d * 0.001;
      if (sc < bestS) { bestS = sc; bestB = c; }
    }
    if (bestB < 0) return { fail: 'beacon' };
    const beaconCells = [bestB, bestB + 1];
    const bl = Math.max(1, level[bestB]);
    for (const b of beaconCells) { kind[b] = CELL.BEACON; level[b] = bl; ramp[b] = 0; }
    {
      const bc0 = colOf(bestB), br0 = rowOf(bestB), fr = P.beaconFlat;
      for (let rr = br0 - fr; rr <= br0 + fr; rr++) for (let cc = bc0 - fr; cc <= bc0 + 1 + fr; cc++) {
        if (cc < 0 || rr < 0 || cc >= cols || rr >= rows) continue;
        const o = rr * cols + cc;
        if (kind[o] === CELL.BUILD || kind[o] === CELL.GROUND || kind[o] === CELL.RAMP) {
          if (kind[o] === CELL.RAMP) kind[o] = dist[o] >= P.buildMin && dist[o] <= P.buildMax && nb4(o).every((q) => land[q]) ? CELL.BUILD : CELL.GROUND;
          level[o] = bl; ramp[o] = 0;
        }
      }
    }

    // 7. Scenery clusters: rock outcrops, ponds, groves on build candidates away from the lane.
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
        for (const o of nb4(c)) if (kind[o] === CELL.BUILD && level[o] === level[seedC]) q.push(o);
      }
    }

    // 8. Hot spots: cells that see far more lane than the rest (the inside of bends) become rock, so
    //    no single cell is a must-have. Run again after the trim, which moves the mean.
    const covC = new Float64Array(nC);
    {
      const r2 = P.coverageRange * P.coverageRange, nr = road.length / 2, step = 2;
      for (let c = 0; c < nC; c++) {
        if (!land[c]) continue;
        let hit = 0, tot = 0;
        for (let i = 0; i < nr; i += step) { tot++; const dx = road[i * 2] - cx(c), dz = road[i * 2 + 1] - cz(c); if (dx * dx + dz * dz <= r2) hit++; }
        covC[c] = hit / tot;
      }
    }
    // one pass each time: repeating would cascade, since removing the hottest cells lowers the mean
    const hotSpots = () => {
      let sum = 0, cnt = 0;
      for (let c = 0; c < nC; c++) if (kind[c] === CELL.BUILD) { sum += covC[c]; cnt++; }
      const lim = P.hotSpot * (sum / Math.max(1, cnt));
      for (let c = 0; c < nC; c++) if (kind[c] === CELL.BUILD && covC[c] > lim) kind[c] = CELL.ROCK;
    };
    hotSpots();
    // Best spots: the cells that reach the most lane at long range (inside U-turns) become groves
    // until the best premiumCells of them average no more than premiumCap, so the map's
    // best-spot reach sits in the band the balance was tuned on.
    {
      const best = [];
      for (let c = 0; c < nC; c++) if (kind[c] === CELL.BUILD) best.push(c);
      best.sort((a, b) => reachP[b] - reachP[a] || a - b);
      const top = (k) => { let s = 0, n = 0; for (let i = k; i < best.length && n < P.premiumCells; i++, n++) s += reachP[best[i]]; return n ? s / n : 0; };
      let k = 0;
      while (k < best.length - P.premiumCells && top(k) > P.premiumCap) k++;
      for (let i = 0; i < k; i++) kind[best[i]] = CELL.GROVE;
    }

    // 9. Trim to the target buildable count: drop the farthest, noisiest candidates first, remove
    //    pockets of fewer than 3 cells, then refill next to the remaining areas.
    const noiseTrim = makeNoise(rng, cols, rows, 2.5);
    const hiB = P.buildTarget + P.buildTolerance, loB = P.buildTarget - P.buildTolerance;
    const score = (c) => dist[c] * P.trimDist + noiseTrim(colOf(c), rowOf(c)) * 0.8 + (dist[c] < 1.6 ? -1 : 0);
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
      hotSpots();
      // dropped cells become groves or open ground, about half and half
      for (const c of trimmed) if (kind[c] === CELL.GROUND && rng.next() < 0.45) kind[c] = CELL.GROVE;
    }
    const buildable = countBuild();
    if (buildable < loB || buildable > hiB) return { fail: 'build_count:' + buildable };

    let ramps = 0;
    for (let c = 0; c < nC; c++) if (ramp[c]) ramps++;
    const ex = road.length / 2 - 1;
    const map = {
      seed, attempt: attempt | 0, legacy: false, open: true, cols, rows, gridMinX: gx0, gridMinZ: gz0,
      kind, level: Uint8Array.from(level), ramp, road, laneCells,
      entry: { cell: laneCells[0], x: road[0], z: road[1] },
      exit: { cell: laneCells[nL - 1], x: road[ex * 2], z: road[ex * 2 + 1] },
      roadWidth: LO.data.board.trackWidth, beaconCells,
    };

    // 10. Validate coverage and footprint room (the balance invariants).
    const cov = coverageOf(map, P.coverageRange);
    if (Math.abs(cov.mean - P.coverageRef) > P.coverageTol * P.coverageRef) return { fail: 'coverage:' + cov.mean.toFixed(3) };
    if (cov.max > P.coverageMaxRatio * cov.mean) return { fail: 'coverage_max' };
    // premium spots: the best cells must reach enough road at Legendary range, else the map
    // plays much harder than the rest (balance runs: this predicts per-map win rate best)
    const prem = premiumOf(map, P.premiumRange, P.premiumCells);
    if (prem < P.premiumMin || prem > P.premiumMax) return { fail: 'premium:' + prem.toFixed(3) };
    for (const shape of Object.keys(LO.data.footprints)) {
      const need = LO.data.footprints[shape].length >= 5 ? P.minPlacements5 : P.minPlacements;
      if (placementCount(map, shape) < need) return { fail: 'room:' + shape };
    }
    map.stats = { buildable, coverage: cov.mean, coverageMax: cov.max, premium: prem, pathLength, ramps };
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
  LO.RAMP = RAMP;
  LO.shapeOffsets = shapeOffsets;
  LO.shapeRotations = shapeRotations;
  LO.generateMap = generateMap;
  LO.createMap = createMap;
  LO.legacyMap = legacyMap;
  LO.mapCoverage = coverageOf;
  LO.mapPlacementCount = placementCount;
  LO.mapPremium = premiumOf;
})();
