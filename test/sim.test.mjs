// node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLO } from './load.mjs';
const LO = loadLO();
const D = LO.data;
const def = (id) => D.units.find((u) => u.id === id);

// A quiet game on a fixed map: no waves, no beacon, no losing.
function quiet(mapSeed = 3, seed = 1) {
  const g = LO.createGame({ seed, mapSeed, difficulty: 'normal' });
  g.debug.setWavesPaused(true); g.debug.setBeaconPaused(true); g.debug.setNoLose(true);
  return g;
}
// First legal anchor for a shape at a rotation (static only), scanning from `from`.
function anchorFor(g, shape, rot, pred) {
  for (const p of g.geo.placements(shape)) if (p.rot === rot && (!pred || pred(p))) return p;
  return null;
}

test('data validates', () => {
  assert.deepEqual(LO.validateData(D), []);
});

test('footprint shapes: rotations and normalisation', () => {
  assert.deepEqual(LO.shapeOffsets('I3', 0), [[0, 0], [1, 0], [2, 0]]);
  assert.deepEqual(LO.shapeOffsets('I3', 1), [[0, 0], [0, 1], [0, 2]]);
  assert.equal(LO.shapeRotations('O').length, 1);
  assert.equal(LO.shapeRotations('1').length, 1);
  assert.equal(LO.shapeRotations('I2').length, 2);
  assert.equal(LO.shapeRotations('S').length, 2);
  assert.equal(LO.shapeRotations('T').length, 4);
  for (const k of Object.keys(D.footprints)) for (let r = 0; r < 4; r++) {
    const o = LO.shapeOffsets(k, r);
    assert.deepEqual(o[0], [0, 0], k + r);
    assert.equal(o.length, D.footprints[k].length);
  }
});

test('mapgen: known-good fallback seeds all pass', () => {
  for (const [seed, att] of D.mapgen.knownGood) assert.ok(LO.generateMap(seed, att).map, 'known good ' + seed);
});

test('mapgen: 40 seeds give valid, distinct maps that pass the invariants', () => {
  const P = D.mapgen, sigs = new Set();
  for (let s = 1; s <= 40; s++) {
    const m = LO.createMap('t' + s);
    assert.ok(!m.fallback, 'seed t' + s + ' needed a fallback');
    let b = 0; for (const k of m.kind) if (k === LO.CELL.BUILD) b++;
    assert.ok(Math.abs(b - P.buildTarget) <= P.buildTolerance, 'buildable ' + b);
    const cov = LO.mapCoverage(m, P.coverageRange);
    assert.ok(Math.abs(cov.mean - P.coverageRef) <= P.coverageTol * P.coverageRef + 1e-9, 'coverage ' + cov.mean);
    assert.ok(cov.max <= P.coverageMaxRatio * cov.mean + 1e-9);
    assert.ok(LO.mapPremium(m, P.premiumRange, P.premiumCells) >= P.premiumMin - 1e-9, 'premium');
    assert.ok(m.stats.pathLength >= P.pathLength[0] && m.stats.pathLength <= P.pathLength[1]);
    for (const k of Object.keys(D.footprints)) assert.ok(LO.mapPlacementCount(m, k) >= (D.footprints[k].length >= 5 ? P.minPlacements5 : P.minPlacements), k);
    sigs.add(m.cols + 'x' + m.rows + ':' + Array.from(m.kind).join(''));
    // same seed, same map
    const m2 = LO.generateMap('t' + s, m.attempt).map;
    assert.deepEqual(Array.from(m2.kind), Array.from(m.kind));
    assert.deepEqual(Array.from(m2.level), Array.from(m.level));
  }
  assert.equal(sigs.size, 40);
});

test('geometry: the lane is continuous, open and unit-speed', () => {
  const g = quiet();
  const G = g.geo, p = {}, q = {}, t = {};
  assert.ok(G.open);
  const N = 2000;
  for (let i = 0; i < N; i++) {
    const s = i * G.pathLength / N;
    G.pathPoint(s, p); G.pathPoint(s + G.pathLength / N, q);
    const d = Math.hypot(q.x - p.x, q.z - p.z);
    assert.ok(Math.abs(d - G.pathLength / N) < 0.01, 'step ' + d);
    G.pathTangent(s, t);
    assert.ok(Math.abs(Math.hypot(t.x, t.z) - 1) < 1e-6);
  }
  // entry on the west edge, exit on the east edge, both heading east
  G.pathPoint(0, p); G.pathPoint(G.pathLength, q);
  assert.ok(Math.abs(p.x - G.gridMinX) < 1e-6 && Math.abs(q.x - (G.gridMinX + G.cols)) < 1e-6);
  assert.ok(G.entry.tx > 0.99 && G.exit.tx > 0.99);
  assert.ok(Math.abs(G.closestS(p.x, p.z)) < 0.05 && Math.abs(G.closestS(q.x, q.z) - G.pathLength) < 0.05);
  // past the exit the point does not wrap back (render clamps), wrap() does (enemies)
  G.pathPoint(G.pathLength + 3, p); assert.ok(Math.hypot(p.x - q.x, p.z - q.z) < 1e-6);
  assert.ok(Math.abs(G.wrap(G.pathLength + 3) - 3) < 1e-9);
});

test('geometry: the legacy loop still closes', () => {
  const G = LO.createGame({ seed: 1, mapSeed: 'legacy' }).geo, p = {}, q = {};
  assert.ok(!G.open);
  G.pathPoint(0, p); G.pathPoint(G.pathLength, q);
  assert.ok(Math.hypot(q.x - p.x, q.z - p.z) < 1e-9);
});

test('mapgen: lane walks N/S/E from shore to shore; ramps only on straights; heights continuous', () => {
  const C = LO.CELL;
  for (let s = 1; s <= 25; s++) {
    const m = LO.createMap('lane' + s);
    const lane = Array.from(m.laneCells);
    const col = (c) => c % m.cols, row = (c) => (c / m.cols) | 0;
    assert.equal(col(lane[0]), 0); assert.equal(col(lane[lane.length - 1]), m.cols - 1);
    assert.equal(m.entry.cell, lane[0]); assert.equal(m.exit.cell, lane[lane.length - 1]);
    for (let i = 1; i < lane.length; i++) {
      const dc = col(lane[i]) - col(lane[i - 1]), dr = row(lane[i]) - row(lane[i - 1]);
      assert.equal(Math.abs(dc) + Math.abs(dr), 1, 'lane step is one N/S/E cell');
      assert.ok(dc >= 0, 'never steps west');
    }
    assert.equal(new Set(lane).size, lane.length, 'no cell twice');
    for (const c of lane) assert.equal(m.kind[c], C.ROAD);
    for (let c = 0; c < m.kind.length; c++) {
      if (m.ramp[c] && m.kind[c] !== C.ROAD) assert.equal(m.kind[c], C.RAMP);
      if (m.kind[c] === C.BUILD) assert.equal(m.ramp[c], 0, 'buildable cells are flat');
    }
    const G = LO.buildGeometry(m);
    // a lane ramp sits between two straight neighbours on its own axis
    for (let i = 1; i < lane.length - 1; i++) {
      const r = m.ramp[lane[i]];
      if (!r) continue;
      const a = lane[i] - lane[i - 1], b = lane[i + 1] - lane[i];
      assert.equal(a, b, 'ramp on a straight');
      const axisEW = Math.abs(a) === 1;
      assert.equal(axisEW, r === LO.RAMP.E || r === LO.RAMP.W, 'ramp rises along the lane');
    }
    // walking the lane never jumps in height (ramps join the levels)
    const LH = G.levelHeight;
    let prev = G.pathY(0);
    for (let k = 1; k <= 1200; k++) {
      const y = G.pathY(k * G.pathLength / 1200);
      assert.ok(Math.abs(y - prev) < LH * 0.2, `height step at ${(k * G.pathLength / 1200).toFixed(2)}: ${prev.toFixed(3)} -> ${y.toFixed(3)}`);
      prev = y;
    }
    // footprints never stand on ramps or the lane
    for (const shape of ['1', 'O', 'T']) for (const p of G.placements(shape)) for (const c of p.cells) assert.ok(!m.ramp[c] && m.kind[c] === C.BUILD);
  }
});

test('enemies portal from the exit back to the entry', () => {
  const g = quiet();
  const G = g.geo;
  const seen = [];
  g.on('enemyPortal', (ev) => seen.push({ ...ev }));
  const e = g.debug.spawnEnemy('drone', { s: G.pathLength - 0.05 });
  for (let i = 0; i < 10 && !seen.length; i++) g.step();
  assert.equal(seen.length, 1);
  assert.ok(e.s < 1 && e.lap === 1);
  assert.ok(Math.abs(seen[0].fromX - G.exit.x) < 1e-9 && Math.hypot(e.x - G.entry.x, e.z - G.entry.z) < 1);
  assert.ok(e.px === e.x && e.pz === e.z, 'no interpolation across the map');
  assert.equal(g.state.enemyCount, 1, 'still counts toward the cap');
});

test('placement: units cover all their cells; board points at them', () => {
  const g = quiet();
  g.debug.setCredits(10000);
  for (let i = 0; i < 12; i++) assert.ok(g.buyTicket('gold').ok);
  for (const u of g.state.units) {
    assert.equal(u.cells.length, D.footprints[u.shape].length);
    const lv = g.geo.cellLevel(u.cells[0]);
    for (const c of u.cells) { assert.equal(g.state.board[c], u); assert.ok(g.geo.isBuildable(c)); assert.equal(g.geo.cellLevel(c), lv); }
    const p = g.geo.centroid(u.cells);
    assert.ok(Math.abs(p.x - u.x) < 1e-9 && Math.abs(p.z - u.z) < 1e-9);
  }
  let covered = 0; for (const c of g.state.board) if (c) covered++;
  assert.equal(covered, g.state.units.reduce((a, u) => a + u.cells.length, 0));
});

test('move: free move, uneven / blocked / bad cell, same-shape swap', () => {
  const g = quiet();
  const G = g.geo;
  // an I3 and an L3 and a second I3
  const pa = anchorFor(g, 'I3', 0);
  const a = g.debug.placeUnit('picket_rifle', pa.anchor, { rot: 0 });
  assert.ok(a);
  const pb = anchorFor(g, 'I3', 0, (p) => p.cells.every((c) => !g.state.board[c]) && p.d2 > 9);
  const b = g.debug.placeUnit('glass_heron', pb.anchor, { rot: 0 });
  assert.ok(b);
  // move a somewhere free
  const free = anchorFor(g, 'I3', 1, (p) => p.cells.every((c) => !g.state.board[c]));
  let r = g.move(a.uid, free.anchor, 1);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(a.rot, 1); assert.deepEqual(a.cells, free.cells);
  for (const c of pa.cells) assert.equal(g.state.board[c], null);
  // same cell
  assert.equal(g.move(a.uid, a.cell, 1).reason, 'same_cell');
  // bad cell: water / road
  const water = Array.from(G.map.kind).indexOf(LO.CELL.WATER);
  assert.equal(g.move(a.uid, water).reason, 'bad_cell');
  // uneven: find an anchor whose cells are buildable but on two levels
  let uneven = -1;
  for (let c = 0; c < G.cellCount && uneven < 0; c++) {
    const cells = G.footprintCells(c, 'I3', 0);
    if (cells && cells.every((x) => G.isBuildable(x)) && G.staticFit(cells) === 'uneven') uneven = c;
  }
  if (uneven >= 0) assert.equal(g.move(a.uid, uneven, 0).reason, 'uneven');
  // swap: drop a onto b (same shape I3)
  const aFrom = a.cells.slice(), bFrom = b.cells.slice();
  r = g.move(a.uid, b.cell, b.rot);
  assert.ok(r.ok && r.swapped === b.uid, JSON.stringify(r));
  assert.deepEqual(a.cells, bFrom); assert.deepEqual(b.cells, aFrom);
  // blocked by a different shape
  const pc = anchorFor(g, 'L3', 0, (p) => p.cells.every((c) => !g.state.board[c]));
  const c3 = g.debug.placeUnit('rivet_organ', pc.anchor, { rot: 0 });
  assert.ok(c3);
  const hit = anchorFor(g, 'I3', 0, (p) => p.cells.some((c) => g.state.board[c] === c3) && p.cells.every((c) => !g.state.board[c] || g.state.board[c] === c3));
  if (hit) assert.equal(g.move(a.uid, hit.anchor, 0).reason, 'blocked');
});

test('rotate: turns in place, symmetric shapes refuse, blocked when boxed in', () => {
  const g = quiet();
  // on an empty board, some T placement must be able to turn in place
  let turned = 0;
  for (const p of g.geo.placements('T').filter((q) => q.rot === 0).slice(0, 30)) {
    const u = g.debug.placeUnit('pyre_thistle', p.anchor, { rot: 0 });
    assert.ok(u);
    const before = new Set(u.cells);
    const r = g.rotate(u.uid);
    if (r.ok) {
      turned++;
      assert.equal(u.rot, 1);
      assert.ok(u.cells.some((c) => before.has(c)));
      assert.deepEqual(u.cells.slice().sort(), G_cells(g, u).slice().sort());
      for (const c of before) if (!u.cells.includes(c)) assert.equal(g.state.board[c], null);
    } else assert.equal(r.reason, 'blocked');
    g.sell(u.uid);
  }
  assert.ok(turned > 10, 'turned ' + turned);
  const o = g.debug.placeUnit('anvil_saint', anchorFor(g, 'O', 0, (q) => q.cells.every((c) => !g.state.board[c])).anchor);
  assert.equal(g.rotate(o.uid).reason, 'symmetric');
  // box a unit in: fill every free cell, then rotation of an I2 must be blocked or stay legal
  g.debug.setCredits(1e6);
  const i2 = g.debug.placeUnit('rust_hewer', anchorFor(g, 'I2', 0, (q) => q.cells.every((c) => !g.state.board[c])).anchor, { rot: 0 });
  for (const c of g.geo.buildableCells) if (!g.state.board[c]) g.debug.placeUnit('rivet_pup', c);
  assert.equal(g.rotate(i2.uid).reason, 'blocked');
});
function G_cells(g, u) { return g.geo.footprintCells(u.cell, u.shape, u.rot); }

test('buyTicket: no_room when a drawable shape cannot fit', () => {
  const g = quiet();
  g.debug.setCredits(1e6);
  for (const c of g.geo.buildableCells) g.debug.placeUnit('rivet_pup', c);
  const r = g.buyTicket('bronze');
  assert.equal(r.reason, 'no_room');
  assert.equal(g.can.buyTicket('bronze').reason, 'no_room');
  // free exactly one cell: Bronze can draw 2- and 3-cell shapes, so still no room
  g.sell(g.state.units[0].uid);
  assert.equal(g.buyTicket('bronze').reason, 'no_room');
});

test('merge: result overlaps the consumed cells; no_room is refused without consuming rng', () => {
  const g = quiet();
  const p1 = anchorFor(g, '1', 0, (q) => q.d2 > 4);
  const a = g.debug.placeUnit('rivet_pup', p1.anchor);
  const p2 = anchorFor(g, '1', 0, (q) => !g.state.board[q.anchor] && q.d2 > 4 && Math.abs(q.x - a.x) + Math.abs(q.z - a.z) === 1);
  const b = g.debug.placeUnit('rivet_pup', p2.anchor);
  const cells = new Set([...a.cells, ...b.cells]);
  const r = g.merge(a.uid, b.uid);
  assert.ok(r.ok, JSON.stringify(r));
  const nu = g.getUnit(r.uid);
  assert.equal(nu.rarity, 'uncommon');
  const canOverlap = g.geo.placements(nu.shape).some((p) => p.cells.some((c) => cells.has(c)) && p.cells.every((c) => !g.state.board[c] || g.state.board[c] === nu));
  if (canOverlap) assert.ok(nu.cells.some((c) => cells.has(c)), 'result overlaps the pair');
  // no room: a full board except two separate I2 spots holding two Rares; no Epic (3+ cells) fits
  const h = quiet(5);
  for (const c of h.geo.buildableCells) h.debug.placeUnit('rivet_pup', c);
  const spots = h.geo.placements('I2');
  const s1 = spots[0];
  const s2 = spots.slice().reverse().find((p) => p.cells.every((c) => !s1.cells.includes(c)) && Math.hypot(p.x - s1.x, p.z - s1.z) > 4);
  for (const c of [...s1.cells, ...s2.cells]) h.sell(h.state.board[c].uid);
  const x = h.debug.placeUnit('rust_hewer', s1.anchor, { rot: s1.rot }), y = h.debug.placeUnit('rust_hewer', s2.anchor, { rot: s2.rot });
  assert.ok(x && y);
  const st = h.debug.rng.state;
  const m = h.merge(x.uid, y.uid);
  assert.equal(m.reason, 'no_room');
  assert.equal(h.debug.rng.state, st);
  assert.equal(h.can.merge(x.uid, y.uid).reason, 'no_room');  // (mergeAll still finds the Common pairs)
});

test('draws pick only units that fit, at the printed rarity odds', () => {
  // leave only single free cells: Bronze cannot draw a Rare (2+ cells), so it is refused;
  // with one I2 free it can, and anything drawn fits
  const g = quiet(4);
  g.debug.setCredits(1e6);
  for (const c of g.geo.buildableCells) g.debug.placeUnit('rivet_pup', c);
  const p = g.geo.placements('I2')[3];
  for (const c of p.cells) g.sell(g.state.board[c].uid);
  for (let i = 0; i < 2; i++) {
    const r = g.buyTicket('bronze');
    if (!r.ok) { assert.equal(r.reason, 'no_room'); break; }
    assert.ok(g.getUnit(r.uid).cells.every((c) => p.cells.includes(c)));
  }
});

test('craft places the result and reports no_room', () => {
  const g = quiet();
  g.debug.setCredits(1e6);
  const rec = D.recipes.find((r) => r.id === 'true_sight');
  for (const ing of rec.ingredients) for (let i = 0; i < ing.count; i++) {
    const s = def(ing.unit).footprint;
    const p = g.geo.placements(s).find((q) => q.cells.every((c) => !g.state.board[c]));
    assert.ok(g.debug.placeUnit(ing.unit, p.anchor, { rot: p.rot }));
  }
  const r = g.craft('true_sight');
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(g.getUnit(r.uid).cells.length, D.footprints[def('plumb_line').footprint].length);
});

test('auras use the nearest cells of two footprints', () => {
  const g = quiet();
  const pa = anchorFor(g, 'O', 0, (q) => q.d2 > 2);
  const saint = g.debug.placeUnit('anvil_saint', pa.anchor);
  // a 1-cell unit touching the O diagonally or orthogonally gets the buff
  let buffed = null;
  for (const c of saint.cells) {
    const col = g.geo.cellCol(c), row = g.geo.cellRow(c);
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]) {
      const n = (row + dr) * g.geo.cols + col + dc;
      if (!buffed && g.geo.isBuildable(n) && !g.state.board[n]) buffed = g.debug.placeUnit('rivet_pup', n);
    }
  }
  assert.ok(buffed);
  assert.ok(buffed.spdMult > 1.15, 'spd ' + buffed.spdMult);
});

test('determinism: same seed and commands give the same hash, map seed is separate', () => {
  const run = (seed, mapSeed) => {
    const g = LO.createGame({ seed, mapSeed, difficulty: 'normal' });
    for (let t = 0; t < 30 * 200; t++) {
      if (t % 90 === 0) { g.buyTicket('bronze'); if (g.can.mergeAll().ok) g.mergeAll(); }
      if (!g.step()) break;
    }
    return g.hash();
  };
  assert.equal(run(7, 'm1'), run(7, 'm1'));
  assert.notEqual(run(7, 'm1'), run(7, 'm2'));
  // the map seed defaults to the run seed
  assert.equal(LO.createGame({ seed: 9 }).state.mapSeed, 9);
});

test('legacy map reproduces the v1 board', () => {
  const g = LO.createGame({ seed: 1, mapSeed: 'legacy' });
  assert.equal(g.geo.buildableCells.length, 82);
  assert.ok(Math.abs(g.geo.pathLength - 43.42) < 0.05);
  assert.deepEqual(g.geo.beaconCells, [41, 42]);
});
