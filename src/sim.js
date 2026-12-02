/*
 * Long Odds - simulation. No DOM, no canvas, no audio, no Math.random / Date / performance.
 * Load order: rng.js, data.js, mapgen.js, sim.js. Everything hangs off globalThis.LO.
 *
 * =====================================================================================
 * API REFERENCE  (read this instead of the code)
 * =====================================================================================
 *
 * World: one cell = 1 unit, x to the right (east), z down the screen (south). The sim is 2-D;
 * heights (cube levels, ramps) are for rendering only.
 * Every game has its own map (mapgen.js): a lattice of cols x rows cells centred on the origin,
 * indexed row * cols + col: an island of cube pillars and ramps with an open lane from the west
 * shore (entry, s = 0) to the east shore (exit, s = pathLength). An enemy that reaches the exit
 * portals back to the entry and keeps walking (it never leaves; the overrun cap still counts it).
 * The legacy board is a closed loop instead (open: false).
 *
 * ---- Geometry: game.geo (per game; LO.buildGeometry(map) builds one) ----------------
 *   map, mapSeed, legacy, open        the source map (LO.createMap), its seed, open lane or loop
 *   cols, rows, cellCount, cellSize (1), gridMinX, gridMinZ, levelHeight (render only)
 *   pathLength                       lane length in cells (41-46 on generated maps)
 *   trackWidth                       visual road width
 *   pathPoint(s, out?) -> {x, z}     world point at path distance s (arc-length table; clamped
 *                                    to [0, pathLength] on the open lane, wraps on the loop)
 *   pathTangent(s, out?) -> {x, z}   unit direction of travel at s
 *   pathY(s) -> y                    ground height under the lane at s (render only)
 *   wrap(s) -> s in [0, pathLength)  closestS(x, z) -> s   path distance of the closest road point
 *   cellCenter(cell, out?) -> {x, z}, cellAt(x, z) -> cell or -1, cellCol(cell), cellRow(cell)
 *   isBuildable(cell), cellKind(cell) (LO.CELL), cellLevel(cell) (cube height in levels; a ramp's
 *   low end; 0 water), isRoad(cell), isWater(cell), isRamp(cell), rampAt(cell) (LO.RAMP side the
 *   ramp rises toward, 0 flat), heightAt(x, z) -> world y of the ground, ramps included (render)
 *   laneCells                        lane cells in travel order (empty on the legacy loop)
 *   entry (= gate) / exit {s, x, z, tx, tz, y}   lane ends (the same point on the loop)
 *   buildableCells, beaconCells [a, b], beaconCenter {x, z}, nearOrder (buildable, nearest Beacon first)
 *   footprintCells(anchor, shape, rot) -> [cell] | null   (null = off the lattice)
 *   staticFit(cells) -> '' (fits) | 'bad_cell' | 'uneven'   all buildable and on one level?
 *   centroid(cells, out?) -> {x, z}
 *   placements(shape) -> [{ anchor, rot, cells, x, z, d2 }]  every statically legal placement,
 *                                    nearest the Beacon first (cached; do not mutate)
 *   bucketCount, bucketLength, bucketsFor(x, z, range) -> Int16Array (cached), rangeBuckets(range)
 *
 * ---- Footprints ------------------------------------------------------------------------
 *   Each unit def has a footprint (data.footprints key). A placed unit covers unit.cells: the shape
 *   turned unit.rot quarter turns with its first cell (LO.shapeOffsets) on unit.cell (the anchor).
 *   All cells must be buildable, free and on one terrace level. unit.x/z is the centroid; range
 *   is measured from there. Auras use the smallest Chebyshev distance between any two cells.
 *   Draws (tickets, merges) roll the rarity at the printed odds, then pick uniformly among that
 *   rarity's units whose shape fits; a draw is refused with 'no_room' when some rarity it can
 *   roll has no unit that fits (rng untouched).
 *
 * ---- Other statics ------------------------------------------------------------------
 *   LO.createGame({ seed, difficulty, mapSeed?, map?, geo? }) -> game
 *       seed: number|string (default 1); difficulty 'easy'|'normal'|'hard' (default normal);
 *       map: mapSeed (default: seed; 'legacy' = the v1 12 x 7 board), or a map object, or a
 *       prebuilt geometry (geo) to share between games. The map never draws from the game rng.
 *   LO.buildGeometry(map) -> geo                    see above
 *   LO.validateData(data) -> [problem strings]     [] when the data matches the schema
 *   LO.damageMult(damageType, armorType) -> number the 3x3 matrix
 *   LO.rankForKills(kills) -> rank index           LO.data.ranks[i].id is the letter
 *   LO.unitBaseDps(unitDef) -> number              damage * attackSpeed * targets * crit EV (no effects)
 *
 * ---- Game object ---------------------------------------------------------------------
 *   game.state     the live readable state (see STATE). Never mutate it from outside.
 *   game.data, game.geo (this game's geometry), game.dt (1/30)
 *   game.step()    advance exactly one tick (1/30 s). Returns false when the run is not
 *                  active (phase 'over' or 'victory'), true otherwise.
 *   game.on(name, fn) -> unsubscribe function.  game.off(name, fn).
 *   game.hash() -> uint32 hash of the whole deterministic state (same seed + map + commands
 *                  + steps => same hash).
 *
 * COMMANDS - all return { ok: true, ... } or { ok: false, reason }. They never throw.
 *   buyTicket(tierId)            -> { ok, uid, def, rarity, cell }   tierId 'bronze'|'silver'|'gold';
 *                                    placed nearest the Beacon (the UI then auto-places it);
 *                                    no_room adds { rarity, shape } (smallest shape of that rarity)
 *   move(uid, cell, rot?)        -> { ok, swapped: uid|0 }   cell = new anchor, rot default = as is.
 *                                    Free. Dropping onto exactly one unit of the same shape swaps
 *                                    the two placements; any other occupant -> 'blocked'
 *   rotate(uid)                  -> { ok, cell, rot }   quarter turn clockwise in place (the free
 *                                    placement overlapping its cells that keeps its centre closest)
 *   merge(uid, partnerUid?)      -> { ok, uid, def, rarity, cell }   partner auto-picked (lowest rank);
 *                                    the result goes where it overlaps the pair, else nearest
 *   mergeAll()                   -> { ok, merges, results: [uid], skipped }   one pass over current
 *                                    pairs; skips units that are ingredients of pinned recipes and
 *                                    pairs whose result has no room (skipped); when a group is odd
 *                                    the highest-rank copy is left alone
 *   craft(recipeId)              -> { ok, uid, def, rarity, cell, firstTime }
 *                                    consumes the lowest-rank qualifying copies; the result lands
 *                                    over the consumed cells when it can (first ingredient first)
 *   pinRecipe(recipeId)          -> { ok, pinned: [ids] }   max data.tuning.maxPins (3)
 *   unpinRecipe(recipeId)        -> { ok, pinned }
 *   sell(uid)                    -> { ok, refund }
 *   upgrade(factionId)           -> { ok, level, cost }     Flux cost = base + perLevel * level
 *   upgradeBeacon()              -> { ok, level, cost }
 *   exchange()                   -> { ok, credits, flux }   60 credits -> 1 Flux
 *   sendNextWave()               -> { ok, wave, bonus }     bonus = whole seconds skipped
 *   startEndless()               -> { ok, wave }            only in phase 'victory'
 *   Failure reasons: 'not_running', 'unknown_ticket', 'insufficient_credits', 'no_room',
 *   'unknown_unit', 'bad_cell', 'bad_rot', 'uneven', 'blocked', 'same_cell', 'symmetric',
 *   'not_mergeable', 'no_partner', 'bad_partner', 'nothing_to_merge', 'unknown_recipe',
 *   'missing_ingredients', 'already_pinned', 'pin_limit', 'not_pinned', 'unknown_faction',
 *   'insufficient_flux', 'no_next_wave', 'not_victory'.
 *
 * QUERIES
 *   game.can.<command>(...same args)  dry run: same { ok, reason } as the command, no effect
 *                                     (can.buyTicket, can.move, can.rotate, can.merge, can.craft, can.sell,
 *                                      can.upgrade, can.upgradeBeacon, can.exchange,
 *                                      can.sendNextWave, can.pinRecipe, can.mergeAll, can.startEndless)
 *   getUnit(uid) -> unit | null      unitAt(cell) -> unit | null (any covered cell)
 *   suggestPlacement(uid, allowSwap?) -> { anchor, rot, cells, x, z, score, swap } | null
 *       best free spot: attackers reach the most road, support units touch the most units, both
 *       prefer tight fits (data.tuning.placementPack); allowSwap also offers a weaker same-shape
 *       unit's spot (move() then swaps). The UI's auto-placement uses it.
 *   placementScores(uid) -> [{ anchor, rot, cells, x, z, score }]  all static spots, best first
 *   placementFor(uid, cell, rot?) -> placement | null      findPlacement(shape) -> first free spot
 *   unitStats(uid) -> { uid, def, name, rarity, faction, damageType, damage (per hit, with all
 *       multipliers), attackSpeed, range, targets, dps, dmgMult, spdMult, rank, rankName,
 *       kills, nextRankKills (null at max), damageDealt, sellValue, pinnedIngredient } | null
 *   availableMerges() -> [{ def, rarity, count, pairs, uids: [uid], pinned }]  (count >= 2)
 *   craftableRecipes() -> [recipeId]
 *   recipeStatus(recipeId) -> { id, result, craftable, pinned, crafted (this run),
 *       ingredients: [{ unit, count, minRank, have (any rank), qualified (meets floor) }] } | null
 *   isPinnedIngredient(defId) -> bool  (draw the pin badge on these units)
 *   activeSets() -> [{ key, id, name, type, def }]   def only for 'sameUnit' sets
 *   setProgress() -> [{ id, name, type, active, have, need, detail }]
 *       sameUnit: have = best copy count, detail = { def }
 *       factions: have = smallest faction count, detail = { counts: { factionId: n } }
 *       unitCount: have = units on board; squad: have = members present,
 *       detail = { present: [ids], missing: [ids] }
 *   nextWavePreview() -> { wave, groups: [{ kind, armor, count }], boss: { armor, hp } | null,
 *       baseHp, total } | null      count is enemies (double-count kinds already doubled);
 *       boss.hp is the boss's max HP (wave row boss.hp multiplier, else the boss kind's hp)
 *   upgradeCost(factionId), beaconCost(), beaconDps(), ticketCost(tierId)
 *   getStats() -> state.stats plus { bestUnit: { uid, def, damage } | null, wave }
 *   debug.*  test / bot / perf hooks, not for normal play:
 *       spawnEnemy(kind, { s, hp, wave, armor, speedMult }) -> enemy
 *       placeUnit(defId, cell, { kills }) -> unit | null   (no cost; kills sets rank)
 *       setKills(uid, kills), setCredits(n), setFlux(n), killEnemy(enemyId)
 *       rollTicket(tierId) -> unit def id (consumes rng, places nothing)
 *       startWave(n)  start wave n immediately (next scheduled one follows 35 s later)
 *       setNoLose(bool), setWavesPaused(bool), setBeaconPaused(bool), clearEnemies()
 *       rng   the game's rng object (bots must NOT draw from it in normal play)
 *
 * EVENTS  game.on(name, fn). Payloads marked (reused) are one object mutated per emit:
 *   copy fields if you keep them. All positions are world x/z.
 *   unitDrawn  { uid, def, rarity, ticket, cell, rot, cells, x, z }
 *   unitMoved  { uid, def, fromCell, toCell, fromRot, rot, fromCells, cells, fromX, fromZ, x, z,
 *                swapped, rotated }  one per moved unit
 *   merged     { uid, def, rarity, cell, rot, cells, x, z, from: [{ uid, def, cell, rot, cells, x, z }] }
 *   crafted    { uid, def, rarity, recipe, cell, rot, cells, x, z, firstTime, from: [...] }
 *   sold       { uid, def, rarity, cell, rot, cells, x, z, refund }
 *   shot       (reused) { uid, def, dtype, projId (0 = instant), fromX, fromZ, toX, toZ,
 *                         targetId, crit, instant, aim }
 *   hit        (reused) { enemyId, enemyKind, x, z, amount, dtype, crit, kind (0 primary,
 *                         1 splash, 2 chain), fromX, fromZ, uid, def, isBoss, killed }
 *              hit is emitted before the damage lands (killed = this hit is lethal). Damage over
 *              time (unit burns, Beacon burn) emits no hit events; it can still emit kill.
 *   kill       (reused) { enemyId, kind, x, z, uid (0 = Beacon), def ('' = Beacon), reward,
 *                         isBoss, wave }
 *   enemySpawn (reused) { enemyId, kind, armor, x, z, wave, isBoss, hp }
 *   enemyPortal (reused) { enemyId, kind, isBoss, fromX, fromZ (the exit), x, z (now at the
 *                         entry), lap }   open lanes only
 *   bossSpawn  { enemyId, x, z, wave, armor, timer, hp }
 *   bossKilled { enemyId, x, z, wave, uid, credits, flux }
 *   beaconPulse { x, z, level, dps, enemies }
 *   waveStart  { wave, early, bonus, stipend, boss, endless, enemies }
 *   rankUp     { uid, def, rank, rankName, kills, x, z }
 *   setChanged { active: [keys], added: [keys], removed: [keys] }   keys 'setId' or 'setId:defId'
 *   upgraded   { target: factionId | 'beacon', level, cost }
 *   exchanged  { credits, flux }
 *   pinChanged { pinned: [recipeIds] }
 *   gameOver   { reason: 'overrun' | 'boss', wave, endless, enemies, stats }
 *   victory    { wave, stats }
 *   endlessStart { wave }
 *
 * STATE  (game.state)
 *   seed, mapSeed, difficulty, cap (overrun cap), tick, time (s), dt
 *   phase: 'playing' | 'victory' (frozen, waiting for startEndless) | 'endless' | 'over'
 *   result: null | { reason: 'overrun'|'boss'|'victory', wave, endless }
 *   economy: { credits, flux, factionLevels: { factionId: n }, beaconLevel }
 *   wave: { current (0 before wave 1), total (40), nextIn (s until the next wave, 0 if none),
 *           hasNext, endless (bool), cadence (35) }
 *   beacon: { x, z, level, dps (current), pulseIn (s), interval }
 *   enemyCount  living enemies (compare to cap for the meter)
 *   units: [unit]        units on the board (creation order)
 *   board: Array(cellCount)  unit | null per cell (every cell a footprint covers)
 *   enemies: [enemy]     living enemies (dead ones are removed at the end of each tick)
 *   projectiles: [proj]  live projectiles
 *   bosses: [enemy]      living bosses
 *   pinned: [recipeId]
 *   activeSets: [{ key, id, name, type, def }]
 *   mods: { enemySlow }  global modifiers from sets
 *   stats: { kills, bossKills, killsByKind {kind:n}, killsByUnit {def:n}, damageByUnit {def:n},
 *            beaconDamage, ticketsBought {tier:n}, drawsByRarity {rarity:n}, merges,
 *            recipesCrafted {recipeId:n}, unitsSold, creditsEarned, creditsSpent, fluxEarned,
 *            earlyWaves, peakEnemies }
 *
 *   unit: { uid, def (id), spec (the data object), name, rarity, faction, dtype, shape, cell (anchor),
 *           rot, cells, x, z (centroid),
 *           rank (index), rankName, kills, damageDealt, cd (s until ready), aim (yaw radians =
 *           atan2(dx, dz) toward the last target; 0 faces +z), lastShotTick, targetId,
 *           dmgMult, spdMult, range (effective), burnMult, critAdd, bornTick }
 *   enemy: { id, kind, armor, isBoss, wave, hp, maxHp, s, prevS, x, z, px, pz (previous tick,
 *            interpolate px->x), dist (total travelled), lap, speed (base), slow, slowT,
 *            stunT, mark, markT, shred, shredT, burnT (unit burn s left), beaconBurnT,
 *            bossTimeLeft (s, bosses only), hitTick (tick of the last hit: flash), alive }
 *           (fields bucket, bIdx, mk, burnSrc, ... are internal - do not read them)
 *   proj:  { id, x, z, px, pz, tx, tz, dtype, def, uid, crit, targetId }
 *
 * Targeting: 'first' picks the in-range enemy with the largest dist (travelled furthest), except
 * that enemy kinds with focus: true (the boss) are always picked first when in range.
 *
 * Determinism: all randomness comes from the game's seeded rng (crits, stuns, ticket
 * draws, merge results, spawn order). Listeners must not call commands re-entrantly from
 * inside high-frequency events (shot / hit / kill); queue them and call after step().
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};

  // =====================================================================================
  // Geometry
  // =====================================================================================
  function buildGeometry(map) {
    const tuning = LO.data.tuning, C = LO.CELL;
    const cols = map.cols, rows = map.rows, cellCount = cols * rows;
    const gx0 = map.gridMinX, gz0 = map.gridMinZ;
    const kind = map.kind, level = map.level;

    // ---- road: uniform arc-length table ----
    // Generated maps have an open lane (entry at s = 0, exit at s = L; enemies that reach the exit
    // portal back to the entry). The legacy board is a closed loop.
    const open = !!map.open;
    const src = map.road, m = src.length / 2, segs = open ? m - 1 : m;
    const cum = new Float64Array(segs + 1);
    for (let i = 0; i < segs; i++) { const j = (i + 1) % m; cum[i + 1] = cum[i] + Math.hypot(src[j * 2] - src[i * 2], src[j * 2 + 1] - src[i * 2 + 1]); }
    const L = cum[segs];
    const n = Math.max(64, Math.round(L / 0.05)), ds = L / n;
    const px = new Float64Array(n + 1), pz = new Float64Array(n + 1);
    for (let i = 0, k = 0; i <= n; i++) {
      if (i === n && !open) break;
      const s = i * ds;
      while (k < segs - 1 && cum[k + 1] < s) k++;
      const j = (k + 1) % m, seg = cum[k + 1] - cum[k] || 1, t = Math.min(1, (s - cum[k]) / seg);
      px[i] = src[k * 2] + (src[j * 2] - src[k * 2]) * t;
      pz[i] = src[k * 2 + 1] + (src[j * 2 + 1] - src[k * 2 + 1]) * t;
    }
    if (!open) { px[n] = px[0]; pz[n] = pz[0]; }
    const tx = new Float64Array(n + 1), tz = new Float64Array(n + 1);
    for (let i = 0; i <= n; i++) {
      if (i === n && !open) break;
      const a = open ? Math.max(0, i - 1) : (i - 1 + n) % n, b = open ? Math.min(n, i + 1) : (i + 1) % n;
      const dx = px[b] - px[a], dz = pz[b] - pz[a], l = Math.hypot(dx, dz) || 1;
      tx[i] = dx / l; tz[i] = dz / l;
    }
    if (!open) { tx[n] = tx[0]; tz[n] = tz[0]; }

    // wrap: any s onto [0, L) (an enemy past the exit continues from the entry)
    function wrap(s) { s = s % L; return s < 0 ? s + L : s; }
    // on the open lane s is clamped to [entry, exit]; on the loop it wraps
    const onPath = open ? (s) => (s < 0 ? 0 : s > L ? L : s) : wrap;
    function pathPoint(s, out) {
      out = out || { x: 0, z: 0 };
      s = onPath(s);
      const f = s / ds;
      let i = f | 0; if (i >= n) i = n - 1;
      const t = f - i;
      out.x = px[i] + (px[i + 1] - px[i]) * t; out.z = pz[i] + (pz[i + 1] - pz[i]) * t;
      return out;
    }
    function pathTangent(s, out) {
      out = out || { x: 0, z: 0 };
      s = onPath(s);
      const f = s / ds;
      let i = f | 0; if (i >= n) i = n - 1;
      const t = f - i;
      const x = tx[i] + (tx[i + 1] - tx[i]) * t, z = tz[i] + (tz[i + 1] - tz[i]) * t, l = Math.hypot(x, z) || 1;
      out.x = x / l; out.z = z / l;
      return out;
    }
    const tmp = { x: 0, z: 0 };
    function closestS(x, z) {
      let best = 0, bd = Infinity;
      for (let i = 0, last = open ? n : n - 1; i <= last; i++) {
        const d = (px[i] - x) * (px[i] - x) + (pz[i] - z) * (pz[i] - z);
        if (d < bd) { bd = d; best = i * ds; }
      }
      let step = ds;
      for (let k = 0; k < 12; k++) {
        step *= 0.5;
        for (const c of [best - step, best + step]) {
          pathPoint(c, tmp);
          const d = (tmp.x - x) * (tmp.x - x) + (tmp.z - z) * (tmp.z - z);
          if (d < bd) { bd = d; best = onPath(c); }
        }
      }
      return best;
    }

    // ---- cells ----
    function cellCol(c) { return c % cols; }
    function cellRow(c) { return (c / cols) | 0; }
    function cellCenter(c, out) {
      out = out || { x: 0, z: 0 };
      out.x = gx0 + (c % cols) + 0.5;
      out.z = gz0 + ((c / cols) | 0) + 0.5;
      return out;
    }
    function cellAt(x, z) {
      const col = Math.floor(x - gx0), row = Math.floor(z - gz0);
      if (!(col >= 0 && col < cols && row >= 0 && row < rows)) return -1;
      return row * cols + col;
    }
    const valid = (c) => Number.isInteger(c) && c >= 0 && c < cellCount;
    function isBuildable(c) { return valid(c) && kind[c] === C.BUILD; }
    function cellKind(c) { return valid(c) ? kind[c] : C.WATER; }
    function cellLevel(c) { return valid(c) ? level[c] : 0; }
    function isRoad(c) { return valid(c) && kind[c] === C.ROAD; }
    function isWater(c) { return !valid(c) || kind[c] === C.WATER; }
    const ramp = map.ramp || new Uint8Array(cellCount);
    function isRamp(c) { return valid(c) && ramp[c] > 0; }
    const LH = (LO.data.terrain && LO.data.terrain.levelHeight) || 0;
    // World y of the ground at (x, z): the cube top, or along a ramp from its low end (level) to
    // one level higher on the side it rises toward (LO.RAMP: 1 N, 2 E, 3 S, 4 W).
    function heightAt(x, z) {
      const c = cellAt(x, z);
      if (c < 0 || kind[c] === C.WATER) return -LH * 0.6;
      let h = level[c];
      const r = ramp[c];
      if (r) {
        const fx = x - gx0 - (c % cols), fz = z - gz0 - ((c / cols) | 0);
        const t = r === 1 ? 1 - fz : r === 2 ? fx : r === 3 ? fz : 1 - fx;
        h += t < 0 ? 0 : t > 1 ? 1 : t;
      }
      return h * LH;
    }
    // Ground height under the lane at path distance s (the lane ends sit half a cell past the
    // last lattice cells, so the point is pulled back inside before the lookup).
    const yTmp = { x: 0, z: 0 };
    function pathY(s) {
      pathPoint(s, yTmp);
      const x = Math.min(gx0 + cols - 1e-6, Math.max(gx0, yTmp.x)), z = Math.min(gz0 + rows - 1e-6, Math.max(gz0, yTmp.z));
      return heightAt(x, z);
    }
    const buildableCells = [];
    for (let i = 0; i < cellCount; i++) if (kind[i] === C.BUILD) buildableCells.push(i);
    const beaconCells = map.beaconCells.slice();
    const beaconCenter = { x: 0, z: 0 };
    for (const b of beaconCells) { const p = cellCenter(b); beaconCenter.x += p.x / beaconCells.length; beaconCenter.z += p.z / beaconCells.length; }
    const d2b = (x, z) => (x - beaconCenter.x) ** 2 + (z - beaconCenter.z) ** 2;
    const nearOrder = buildableCells.slice().sort((a, c) => {
      const pa = cellCenter(a), pc = cellCenter(c);
      return d2b(pa.x, pa.z) - d2b(pc.x, pc.z) || a - c;
    });

    // ---- footprints ----
    // Cells covered by `shape` turned `rot` quarter turns with its first cell on `anchor`;
    // null when any cell falls off the lattice.
    function footprintCells(anchor, shape, rot) {
      const off = LO.shapeOffsets(shape, rot);
      if (!off || !valid(anchor)) return null;
      const c0 = anchor % cols, r0 = (anchor / cols) | 0;
      const out = new Array(off.length);
      for (let i = 0; i < off.length; i++) {
        const cc = c0 + off[i][0], rr = r0 + off[i][1];
        if (cc < 0 || rr < 0 || cc >= cols || rr >= rows) return null;
        out[i] = rr * cols + cc;
      }
      return out;
    }
    // '' when every cell is buildable and on one terrace level, else 'bad_cell' / 'uneven'.
    function staticFit(cells) {
      if (!cells || !cells.length) return 'bad_cell';
      let lv = -1;
      for (const c of cells) {
        if (!isBuildable(c)) return 'bad_cell';
        if (lv < 0) lv = level[c]; else if (level[c] !== lv) return 'uneven';
      }
      return '';
    }
    function centroid(cells, out) {
      out = out || { x: 0, z: 0 };
      let x = 0, z = 0;
      for (const c of cells) { x += gx0 + (c % cols) + 0.5; z += gz0 + ((c / cols) | 0) + 0.5; }
      out.x = x / cells.length; out.z = z / cells.length;
      return out;
    }
    // Every statically legal placement of a shape, nearest to the Beacon first.
    const placeCache = new Map();
    function placements(shape) {
      let list = placeCache.get(shape);
      if (list) return list;
      list = [];
      const rots = LO.shapeRotations(shape);
      for (let a = 0; a < cellCount; a++) {
        for (const rot of rots) {
          const cells = footprintCells(a, shape, rot);
          if (!cells || staticFit(cells)) continue;
          const p = centroid(cells);
          list.push({ anchor: a, rot, cells, x: p.x, z: p.z, d2: d2b(p.x, p.z) });
        }
      }
      list.sort((p, q) => p.d2 - q.d2 || p.anchor - q.anchor || p.rot - q.rot);
      placeCache.set(shape, list);
      return list;
    }

    // ---- range buckets ----
    const NB = Math.max(8, Math.round(L / tuning.bucketLength));
    const BL = L / NB;
    const bucketCache = new Map();
    // Path buckets that can hold an enemy within `range` of (x, z) (cached).
    function bucketsFor(x, z, range) {
      const key = Math.round(x * 64) + ',' + Math.round(z * 64) + ',' + Math.round(range * 1000);
      let t = bucketCache.get(key);
      if (t) return t;
      const p = { x: 0, z: 0 };
      const lim = range + BL * 0.5, lim2 = lim * lim;
      const list = [];
      for (let bk = 0; bk < NB; bk++) {
        let hit = false;
        for (let k = 0; k <= 4 && !hit; k++) {
          pathPoint(bk * BL + k * BL / 4, p);
          if ((p.x - x) ** 2 + (p.z - z) ** 2 <= lim2) hit = true;
        }
        if (hit) list.push(bk);
      }
      t = Int16Array.from(list);
      if (bucketCache.size > 4096) bucketCache.clear();
      bucketCache.set(key, t);
      return t;
    }
    function rangeBuckets(range) {
      const t = new Array(cellCount), cc = { x: 0, z: 0 };
      for (let c = 0; c < cellCount; c++) { cellCenter(c, cc); t[c] = bucketsFor(cc.x, cc.z, range); }
      return t;
    }

    const gp = pathPoint(0), gt = pathTangent(0), xp = pathPoint(L), xt = pathTangent(L);
    const gate = { s: 0, x: gp.x, z: gp.z, tx: gt.x, tz: gt.z, y: pathY(0) };
    return {
      map, mapSeed: map.seed, legacy: !!map.legacy, open,
      cols, rows, cellCount, cellSize: 1, gridMinX: gx0, gridMinZ: gz0,
      pathLength: L, trackWidth: map.roadWidth || LO.data.board.trackWidth, levelHeight: LH,
      wrap, pathPoint, pathTangent, pathY, closestS, cellCenter, cellAt, cellCol, cellRow,
      isBuildable, cellKind, cellLevel, isRoad, isWater, isRamp, rampAt: (c) => (valid(c) ? ramp[c] : 0), heightAt,
      laneCells: map.laneCells ? Array.from(map.laneCells) : [],
      buildableCells, beaconCells, beaconCenter, nearOrder,
      footprintCells, staticFit, centroid, placements,
      gate, entry: gate,
      exit: open ? { s: L, x: xp.x, z: xp.z, tx: xt.x, tz: xt.z, y: pathY(L) } : gate,
      bucketCount: NB, bucketLength: BL, bucketsFor, rangeBuckets,
    };
  }

  // =====================================================================================
  // Static helpers
  // =====================================================================================
  function damageMult(dt, ar) {
    const m = LO.data.damageMatrix[dt];
    return m && typeof m[ar] === 'number' ? m[ar] : 1;
  }
  function rankForKills(kills) {
    const ranks = LO.data.ranks;
    let r = 0;
    for (let i = 0; i < ranks.length; i++) if (kills >= ranks[i].kills) r = i;
    return r;
  }
  function unitBaseDps(d) {
    const fx = d.effects || {};
    const targets = fx.multishot ? fx.multishot.count : 1;
    const crit = fx.crit ? 1 + fx.crit.chance * (fx.crit.mult - 1) : 1;
    return d.damage * d.attackSpeed * targets * crit;
  }

  const EFFECTS = ['splash', 'chain', 'slow', 'burn', 'shred', 'crit', 'multishot', 'execute', 'stun', 'aura', 'mark'];
  const MOD_STATS = ['damage', 'attackSpeed', 'range', 'burn', 'critChance', 'enemySlow'];
  const SET_TYPES = ['sameUnit', 'factions', 'unitCount', 'squad'];

  function validateData(data) {
    const errs = [];
    const err = (m) => errs.push(m);
    try {
      const rar = new Set((data.rarities || []).map(r => r.id));
      const fac = new Set((data.factions || []).map(f => f.id));
      const dts = new Set(data.damageTypes || []);
      const ars = new Set(data.armorTypes || []);
      const ranks = new Set((data.ranks || []).map(r => r.id));
      for (const dt of dts) for (const ar of ars) {
        if (!data.damageMatrix || !data.damageMatrix[dt] || typeof data.damageMatrix[dt][ar] !== 'number') err(`damageMatrix missing ${dt}/${ar}`);
      }
      for (const r of data.rarities) if (r.mergeInto && !rar.has(r.mergeInto)) err(`rarity ${r.id} mergeInto unknown ${r.mergeInto}`);
      const ids = new Set();
      for (const u of data.units) {
        const w = `unit ${u.id}`;
        if (!u.id || ids.has(u.id)) err(`${w}: missing or duplicate id`);
        ids.add(u.id);
        if (!u.name) err(`${w}: no name`);
        if (!rar.has(u.rarity)) err(`${w}: unknown rarity ${u.rarity}`);
        if (!fac.has(u.faction)) err(`${w}: unknown faction ${u.faction}`);
        if (!dts.has(u.damageType)) err(`${w}: unknown damageType ${u.damageType}`);
        for (const k of ['damage', 'attackSpeed', 'range', 'projectileSpeed']) {
          if (typeof u[k] !== 'number' || !(u[k] >= 0)) err(`${w}: bad ${k}`);
        }
        if (!(u.attackSpeed > 0)) err(`${w}: attackSpeed must be > 0`);
        if (u.targeting && !['first', 'strongest', 'weakest'].includes(u.targeting)) err(`${w}: bad targeting`);
        for (const k of Object.keys(u.effects || {})) if (!EFFECTS.includes(k)) err(`${w}: unknown effect ${k}`);
        const fx = u.effects || {};
        if (fx.multishot && !(fx.multishot.count >= 2)) err(`${w}: multishot.count must be >= 2`);
        if (fx.chain && !(fx.chain.bounces >= 1 && fx.chain.range > 0)) err(`${w}: bad chain`);
        if (fx.splash && !(fx.splash.radius > 0)) err(`${w}: bad splash`);
        if (fx.aura && !(fx.aura.radius >= 1)) err(`${w}: bad aura`);
      }
      // Every drawable rarity needs at least one drawable unit.
      for (const r of data.rarities) {
        if (r.recipeOnly) continue;
        const usedByTicket = data.tickets.some(t => t.odds[r.id] > 0);
        const usedByMerge = data.rarities.some(x => x.mergeInto === r.id);
        if ((usedByTicket || usedByMerge) && !data.units.some(u => u.rarity === r.id && !u.noTicket)) err(`rarity ${r.id} has no drawable units`);
      }
      for (const t of data.tickets) {
        if (!(t.cost > 0)) err(`ticket ${t.id}: bad cost`);
        for (const k of Object.keys(t.odds)) {
          if (!rar.has(k)) err(`ticket ${t.id}: unknown rarity ${k}`);
          else if (data.rarities.find(r => r.id === k).recipeOnly) err(`ticket ${t.id}: recipe-only rarity ${k}`);
        }
      }
      const recIds = new Set();
      for (const rc of data.recipes) {
        if (recIds.has(rc.id)) err(`recipe ${rc.id}: duplicate id`);
        recIds.add(rc.id);
        if (!ids.has(rc.result)) err(`recipe ${rc.id}: unknown result ${rc.result}`);
        if (!rc.ingredients || !rc.ingredients.length) err(`recipe ${rc.id}: no ingredients`);
        for (const ing of rc.ingredients || []) {
          if (!ids.has(ing.unit)) err(`recipe ${rc.id}: unknown ingredient ${ing.unit}`);
          if (!(ing.count >= 1)) err(`recipe ${rc.id}: bad count`);
          if (ing.minRank && !ranks.has(ing.minRank)) err(`recipe ${rc.id}: unknown rank ${ing.minRank}`);
        }
      }
      for (const s of data.sets) {
        if (!SET_TYPES.includes(s.type)) err(`set ${s.id}: unknown type ${s.type}`);
        if (s.type === 'squad') for (const u of s.units || []) if (!ids.has(u)) err(`set ${s.id}: unknown unit ${u}`);
        for (const m of s.bonus || []) {
          if (!MOD_STATS.includes(m.stat)) err(`set ${s.id}: unknown stat ${m.stat}`);
          if (typeof m.value !== 'number') err(`set ${s.id}: bad value`);
        }
      }
      const kinds = data.enemies.kinds;
      for (const k of Object.keys(kinds)) {
        if (kinds[k].armor !== null && !ars.has(kinds[k].armor)) err(`enemy ${k}: unknown armor`);
      }
      if (!Object.keys(kinds).some(k => kinds[k].boss)) err('no boss enemy kind');
      const tbl = data.waves.table;
      if (tbl.length < data.waves.total) err('wave table shorter than waves.total');
      tbl.forEach((row, i) => {
        for (const g of row.groups) if (!kinds[g[0]] || kinds[g[0]].boss) err(`wave ${i + 1}: bad kind ${g[0]}`);
        if (row.boss && !ars.has(row.boss.armor)) err(`wave ${i + 1}: bad boss armor`);
        if (row.boss && row.boss.hp !== undefined && !(row.boss.hp > 0)) err(`wave ${i + 1}: bad boss hp`);
      });
      // Footprints: every shape is a connected set of distinct cells; every unit has a known shape
      // whose size sits inside its rarity's band.
      const fps = data.footprints || {};
      for (const k of Object.keys(fps)) {
        const cells = fps[k];
        const keys = new Set((cells || []).map(p => p[0] + ',' + p[1]));
        if (!cells || !cells.length || keys.size !== cells.length) { err(`footprint ${k}: empty or duplicate cells`); continue; }
        const seen = new Set([cells[0][0] + ',' + cells[0][1]]), q = [cells[0]];
        while (q.length) {
          const [c, r] = q.pop();
          for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const kk = (c + dc) + ',' + (r + dr);
            if (keys.has(kk) && !seen.has(kk)) { seen.add(kk); q.push([c + dc, r + dr]); }
          }
        }
        if (seen.size !== keys.size) err(`footprint ${k}: not connected`);
      }
      const rarById = {}; for (const r of data.rarities) rarById[r.id] = r;
      for (const u of data.units) {
        const f = fps[u.footprint];
        if (!f) { err(`unit ${u.id}: unknown footprint ${u.footprint}`); continue; }
        const band = rarById[u.rarity] && rarById[u.rarity].cells;
        if (!band || f.length < band[0] || f.length > band[1]) err(`unit ${u.id}: footprint ${u.footprint} (${f.length} cells) outside the ${u.rarity} band`);
      }
    } catch (e) {
      err('validator crashed: ' + e.message);
    }
    return errs;
  }

  // =====================================================================================
  // Game
  // =====================================================================================
  const OK = Object.freeze({ ok: true });
  function fail(reason) { return { ok: false, reason }; }

  function createGame(opts) {
    opts = opts && typeof opts === 'object' ? opts : {};
    const data = LO.data, T = data.tuning;
    const E = data.economy, W = data.waves, B = data.beacon, U = data.upgrades;
    const DT = data.sim.dt;
    const diffId = Object.prototype.hasOwnProperty.call(data.difficulties, opts.difficulty) ? opts.difficulty : 'normal';
    const diff = data.difficulties[diffId];
    const seed = opts.seed === undefined ? 1 : opts.seed;
    const rng = LO.createRng(seed);
    // Map: opts.geo (a prebuilt geometry), else opts.map, else generated from opts.mapSeed
    // (default: the run seed). The map has its own rng stream, so it never moves gameplay rolls.
    const G = opts.geo && opts.geo.placements ? opts.geo
      : buildGeometry(opts.map || LO.createMap(opts.mapSeed === undefined ? seed : opts.mapSeed));
    const mapSeed = G.mapSeed;
    const L = G.pathLength, NB = G.bucketCount, BL = G.bucketLength;

    // ---- indexes ----
    const rarityIdx = {}; data.rarities.forEach((r, i) => { rarityIdx[r.id] = i; });
    const rarityById = {}; data.rarities.forEach(r => { rarityById[r.id] = r; });
    // power: damage multiplier per rarity (bigger footprints, fewer units on the board)
    const rarityPower = {}; data.rarities.forEach(r => { rarityPower[r.id] = typeof r.power === 'number' ? r.power : 1; });
    const defById = {}; data.units.forEach(d => { defById[d.id] = d; });
    const dtIdx = {}; data.damageTypes.forEach((t, i) => { dtIdx[t] = i; });
    const arIdx = {}; data.armorTypes.forEach((a, i) => { arIdx[a] = i; });
    const matrix = data.damageTypes.map(dt => data.armorTypes.map(ar => data.damageMatrix[dt][ar]));
    const drawPool = {};
    for (const r of data.rarities) drawPool[r.id] = r.recipeOnly ? [] : data.units.filter(u => u.rarity === r.id && !u.noTicket);
    const ticketById = {};
    for (const t of data.tickets) {
      ticketById[t.id] = { def: t, odds: Object.keys(t.odds).map(k => [k, t.odds[k]]) };
    }
    const recipeById = {}; data.recipes.forEach(r => { recipeById[r.id] = r; });
    const kinds = data.enemies.kinds;
    const bossKindId = Object.keys(kinds).find(k => kinds[k].boss);
    const ranks = data.ranks;
    const rankIdx = {}; ranks.forEach((r, i) => { rankIdx[r.id] = i; });
    const factionIds = data.factions.map(f => f.id);
    const TARGET_MODE = { first: 0, strongest: 1, weakest: 2 };
    const cadenceTicks = Math.round(W.cadence / DT);
    const pulseTicks = Math.max(1, Math.round(B.interval / DT));
    const EMPTY_FX = Object.freeze({});

    // ---- state ----
    const factionLevels = {}; factionIds.forEach(f => { factionLevels[f] = 0; });
    const zeroMap = (keys) => { const o = {}; keys.forEach(k => { o[k] = 0; }); return o; };
    const S = {
      seed, mapSeed, difficulty: diffId, cap: diff.cap, tick: 0, time: 0, dt: DT,
      phase: 'playing', result: null,
      economy: { credits: E.startCredits, flux: 0, factionLevels, beaconLevel: 0 },
      wave: { current: 0, total: W.total, nextIn: W.firstDelay, hasNext: true, endless: false, cadence: W.cadence },
      beacon: { x: G.beaconCenter.x, z: G.beaconCenter.z, level: 0, dps: 0, pulseIn: B.interval, interval: B.interval },
      enemyCount: 0,
      units: [], board: new Array(G.cellCount).fill(null),
      enemies: [], projectiles: [], bosses: [],
      pinned: [], activeSets: [], mods: { enemySlow: 0 },
      stats: {
        kills: 0, bossKills: 0,
        killsByKind: zeroMap(Object.keys(kinds)),
        killsByUnit: zeroMap(data.units.map(u => u.id)),
        damageByUnit: zeroMap(data.units.map(u => u.id)),
        beaconDamage: 0,
        ticketsBought: zeroMap(data.tickets.map(t => t.id)),
        drawsByRarity: zeroMap(data.rarities.map(r => r.id)),
        merges: 0, recipesCrafted: {}, unitsSold: 0,
        creditsEarned: 0, creditsSpent: 0, fluxEarned: 0, earlyWaves: 0, peakEnemies: 0,
      },
    };
    let nextWaveTick = Math.round(W.firstDelay / DT);
    let pulseTick = pulseTicks;
    let uidSeq = 0, eidSeq = 0, pidSeq = 0;
    let dirty = true;
    let victoryPending = false;
    let noLose = false, wavesPaused = false, beaconPaused = false;
    let stamp = 1;
    const unitById = new Map();
    const spawners = [];
    const pinnedDefs = new Set();
    let bestRemoved = null;

    const buckets = [];
    for (let i = 0; i < NB; i++) buckets.push([]);
    const enemyPool = [], projPool = [];
    const scratchA = [], scratchB = [], scratchShots = [];

    // ---- events ----
    const listeners = Object.create(null);
    function on(name, fn) {
      if (typeof fn !== 'function') return () => {};
      (listeners[name] || (listeners[name] = [])).push(fn);
      return () => off(name, fn);
    }
    function off(name, fn) {
      const a = listeners[name];
      if (!a) return;
      const i = a.indexOf(fn);
      if (i >= 0) a.splice(i, 1);
      if (!a.length) delete listeners[name];
    }
    function emit(name, p) {
      const a = listeners[name];
      if (!a) return;
      for (let i = 0; i < a.length; i++) a[i](p);
    }
    const shotEv = { uid: 0, def: '', dtype: '', projId: 0, fromX: 0, fromZ: 0, toX: 0, toZ: 0, targetId: 0, crit: false, instant: false, aim: 0 };
    const hitEv = { enemyId: 0, enemyKind: '', x: 0, z: 0, amount: 0, dtype: '', crit: false, kind: 0, fromX: 0, fromZ: 0, uid: 0, def: '', isBoss: false, killed: false };
    const killEv = { enemyId: 0, kind: '', x: 0, z: 0, uid: 0, def: '', reward: 0, isBoss: false, wave: 0 };
    const spawnEv = { enemyId: 0, kind: '', armor: '', x: 0, z: 0, wave: 0, isBoss: false, hp: 0 };
    const portalEv = { enemyId: 0, kind: '', isBoss: false, fromX: 0, fromZ: 0, x: 0, z: 0, lap: 0 };

    // ---- economy helpers ----
    function addCredits(n) { S.economy.credits += n; S.stats.creditsEarned += n; }
    function spendCredits(n) { S.economy.credits -= n; S.stats.creditsSpent += n; }
    function addFlux(n) { S.economy.flux += n; S.stats.fluxEarned += n; }
    function active() { return S.phase === 'playing' || S.phase === 'endless'; }
    function killReward(wave) {
      let r = 0;
      for (const [from, c] of E.killReward) if (wave >= from) r = c;
      return r;
    }
    function waveHp(w) {
      const ramp = data.enemies.earlyHp;
      const early = ramp && w >= 1 && w <= ramp.length ? ramp[w - 1] : 1;
      return data.enemies.hpBase * Math.pow(data.enemies.hpGrowth, w - 1) * early;
    }
    // A wave row may size its boss with boss.hp (multiplier on the wave baseline, replacing the
    // boss kind's hp); otherwise the kind's hp applies.
    function bossHp(w, row) {
      const k = kinds[bossKindId];
      const m = row && row.boss && typeof row.boss.hp === 'number' ? row.boss.hp : k.hp;
      return waveHp(w) * m * diff.hpMult;
    }
    function beaconDps() {
      return (B.dpsBase + B.dpsPerLevel * S.economy.beaconLevel) * Math.pow(B.dpsWaveGrowth, Math.max(0, S.wave.current - 1));
    }
    function upgradeCost(f) { return U.factionCostBase + U.factionCostPerLevel * (S.economy.factionLevels[f] || 0); }
    function beaconCost() { return U.beaconCostBase + U.beaconCostPerLevel * S.economy.beaconLevel; }

    // ---- buckets ----
    function bucketOf(s) { let b = (s / BL) | 0; if (b >= NB) b = NB - 1; if (b < 0) b = 0; return b; }
    function bucketInsert(e) {
      const b = bucketOf(e.s);
      const arr = buckets[b];
      e.bucket = b; e.bIdx = arr.length; arr.push(e);
    }
    function bucketRemove(e) {
      if (e.bucket < 0) return;
      const arr = buckets[e.bucket];
      const last = arr.pop();
      if (last !== e) { arr[e.bIdx] = last; last.bIdx = e.bIdx; }
      e.bucket = -1;
    }
    // Enemies within `radius` of (x, z); s is the path position near (x, z). Fills out, returns n.
    function queryNear(x, z, s, radius, out) {
      let n = 0;
      const r2 = radius * radius;
      const span = Math.ceil(radius * 1.6 / BL) + 1;
      if (span * 2 + 1 >= NB) {
        for (let b = 0; b < NB; b++) {
          const arr = buckets[b];
          for (let i = 0; i < arr.length; i++) {
            const e = arr[i];
            const dx = e.x - x, dz = e.z - z;
            if (dx * dx + dz * dz <= r2) out[n++] = e;
          }
        }
        return n;
      }
      const b0 = bucketOf(s);
      for (let k = -span; k <= span; k++) {
        let b = b0 + k;
        if (b < 0) { if (G.open) continue; b += NB; } else if (b >= NB) { if (G.open) continue; b -= NB; }
        const arr = buckets[b];
        for (let i = 0; i < arr.length; i++) {
          const e = arr[i];
          const dx = e.x - x, dz = e.z - z;
          if (dx * dx + dz * dz <= r2) out[n++] = e;
        }
      }
      return n;
    }

    // =====================================================================================
    // Enemies
    // =====================================================================================
    function newEnemy() {
      return {
        id: 0, kind: '', armor: '', ai: 0, isBoss: false, wave: 0, alive: false,
        hp: 0, maxHp: 0, s: 0, prevS: 0, x: 0, z: 0, px: 0, pz: 0, dist: 0, lap: 0,
        speed: 0, regen: 0, stunImmune: false, slowFactor: 1, focus: 0,
        slow: 0, slowT: 0, stunT: 0, mark: 0, markT: 0, shred: 0, shredT: 0,
        burnT: 0, burnDps: 0, burnSrc: null, burnSpread: 0,
        beaconBurnT: 0, beaconBurnDps: 0,
        bossDeadline: 0, bossTimeLeft: 0, hitTick: -1, bucket: -1, bIdx: 0, mk: 0,
      };
    }
    function spawnEnemy(kindId, wave, s, armorOverride, hpOverride, speedMult) {
      const k = kinds[kindId];
      if (!k) return null;
      const e = enemyPool.pop() || newEnemy();
      e.id = ++eidSeq; e.kind = kindId; e.alive = true; e.isBoss = !!k.boss; e.wave = wave;
      e.armor = armorOverride || k.armor || data.armorTypes[0];
      e.ai = arIdx[e.armor] | 0;
      e.maxHp = e.hp = hpOverride > 0 ? hpOverride : waveHp(wave) * k.hp * diff.hpMult;
      e.speed = data.enemies.baseSpeed * k.speed * (typeof speedMult === 'number' ? speedMult : 1);
      e.regen = k.regen || 0; e.stunImmune = !!k.stunImmune; e.focus = k.focus ? 1e9 : 0;
      e.slowFactor = typeof k.slowFactor === 'number' ? k.slowFactor : 1;
      e.s = G.wrap(s); e.prevS = e.s; G.pathPoint(e.s, e); e.px = e.x; e.pz = e.z;
      e.dist = 0; e.lap = 0;
      e.slow = 0; e.slowT = 0; e.stunT = 0; e.mark = 0; e.markT = 0; e.shred = 0; e.shredT = 0;
      e.burnT = 0; e.burnDps = 0; e.burnSrc = null; e.burnSpread = 0;
      e.beaconBurnT = 0; e.beaconBurnDps = 0; e.hitTick = -1; e.mk = 0;
      e.bossDeadline = e.isBoss ? S.tick + Math.round((k.timer || 90) / DT) : 0;
      e.bossTimeLeft = e.isBoss ? (k.timer || 90) : 0;
      bucketInsert(e);
      S.enemies.push(e);
      S.enemyCount++;
      if (S.enemyCount > S.stats.peakEnemies) S.stats.peakEnemies = S.enemyCount;
      if (e.isBoss) S.bosses.push(e);
      if (listeners.enemySpawn) {
        spawnEv.enemyId = e.id; spawnEv.kind = e.kind; spawnEv.armor = e.armor; spawnEv.x = e.x; spawnEv.z = e.z;
        spawnEv.wave = wave; spawnEv.isBoss = e.isBoss; spawnEv.hp = e.maxHp;
        emit('enemySpawn', spawnEv);
      }
      if (e.isBoss) emit('bossSpawn', { enemyId: e.id, x: e.x, z: e.z, wave, armor: e.armor, timer: e.bossTimeLeft, hp: e.maxHp });
      return e;
    }

    function dealDamage(e, amt, u) {
      if (!e.alive || !(amt > 0)) return 0;
      const done = amt < e.hp ? amt : e.hp;
      e.hp -= amt;
      if (u) { u.damageDealt += done; S.stats.damageByUnit[u.def] += done; }
      else S.stats.beaconDamage += done;
      if (e.hp <= 0) killEnemy(e, u);
      return done;
    }

    function killEnemy(e, u) {
      if (!e.alive) return;
      e.alive = false; e.hp = 0;
      bucketRemove(e);
      S.enemyCount--;
      const st = S.stats;
      st.kills++;
      st.killsByKind[e.kind] = (st.killsByKind[e.kind] || 0) + 1;
      const reward = killReward(e.wave);
      addCredits(reward);
      if (E.fluxPerKills > 0 && st.kills % E.fluxPerKills === 0) addFlux(1);
      if (u) {
        u.kills++;
        st.killsByUnit[u.def]++;
        if (u.onBoard) {
          const r = rankForKills(u.kills);
          if (r > u.rank) {
            u.rank = r; u.rankName = ranks[r].id; dirty = true;
            if (listeners.rankUp) emit('rankUp', { uid: u.uid, def: u.def, rank: r, rankName: u.rankName, kills: u.kills, x: u.x, z: u.z });
          }
        }
      }
      // Burn that spreads on death.
      if (e.burnT > 0 && e.burnSpread > 0) {
        const n = queryNear(e.x, e.z, e.s, e.burnSpread, scratchB);
        for (let i = 0; i < n; i++) {
          const o = scratchB[i];
          if (o === e || !o.alive) continue;
          if (o.burnT <= 0 || e.burnDps >= o.burnDps) {
            o.burnDps = e.burnDps; o.burnT = e.burnT > 0 ? Math.max(e.burnT, o.burnT) : o.burnT;
            o.burnSrc = e.burnSrc; o.burnSpread = e.burnSpread;
          }
        }
      }
      if (listeners.kill) {
        killEv.enemyId = e.id; killEv.kind = e.kind; killEv.x = e.x; killEv.z = e.z;
        killEv.uid = u ? u.uid : 0; killEv.def = u ? u.def : ''; killEv.reward = reward;
        killEv.isBoss = e.isBoss; killEv.wave = e.wave;
        emit('kill', killEv);
      }
      if (e.isBoss) {
        st.bossKills++;
        addCredits(E.bossCredits); addFlux(E.bossFlux);
        emit('bossKilled', { enemyId: e.id, x: e.x, z: e.z, wave: e.wave, uid: u ? u.uid : 0, credits: E.bossCredits, flux: E.bossFlux });
        if (!S.wave.endless && e.wave === W.total) victoryPending = true;
      }
    }

    function updateEnemies() {
      const arr = S.enemies;
      const gSlow = S.mods.enemySlow;
      const minMult = T.minSpeedMult;
      for (let i = 0; i < arr.length; i++) {
        const e = arr[i];
        if (!e.alive) continue;
        e.px = e.x; e.pz = e.z; e.prevS = e.s;
        if (e.slowT > 0) { e.slowT -= DT; if (e.slowT <= 0) { e.slowT = 0; e.slow = 0; } }
        if (e.markT > 0) { e.markT -= DT; if (e.markT <= 0) { e.markT = 0; e.mark = 0; } }
        if (e.shredT > 0) { e.shredT -= DT; if (e.shredT <= 0) { e.shredT = 0; e.shred = 0; } }
        if (e.regen > 0 && e.hp < e.maxHp) { e.hp += e.maxHp * e.regen * DT; if (e.hp > e.maxHp) e.hp = e.maxHp; }
        const amp = (1 + e.shred) * (1 + e.mark);
        if (e.beaconBurnT > 0) {
          e.beaconBurnT -= DT;
          dealDamage(e, e.beaconBurnDps * DT * matrix[beaconDt][e.ai] * amp, null);
          if (!e.alive) continue;
        }
        if (e.burnT > 0) {
          e.burnT -= DT;
          const src = e.burnSrc;
          dealDamage(e, e.burnDps * DT * matrix[src.dti][e.ai] * amp, src);
          if (e.burnT <= 0) { e.burnT = 0; e.burnDps = 0; e.burnSrc = null; e.burnSpread = 0; }
          if (!e.alive) continue;
        }
        if (e.stunT > 0) { e.stunT -= DT; if (e.stunT < 0) e.stunT = 0; continue; }
        let mult = (1 - e.slow) * (1 - gSlow * e.slowFactor);
        if (mult < minMult) mult = minMult;
        const ds = e.speed * mult * DT;
        let s = e.s + ds;
        let portal = false;
        if (s >= L) { s -= L; e.lap++; portal = G.open; }
        e.s = s; e.dist += ds;
        G.pathPoint(s, e);
        if (portal) {
          // through the exit portal and out of the entry: no interpolation across the map
          if (listeners.enemyPortal) {
            portalEv.enemyId = e.id; portalEv.kind = e.kind; portalEv.isBoss = e.isBoss;
            portalEv.fromX = G.exit.x; portalEv.fromZ = G.exit.z; portalEv.x = e.x; portalEv.z = e.z; portalEv.lap = e.lap;
            emit('enemyPortal', portalEv);
          }
          e.px = e.x; e.pz = e.z;
        }
        const b = bucketOf(s);
        if (b !== e.bucket) { bucketRemove(e); bucketInsert(e); }
      }
    }

    // =====================================================================================
    // Units
    // =====================================================================================
    // A placement is { anchor, rot, cells, x, z }: the footprint's first cell, quarter turns,
    // covered cells and centroid.
    function makeUnit(def, pl) {
      const fx = def.effects || EMPTY_FX;
      const u = {
        uid: ++uidSeq, def: def.id, spec: def, name: def.name, rarity: def.rarity, faction: def.faction,
        dtype: def.damageType, dti: dtIdx[def.damageType] | 0, ri: rarityIdx[def.rarity],
        fx, tmode: TARGET_MODE[def.targeting] || 0, shape: def.footprint,
        cell: pl.anchor, rot: pl.rot, cells: pl.cells.slice(), x: pl.x, z: pl.z,
        rank: 0, rankName: ranks[0].id, kills: 0, damageDealt: 0,
        cd: 0, aim: 0, lastShotTick: -1, target: null, targetId: 0,
        dmgMult: 1, spdMult: 1, range: def.range, burnMult: 1, critAdd: 0, cands: null,
        bornTick: S.tick, onBoard: true,
      };
      return u;
    }
    function occupy(u) { for (const c of u.cells) S.board[c] = u; }
    function vacate(u) { for (const c of u.cells) if (S.board[c] === u) S.board[c] = null; }
    function setPlacement(u, pl) {
      u.cell = pl.anchor; u.rot = pl.rot; u.cells = pl.cells.slice(); u.x = pl.x; u.z = pl.z;
    }
    function placeUnit(def, pl) {
      const u = makeUnit(def, pl);
      occupy(u); S.units.push(u); unitById.set(u.uid, u);
      u.cands = G.bucketsFor(u.x, u.z, u.range);
      dirty = true;
      return u;
    }
    function removeUnit(u) {
      vacate(u);
      const i = S.units.indexOf(u);
      if (i >= 0) S.units.splice(i, 1);
      unitById.delete(u.uid);
      u.onBoard = false; u.target = null;
      if (!bestRemoved || u.damageDealt > bestRemoved.damage) bestRemoved = { uid: u.uid, def: u.def, damage: u.damageDealt };
      dirty = true;
    }
    function snap(u) { return { uid: u.uid, def: u.def, cell: u.cell, rot: u.rot, cells: u.cells.slice(), x: u.x, z: u.z }; }
    function getUnitArg(uid) {
      if (typeof uid === 'object' && uid !== null) uid = uid.uid;
      return typeof uid === 'number' ? unitById.get(uid) || null : null;
    }
    // Cells free, ignoring the units in `ignore` (a Set, or null).
    function cellsFree(cells, ignore) {
      for (const c of cells) { const o = S.board[c]; if (o && !(ignore && ignore.has(o))) return false; }
      return true;
    }
    function makePlacement(anchor, shape, rot) {
      const cells = G.footprintCells(anchor, shape, rot);
      if (!cells) return null;
      const p = G.centroid(cells);
      return { anchor, rot: ((rot | 0) % 4 + 4) % 4, cells, x: p.x, z: p.z };
    }
    // Free placement for `shape`. With `near` ({ x, z, cells: Set }) prefers placements that overlap
    // near.cells, then the one closest to (near.x, near.z); without it, the one closest to the Beacon.
    function findPlacement(shape, ignore, near) {
      const list = G.placements(shape);
      if (!near) {
        for (let i = 0; i < list.length; i++) if (cellsFree(list[i].cells, ignore)) return list[i];
        return null;
      }
      let best = null, bestV = Infinity;
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        if (!cellsFree(p.cells, ignore)) continue;
        let ov = 0;
        if (near.cells) for (const c of p.cells) if (near.cells.has(c)) ov++;
        const v = (ov > 0 ? 0 : 1e6) - ov * 100 + (p.x - near.x) ** 2 + (p.z - near.z) ** 2;
        if (v < bestV) { bestV = v; best = p; }
      }
      return best;
    }
    // Draws only produce units that fit: the rarity is rolled at the printed odds, then the unit
    // is picked uniformly among that rarity's units whose shape has a free placement. A draw is
    // refused (no_room) only when some rarity it can roll has no unit that fits.
    function fittingPool(rar, ignore, near) {
      const pool = drawPool[rar] || [];
      const ok = new Map();
      const out = [];
      for (const d of pool) {
        let f = ok.get(d.footprint);
        if (f === undefined) { f = !!findPlacement(d.footprint, ignore, near); ok.set(d.footprint, f); }
        if (f) out.push(d);
      }
      return out;
    }
    // Smallest shape among a rarity's units, for "needs N cells" messages.
    function smallestShape(rar) {
      let best = null;
      for (const d of drawPool[rar] || []) if (!best || data.footprints[d.footprint].length < data.footprints[best].length) best = d.footprint;
      return best;
    }
    // ---- placement advice (UI auto-placement and bots; read-only) ----
    // Best free placement for a unit: attackers go where they reach the most road (a unit that
    // reaches the whole loop from anywhere stays where it is); pure support units go where their
    // aura touches the most other units. Returns { anchor, rot, cells, x, z, score } or null.
    const PS_N = 240;
    let pathSamples = null;
    const covCache = new Map();
    function coverageTable(shape, range) {
      const key = shape + '|' + Math.round(range * 1000);
      let t = covCache.get(key);
      if (t) return t;
      if (!pathSamples) {
        pathSamples = new Float64Array(PS_N * 2);
        const p = { x: 0, z: 0 };
        for (let i = 0; i < PS_N; i++) { G.pathPoint((i + 0.5) * G.pathLength / PS_N, p); pathSamples[i * 2] = p.x; pathSamples[i * 2 + 1] = p.z; }
      }
      const list = G.placements(shape), r2 = range * range;
      t = new Float64Array(list.length);
      for (let k = 0; k < list.length; k++) {
        const pl = list[k];
        let hit = 0, dmin = Infinity;
        for (let i = 0; i < PS_N; i++) {
          const dx = pathSamples[i * 2] - pl.x, dz = pathSamples[i * 2 + 1] - pl.z, q = dx * dx + dz * dz;
          if (q <= r2) hit++;
          if (q < dmin) dmin = q;
        }
        t[k] = hit >= PS_N ? 0 : hit * 4 - Math.sqrt(dmin);
      }
      covCache.set(key, t);
      return t;
    }
    // Road-reach score of every static placement of a unit's shape at its current range (ignores
    // occupancy), best first: [{ anchor, rot, cells, x, z, score }]. Read-only; for bots and hints.
    function placementScores(uid) {
      const u = getUnitArg(uid);
      if (!u || !(u.spec.damage > 0)) return [];
      const list = G.placements(u.shape), table = coverageTable(u.shape, u.range);
      const out = list.map((p, k) => ({ anchor: p.anchor, rot: p.rot, cells: p.cells, x: p.x, z: p.z, score: table[k] }));
      out.sort((a, b) => b.score - a.score || a.anchor - b.anchor || a.rot - b.rot);
      return out;
    }
    // allowSwap: also consider spots held by exactly one weaker unit of the same shape (lower
    // rarity, or same rarity and lower rank); move() then swaps the two.
    // Edges of a footprint that touch something solid (another unit, unbuildable ground or a
    // terrace step): higher means a tighter fit that leaves the free space in one piece.
    const packW = T.placementPack || 0;
    function contacts(cells, self, swapWith) {
      let n = 0;
      const lv = G.cellLevel(cells[0]);
      for (const c of cells) {
        const col = G.cellCol(c), row = G.cellRow(c);
        for (let k = 0; k < 4; k++) {
          const cc = col + (k === 0 ? 1 : k === 1 ? -1 : 0), rr = row + (k === 2 ? 1 : k === 3 ? -1 : 0);
          if (cc < 0 || rr < 0 || cc >= G.cols || rr >= G.rows) { n++; continue; }
          const o = rr * G.cols + cc;
          if (cells.indexOf(o) >= 0) continue;
          const b = S.board[o];
          if (!G.isBuildable(o) || G.cellLevel(o) !== lv || (b && b !== self && b !== swapWith)) n++;
        }
      }
      return n;
    }
    function suggestPlacement(uid, allowSwap) {
      const u = getUnitArg(uid);
      if (!u) return null;
      const weaker = (o) => o.shape === u.shape && (o.ri < u.ri || (o.ri === u.ri && o.rank < u.rank));
      const list = G.placements(u.shape);
      const own = new Set([u]);
      const support = !(u.spec.damage > 0);
      const table = support ? null : coverageTable(u.shape, u.range);
      const rad = support && u.fx.aura ? u.fx.aura.radius : 1;
      let best = null, bestV = -Infinity, bestSwap = 0;
      for (let k = 0; k < list.length; k++) {
        const pl = list[k];
        let swapWith = null;
        if (!cellsFree(pl.cells, own)) {
          if (!allowSwap) continue;
          const o = S.board[pl.anchor];
          if (!o || o === u || !weaker(o) || o.cell !== pl.anchor || o.cells.length !== pl.cells.length || !pl.cells.every((c, i) => o.cells[i] === c)) continue;
          swapWith = o;
        }
        let v;
        if (packW) v = packW * contacts(pl.cells, u, swapWith); else v = 0;
        if (support) {
          let near = 0;
          const probe = { cells: pl.cells };
          for (const o of S.units) if (o !== u && cellGap(probe, o) <= rad) near++;
          v += near * 10;
        } else v += table[k];
        v -= Math.hypot(pl.x - u.x, pl.z - u.z) * 0.001 + (swapWith ? 0.5 : 0);
        if (v > bestV) { bestV = v; best = pl; bestSwap = swapWith ? swapWith.uid : 0; }
      }
      return best ? { anchor: best.anchor, rot: best.rot, cells: best.cells.slice(), x: best.x, z: best.z, score: bestV, swap: bestSwap } : null;
    }


    function inRange(u, e) {
      const dx = e.x - u.x, dz = e.z - u.z;
      return dx * dx + dz * dz <= u.range * u.range;
    }
    // Best in-range target not marked with `excl` stamp (0 = no exclusion).
    function acquire(u, excl) {
      const cands = u.cands, r2 = u.range * u.range, mode = u.tmode;
      let best = null, bestV = -Infinity;
      for (let c = 0; c < cands.length; c++) {
        const arr = buckets[cands[c]];
        for (let i = 0; i < arr.length; i++) {
          const e = arr[i];
          if (excl && e.mk === excl) continue;
          const dx = e.x - u.x, dz = e.z - u.z;
          if (dx * dx + dz * dz > r2) continue;
          const v = mode === 0 ? e.dist + e.focus : mode === 1 ? e.hp : -e.hp;
          if (v > bestV) { bestV = v; best = e; }
        }
      }
      return best;
    }

    function updateUnits() {
      const units = S.units;
      for (let i = 0; i < units.length; i++) {
        const u = units[i];
        if (!(u.spec.damage > 0)) continue;
        if (u.cd > 0) { u.cd -= DT; if (u.cd > 0) continue; }
        let t = u.target;
        if (!t || !t.alive || t.id !== u.targetId || !inRange(u, t)) {
          t = acquire(u, 0);
          u.target = t; u.targetId = t ? t.id : 0;
        }
        if (!t) { u.cd = 0; continue; }
        fire(u, t);
        u.cd += 1 / (u.spec.attackSpeed * u.spdMult);
        if (u.cd < 0) u.cd = 0;
      }
    }

    function fire(u, t) {
      const fx = u.fx;
      let critChance = u.critAdd, critMult = 2;
      if (fx.crit) { critChance += fx.crit.chance; critMult = fx.crit.mult; }
      const crit = critChance > 0 && rng.next() < critChance;
      const dmg = u.spec.damage * u.dmgMult * (crit ? critMult : 1);
      u.aim = Math.atan2(t.x - u.x, t.z - u.z);
      u.lastShotTick = S.tick;
      let n = 1;
      scratchShots[0] = t;
      if (fx.multishot && fx.multishot.count > 1) {
        const st = ++stamp;
        t.mk = st;
        for (let k = 1; k < fx.multishot.count; k++) {
          const o = acquire(u, st);
          if (!o) break;
          o.mk = st;
          scratchShots[n++] = o;
        }
      }
      for (let k = 0; k < n; k++) launch(u, scratchShots[k], dmg, crit);
    }

    function launch(u, e, dmg, crit) {
      const spd = u.spec.projectileSpeed;
      let pid = 0;
      if (spd > 0) {
        const p = projPool.pop() || { id: 0, x: 0, z: 0, px: 0, pz: 0, tx: 0, tz: 0, ts: 0, dtype: '', def: '', uid: 0, crit: false, targetId: 0, target: null, unit: null, dmg: 0, speed: 0, active: false };
        p.id = pid = ++pidSeq; p.x = p.px = u.x; p.z = p.pz = u.z; p.tx = e.x; p.tz = e.z; p.ts = e.s;
        p.dtype = u.dtype; p.def = u.def; p.uid = u.uid; p.crit = crit; p.target = e; p.targetId = e.id;
        p.unit = u; p.dmg = dmg; p.speed = spd; p.active = true;
        S.projectiles.push(p);
      }
      if (listeners.shot) {
        shotEv.uid = u.uid; shotEv.def = u.def; shotEv.dtype = u.dtype; shotEv.projId = pid;
        shotEv.fromX = u.x; shotEv.fromZ = u.z; shotEv.toX = e.x; shotEv.toZ = e.z; shotEv.targetId = e.id;
        shotEv.crit = crit; shotEv.instant = spd <= 0; shotEv.aim = u.aim;
        emit('shot', shotEv);
      }
      if (spd <= 0) resolveHit(u, e, e.x, e.z, e.s, dmg, crit);
    }

    function updateProjectiles() {
      const arr = S.projectiles;
      for (let i = 0; i < arr.length; i++) {
        const p = arr[i];
        if (!p.active) continue;
        p.px = p.x; p.pz = p.z;
        const t = p.target;
        const live = t && t.alive && t.id === p.targetId;
        if (live) { p.tx = t.x; p.tz = t.z; p.ts = t.s; }
        const dx = p.tx - p.x, dz = p.tz - p.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        const step = p.speed * DT;
        if (d <= step) {
          p.x = p.tx; p.z = p.tz; p.active = false;
          resolveHit(p.unit, live ? t : null, p.tx, p.tz, p.ts, p.dmg, p.crit);
        } else {
          p.x += dx / d * step; p.z += dz / d * step;
        }
      }
    }

    function hitOne(u, e, dmg, kind, fromX, fromZ, crit) {
      if (!e.alive) return;
      let m = matrix[u.dti][e.ai] * (1 + e.shred) * (1 + e.mark);
      const ex = u.fx.execute;
      if (ex && e.hp <= e.maxHp * ex.threshold) m *= ex.mult;
      const amt = dmg * m;
      e.hitTick = S.tick;
      if (listeners.hit) {
        hitEv.enemyId = e.id; hitEv.enemyKind = e.kind; hitEv.x = e.x; hitEv.z = e.z; hitEv.amount = amt;
        hitEv.dtype = u.dtype; hitEv.crit = crit; hitEv.kind = kind; hitEv.fromX = fromX; hitEv.fromZ = fromZ;
        hitEv.uid = u.uid; hitEv.def = u.def; hitEv.isBoss = e.isBoss; hitEv.killed = amt >= e.hp;
        emit('hit', hitEv);
      }
      // On-hit effects first so a burn applied by a killing blow can still spread.
      applyOnHit(u, e);
      dealDamage(e, amt, u);
    }

    function applyOnHit(u, e) {
      const fx = u.fx;
      if (fx.slow) {
        const pct = fx.slow.pct * e.slowFactor;
        if (pct > e.slow) { e.slow = pct; e.slowT = fx.slow.duration; }
        else if (pct === e.slow && fx.slow.duration > e.slowT) e.slowT = fx.slow.duration;
      }
      if (fx.burn) {
        const dps = u.spec.damage * u.dmgMult * fx.burn.pct * u.burnMult;
        if (e.burnT <= 0 || dps >= e.burnDps) {
          e.burnDps = dps; e.burnT = fx.burn.duration; e.burnSrc = u; e.burnSpread = fx.burn.spread || 0;
        }
      }
      if (fx.shred) {
        const capped = Math.min(fx.shred.max, e.shred + fx.shred.perStack);
        if (capped > e.shred) e.shred = capped;
        e.shredT = Math.max(e.shredT, fx.shred.duration);
      }
      if (fx.stun && !e.stunImmune) {
        if (rng.next() < fx.stun.chance && fx.stun.duration > e.stunT) e.stunT = fx.stun.duration;
      }
      if (fx.mark) {
        if (fx.mark.pct > e.mark) { e.mark = fx.mark.pct; e.markT = fx.mark.duration; }
        else if (fx.mark.pct === e.mark && fx.mark.duration > e.markT) e.markT = fx.mark.duration;
      }
    }

    function resolveHit(u, e, x, z, s, dmg, crit) {
      const fx = u.fx;
      if (e) hitOne(u, e, dmg, 0, u.x, u.z, crit);
      if (fx.splash) {
        const n = queryNear(x, z, s, fx.splash.radius, scratchA);
        const sd = dmg * fx.splash.pct;
        for (let i = 0; i < n; i++) {
          const o = scratchA[i];
          if (o === e) continue;
          hitOne(u, o, sd, 1, x, z, crit);
        }
      }
      if (fx.chain && e) {
        const st = ++stamp;
        e.mk = st;
        let last = e, lx = e.x, lz = e.z, ls = e.s, d = dmg;
        const r = fx.chain.range, r2 = r * r, keep = 1 - fx.chain.falloff;
        const span = Math.ceil(r * 1.6 / BL) + 1;
        for (let bnc = 0; bnc < fx.chain.bounces; bnc++) {
          let best = null, bd = Infinity;
          const b0 = bucketOf(ls);
          const all = span * 2 + 1 >= NB;
          const kFrom = all ? 0 : -span, kTo = all ? NB - 1 : span;
          for (let k = kFrom; k <= kTo; k++) {
            let b = all ? k : b0 + k;
            if (b < 0) { if (G.open) continue; b += NB; } else if (b >= NB) { if (G.open) continue; b -= NB; }
            const arr = buckets[b];
            for (let i = 0; i < arr.length; i++) {
              const o = arr[i];
              if (o.mk === st) continue;
              const dx = o.x - lx, dz = o.z - lz, dd = dx * dx + dz * dz;
              if (dd <= r2 && dd < bd) { bd = dd; best = o; }
            }
          }
          if (!best) break;
          best.mk = st;
          d *= keep;
          hitOne(u, best, d, 2, lx, lz, crit);
          last = best; lx = best.x; lz = best.z; ls = best.s;
        }
      }
    }

    // =====================================================================================
    // Sets and derived unit stats
    // =====================================================================================
    function matches(f, u) {
      if (!f) return true;
      if (f.faction && f.faction !== u.faction) return false;
      if (f.damageType && f.damageType !== u.dtype) return false;
      if (f.rarity && f.rarity !== u.rarity) return false;
      if (f.unit && f.unit !== u.def) return false;
      return true;
    }
    function boardCounts() {
      const counts = Object.create(null), fc = {};
      factionIds.forEach(f => { fc[f] = 0; });
      for (const u of S.units) { counts[u.def] = (counts[u.def] || 0) + 1; fc[u.faction] = (fc[u.faction] || 0) + 1; }
      return { counts, fc, total: S.units.length };
    }
    function computeActiveSets() {
      const { counts, fc, total } = boardCounts();
      const act = [];
      for (const set of data.sets) {
        if (set.type === 'sameUnit') {
          for (const d of data.units) if ((counts[d.id] || 0) >= set.count) act.push({ key: set.id + ':' + d.id, id: set.id, name: set.name, type: set.type, def: d.id, set });
        } else if (set.type === 'factions') {
          if (factionIds.every(f => fc[f] >= set.each)) act.push({ key: set.id, id: set.id, name: set.name, type: set.type, def: null, set });
        } else if (set.type === 'unitCount') {
          if (total >= set.count) act.push({ key: set.id, id: set.id, name: set.name, type: set.type, def: null, set });
        } else if (set.type === 'squad') {
          if (set.units.every(id => counts[id] > 0)) act.push({ key: set.id, id: set.id, name: set.name, type: set.type, def: null, set });
        }
      }
      return act;
    }
    // Smallest Chebyshev distance between any cell of a and any cell of b.
    function cellGap(a, b) {
      let best = Infinity;
      for (const ca of a.cells) {
        const ac = G.cellCol(ca), ar = G.cellRow(ca);
        for (const cb of b.cells) {
          const d = Math.max(Math.abs(G.cellCol(cb) - ac), Math.abs(G.cellRow(cb) - ar));
          if (d < best) best = d;
        }
      }
      return best;
    }
    const HRB = (data.terrain && data.terrain.heightRangeBonus) || 0;
    function heightBonus(u) { return HRB ? HRB * Math.max(0, G.cellLevel(u.cell) - 1) : 0; }
    function recalc() {
      dirty = false;
      const act = computeActiveSets();
      let enemySlow = 0;
      for (const a of act) for (const m of a.set.bonus) if (m.stat === 'enemySlow') enemySlow += m.value;
      S.mods.enemySlow = enemySlow;
      const auras = [];
      for (const u of S.units) if (u.fx.aura) auras.push(u);
      for (const u of S.units) {
        let dmg = 1 + u.rank * data.rankDamagePerLevel + (S.economy.factionLevels[u.faction] || 0) * U.factionDamagePerLevel;
        let spd = 1, rangeAdd = 0, burn = 1, crit = 0;
        for (const a of act) {
          if (a.def && a.def !== u.def) continue;
          for (const m of a.set.bonus) {
            if (m.stat === 'enemySlow' || !matches(m.filter, u)) continue;
            if (m.stat === 'damage') dmg += m.value;
            else if (m.stat === 'attackSpeed') spd += m.value;
            else if (m.stat === 'range') rangeAdd += m.value;
            else if (m.stat === 'burn') burn += m.value;
            else if (m.stat === 'critChance') crit += m.value;
          }
        }
        for (const a of auras) {
          if (a === u) continue;
          const au = a.fx.aura;
          if (cellGap(a, u) <= au.radius) { spd += au.attackSpeed || 0; dmg += au.damage || 0; }
        }
        u.dmgMult = dmg * (rarityPower[u.rarity] || 1); u.spdMult = spd; u.burnMult = burn; u.critAdd = crit;
        u.range = u.spec.range + rangeAdd + heightBonus(u);
        u.cands = G.bucketsFor(u.x, u.z, u.range);
      }
      const oldKeys = S.activeSets.map(a => a.key);
      const newKeys = act.map(a => a.key);
      S.activeSets = act.map(a => ({ key: a.key, id: a.id, name: a.name, type: a.type, def: a.def }));
      const added = newKeys.filter(k => !oldKeys.includes(k));
      const removed = oldKeys.filter(k => !newKeys.includes(k));
      if (added.length || removed.length) emit('setChanged', { active: newKeys, added, removed });
    }
    function flush() { if (dirty) recalc(); }

    // =====================================================================================
    // Waves
    // =====================================================================================
    function waveRow(w) {
      const tbl = W.table;
      if (w <= W.total) return tbl[w - 1] || null;
      if (!S.wave.endless) return null;
      const c = W.endless;
      const base = tbl[c.cycleFrom - 1 + ((w - W.total - 1) % c.cycleLength)];
      const extra = Math.floor((w - W.total) * c.extraSlotsPerWave);
      const groups = base.groups.map(g => [g[0], g[1]]);
      if (extra > 0) groups.push([c.extraKind || 'drone', extra]);
      return { groups, boss: base.boss };
    }
    function startWave(early) {
      const w = S.wave.current + 1;
      const row = waveRow(w);
      if (!row) return false;
      let bonus = 0;
      if (early) {
        bonus = Math.max(0, Math.floor((nextWaveTick - S.tick) * DT + 1e-9)) * E.sendEarlyPerSecond;
        S.stats.earlyWaves++;
      }
      S.wave.current = w;
      const stipend = E.stipendBase + E.stipendPerWave * w;
      addCredits(stipend + bonus);
      const list = [];
      for (const [kind, n] of row.groups) for (let i = 0; i < n; i++) list.push(kind);
      rng.shuffle(list);
      let total = 0;
      for (const k of list) total += kinds[k].perSlot || 1;
      if (list.length) spawners.push({ wave: w, list, idx: 0, startTick: S.tick, interval: W.spawnDuration / list.length });
      const hasMore = S.wave.endless || w < W.total;
      S.wave.hasNext = hasMore;
      nextWaveTick = hasMore ? S.tick + cadenceTicks : -1;
      S.wave.nextIn = hasMore ? W.cadence : 0;
      emit('waveStart', { wave: w, early: !!early, bonus, stipend, boss: !!row.boss, endless: S.wave.endless, enemies: total + (row.boss ? 1 : 0) });
      if (row.boss && bossKindId) spawnEnemy(bossKindId, w, 0, row.boss.armor, bossHp(w, row));
      updateSpawners();
      return true;
    }
    function updateSpawners() {
      for (let i = 0; i < spawners.length; i++) {
        const sp = spawners[i];
        while (sp.idx < sp.list.length && S.tick >= sp.startTick + Math.floor(sp.idx * sp.interval / DT + 1e-9)) {
          const kind = sp.list[sp.idx++];
          const per = kinds[kind].perSlot || 1;
          for (let j = 0; j < per; j++) spawnEnemy(kind, sp.wave, j * T.spawnPairGap);
        }
        if (sp.idx >= sp.list.length) { spawners.splice(i, 1); i--; }
      }
    }
    function pulseBeacon() {
      const dps = beaconDps();
      const dur = B.interval + DT * 0.5;
      const arr = S.enemies;
      let n = 0;
      for (let i = 0; i < arr.length; i++) {
        const e = arr[i];
        if (!e.alive) continue;
        e.beaconBurnDps = dps; e.beaconBurnT = dur; n++;
      }
      emit('beaconPulse', { x: S.beacon.x, z: S.beacon.z, level: S.economy.beaconLevel, dps, enemies: n });
    }
    const beaconDt = dtIdx[B.damageType] | 0;

    function compact() {
      const en = S.enemies;
      let j = 0;
      for (let i = 0; i < en.length; i++) {
        const e = en[i];
        if (e.alive) en[j++] = e;
        else { e.burnSrc = null; enemyPool.push(e); }
      }
      en.length = j;
      const bs = S.bosses;
      j = 0;
      for (let i = 0; i < bs.length; i++) if (bs[i].alive) bs[j++] = bs[i];
      bs.length = j;
      const pr = S.projectiles;
      j = 0;
      for (let i = 0; i < pr.length; i++) {
        const p = pr[i];
        if (p.active) pr[j++] = p;
        else { p.target = null; p.unit = null; projPool.push(p); }
      }
      pr.length = j;
    }

    function endRun(reason) {
      S.phase = 'over';
      S.result = { reason, wave: S.wave.current, endless: S.wave.endless };
      emit('gameOver', { reason, wave: S.wave.current, endless: S.wave.endless, enemies: S.enemyCount, stats: getStats() });
    }

    // =====================================================================================
    // step
    // =====================================================================================
    function step() {
      if (!active()) return false;
      S.tick++;
      S.time = S.tick * DT;
      if (wavesPaused && nextWaveTick >= 0) nextWaveTick++;
      if (S.wave.hasNext && nextWaveTick >= 0 && S.tick >= nextWaveTick) startWave(false);
      updateSpawners();
      if (!beaconPaused && --pulseTick <= 0) { pulseTick = pulseTicks; pulseBeacon(); }
      updateEnemies();
      flush();
      updateUnits();
      updateProjectiles();
      compact();
      flush();
      S.wave.nextIn = S.wave.hasNext && nextWaveTick >= 0 ? (nextWaveTick - S.tick) * DT : 0;
      S.beacon.pulseIn = pulseTick * DT;
      S.beacon.level = S.economy.beaconLevel;
      S.beacon.dps = beaconDps();
      for (let i = 0; i < S.bosses.length; i++) {
        const b = S.bosses[i];
        b.bossTimeLeft = (b.bossDeadline - S.tick) * DT;
      }
      if (victoryPending) {
        victoryPending = false;
        S.phase = 'victory';
        S.result = { reason: 'victory', wave: S.wave.current, endless: false };
        emit('victory', { wave: S.wave.current, stats: getStats() });
        return true;
      }
      if (!noLose) {
        for (let i = 0; i < S.bosses.length; i++) {
          if (S.bosses[i].bossTimeLeft <= 0) { endRun('boss'); return true; }
        }
        if (S.enemyCount >= S.cap) { endRun('overrun'); return true; }
      }
      return true;
    }

    // =====================================================================================
    // Commands (each takes a trailing `dry` flag used by game.can.*)
    // =====================================================================================
    function rollTicket(t, fit) {
      const rar = LO.weightedPick(rng, t.odds);
      const pool = fit ? fit[rar] : drawPool[rar];
      return pool[rng.int(pool.length)];
    }
    // { rarity: fitting units } for a ticket, or { short: rarity } when one rarity has no room.
    function ticketFit(t) {
      const fit = {};
      for (const [rar, w] of t.odds) {
        if (!(w > 0)) continue;
        fit[rar] = fittingPool(rar, null, null);
        if (!fit[rar].length) return { short: rar };
      }
      return { fit };
    }
    function buyTicket(tier, dry) {
      if (!active()) return fail('not_running');
      const t = typeof tier === 'string' && Object.prototype.hasOwnProperty.call(ticketById, tier) ? ticketById[tier] : null;
      if (!t) return fail('unknown_ticket');
      if (S.economy.credits < t.def.cost) return fail('insufficient_credits');
      const tf = ticketFit(t);
      if (tf.short) return { ok: false, reason: 'no_room', rarity: tf.short, shape: smallestShape(tf.short) };
      if (dry) return OK;
      spendCredits(t.def.cost);
      const def = rollTicket(t, tf.fit);
      const pl = findPlacement(def.footprint, null, null);
      const u = placeUnit(def, pl);
      S.stats.ticketsBought[tier]++;
      S.stats.drawsByRarity[def.rarity]++;
      flush();
      emit('unitDrawn', { uid: u.uid, def: u.def, rarity: u.rarity, ticket: tier, cell: u.cell, rot: u.rot, cells: u.cells.slice(), x: u.x, z: u.z });
      return { ok: true, uid: u.uid, def: u.def, rarity: u.rarity, cell: u.cell };
    }

    function movedEvent(u, from, swapped, rotated) {
      emit('unitMoved', {
        uid: u.uid, def: u.def, fromCell: from.anchor, toCell: u.cell, fromRot: from.rot, rot: u.rot,
        fromCells: from.cells, cells: u.cells.slice(), fromX: from.x, fromZ: from.z, x: u.x, z: u.z,
        swapped: !!swapped, rotated: !!rotated,
      });
    }
    // Move a unit so its footprint's first cell lands on `cell`, turned `rot` (default: as it is).
    // Dropping onto exactly one unit of the same shape swaps the two placements.
    function move(uid, cell, rot, dry) {
      if (!active()) return fail('not_running');
      const u = getUnitArg(uid);
      if (!u) return fail('unknown_unit');
      if (rot === undefined || rot === null) rot = u.rot;
      if (!Number.isInteger(rot)) return fail('bad_rot');
      rot = ((rot % 4) + 4) % 4;
      const pl = G.isBuildable(cell) ? makePlacement(cell, u.shape, rot) : null;
      if (!pl) return fail('bad_cell');
      const why = G.staticFit(pl.cells);
      if (why) return fail(why);
      if (cell === u.cell && pl.cells.every((c, i) => c === u.cells[i])) return fail('same_cell');
      let other = null;
      for (const c of pl.cells) {
        const o = S.board[c];
        if (!o || o === u) continue;
        if (other && o !== other) return fail('blocked');
        other = o;
      }
      if (other && other.shape !== u.shape) return { ok: false, reason: 'blocked', blocker: other.uid };
      if (dry) return OK;
      const from = { anchor: u.cell, rot: u.rot, cells: u.cells.slice(), x: u.x, z: u.z };
      if (!other) {
        vacate(u); setPlacement(u, pl); occupy(u);
      } else {
        const oFrom = { anchor: other.cell, rot: other.rot, cells: other.cells.slice(), x: other.x, z: other.z };
        vacate(u); vacate(other);
        setPlacement(u, oFrom); setPlacement(other, from);
        occupy(u); occupy(other);
        dirty = true; flush();
        movedEvent(u, from, true, false);
        movedEvent(other, oFrom, true, false);
        return { ok: true, swapped: other.uid };
      }
      dirty = true; flush();
      movedEvent(u, from, false, rot !== from.rot);
      return { ok: true, swapped: 0 };
    }
    // Turn a unit a quarter turn clockwise in place: the free placement that overlaps its current
    // cells and keeps its centre closest.
    function rotate(uid, dry) {
      if (!active()) return fail('not_running');
      const u = getUnitArg(uid);
      if (!u) return fail('unknown_unit');
      if (LO.shapeRotations(u.shape).length < 2) return fail('symmetric');
      const want = (u.rot + 1) % 4;
      const own = new Set([u]), mine = new Set(u.cells);
      const sig = LO.shapeOffsets(u.shape, want).map(p => p.join(',')).join(';');
      let best = null, bestV = Infinity;
      for (const p of G.placements(u.shape)) {
        if (LO.shapeOffsets(u.shape, p.rot).map(q => q.join(',')).join(';') !== sig) continue;
        if (!cellsFree(p.cells, own)) continue;
        let ov = 0;
        for (const c of p.cells) if (mine.has(c)) ov++;
        if (!ov) continue;
        const v = (p.x - u.x) ** 2 + (p.z - u.z) ** 2 - ov * 1e-3;
        if (v < bestV) { bestV = v; best = p; }
      }
      if (!best) return fail('blocked');
      if (dry) return OK;
      const from = { anchor: u.cell, rot: u.rot, cells: u.cells.slice(), x: u.x, z: u.z };
      vacate(u); setPlacement(u, { anchor: best.anchor, rot: want, cells: best.cells, x: best.x, z: best.z }); occupy(u);
      dirty = true; flush();
      movedEvent(u, from, false, true);
      return { ok: true, cell: u.cell, rot: u.rot };
    }

    function pickPartner(u, exclude) {
      let best = null;
      for (const o of S.units) {
        if (o === u || o.def !== u.def || (exclude && exclude.has(o))) continue;
        if (!best || o.rank < best.rank || (o.rank === best.rank && o.uid < best.uid)) best = o;
      }
      return best;
    }
    // Where a result built from `units` should go: overlapping their cells first, then nearest.
    function nearOf(units) {
      let x = 0, z = 0, n = 0;
      const cells = new Set();
      for (const u of units) for (const c of u.cells) { cells.add(c); const p = G.cellCenter(c); x += p.x; z += p.z; n++; }
      return { x: x / n, z: z / n, cells };
    }
    // Smallest result shape when no result of the merge would fit once a and b are gone, or null.
    function mergeRoom(a, b) {
      const rar = rarityById[a.rarity].mergeInto;
      return fittingPool(rar, new Set([a, b]), null).length ? null : smallestShape(rar);
    }
    function doMerge(keep, other) {
      const r = rarityById[keep.rarity];
      const near = nearOf([keep, other]);
      const pool = fittingPool(r.mergeInto, new Set([keep, other]), null);
      const def = pool[rng.int(pool.length)];
      const pl = findPlacement(def.footprint, new Set([keep, other]), near);
      const from = [snap(keep), snap(other)];
      removeUnit(keep); removeUnit(other);
      const nu = placeUnit(def, pl);
      S.stats.merges++;
      emit('merged', { uid: nu.uid, def: nu.def, rarity: nu.rarity, cell: nu.cell, rot: nu.rot, cells: nu.cells.slice(), x: nu.x, z: nu.z, from });
      return nu;
    }
    function merge(uid, partnerUid, dry) {
      if (!active()) return fail('not_running');
      const u = getUnitArg(uid);
      if (!u) return fail('unknown_unit');
      const r = rarityById[u.rarity];
      if (!r.mergeInto || !drawPool[r.mergeInto] || !drawPool[r.mergeInto].length) return fail('not_mergeable');
      let p;
      if (partnerUid !== undefined && partnerUid !== null) {
        p = getUnitArg(partnerUid);
        if (!p || p === u || p.def !== u.def) return fail('bad_partner');
      } else {
        p = pickPartner(u);
        if (!p) return fail('no_partner');
      }
      const short = mergeRoom(u, p);
      if (short) return { ok: false, reason: 'no_room', shape: short };
      if (dry) return OK;
      const nu = doMerge(u, p);
      flush();
      return { ok: true, uid: nu.uid, def: nu.def, rarity: nu.rarity, cell: nu.cell };
    }
    function mergeAll(dry) {
      if (!active()) return fail('not_running');
      const groups = new Map();
      for (const u of S.units) {
        const r = rarityById[u.rarity];
        if (!r.mergeInto || !drawPool[r.mergeInto].length || pinnedDefs.has(u.def)) continue;
        let g = groups.get(u.def);
        if (!g) groups.set(u.def, g = []);
        g.push(u);
      }
      const order = [...groups.keys()].sort((a, b) => rarityIdx[defById[a].rarity] - rarityIdx[defById[b].rarity] || (a < b ? -1 : a > b ? 1 : 0));
      const pairs = [];
      for (const k of order) {
        const g = groups.get(k);
        if (g.length < 2) continue;
        g.sort((a, b) => b.rank - a.rank || a.uid - b.uid);
        const startIdx = g.length % 2;      // odd: leave the highest-rank copy
        for (let i = startIdx; i + 1 < g.length; i += 2) {
          // keep the copy with the lower cell index for a stable placement
          const a = g[i], b = g[i + 1];
          pairs.push(a.cell <= b.cell ? [a, b] : [b, a]);
        }
      }
      if (!pairs.length) return fail('nothing_to_merge');
      if (dry) {
        for (const [a, b] of pairs) if (!mergeRoom(a, b)) return OK;
        return fail('no_room');
      }
      const results = [];
      let skipped = 0;
      for (const [a, b] of pairs) {
        if (mergeRoom(a, b)) { skipped++; continue; }
        results.push(doMerge(a, b).uid);
      }
      flush();
      if (!results.length) return { ok: false, reason: 'no_room', skipped };
      return { ok: true, merges: results.length, results, skipped };
    }

    // Select ingredient units for a recipe. Returns { units } or { missing }.
    function selectIngredients(rec) {
      const used = new Set();
      const units = [];
      const missing = [];
      const lines = rec.ingredients.slice().sort((a, b) => (rankIdx[b.minRank] | 0) - (rankIdx[a.minRank] | 0));
      for (const ing of lines) {
        const floor = ing.minRank ? rankIdx[ing.minRank] : 0;
        const cands = S.units.filter(u => u.def === ing.unit && !used.has(u) && u.rank >= floor)
          .sort((a, b) => a.rank - b.rank || a.uid - b.uid);
        if (cands.length < ing.count) { missing.push({ unit: ing.unit, need: ing.count, have: cands.length, minRank: ing.minRank || null }); continue; }
        for (let i = 0; i < ing.count; i++) { used.add(cands[i]); units.push(cands[i]); }
      }
      if (missing.length) return { missing };
      // order consumed units by the recipe's own ingredient order for placement
      const ordIdx = {}; rec.ingredients.forEach((g, i) => { ordIdx[g.unit] = i; });
      units.sort((a, b) => ordIdx[a.def] - ordIdx[b.def] || a.uid - b.uid);
      return { units };
    }
    function getRecipe(id) {
      return typeof id === 'string' && Object.prototype.hasOwnProperty.call(recipeById, id) ? recipeById[id] : null;
    }
    function craft(recipeId, dry) {
      if (!active()) return fail('not_running');
      const rec = getRecipe(recipeId);
      if (!rec) return fail('unknown_recipe');
      const sel = selectIngredients(rec);
      if (sel.missing) return { ok: false, reason: 'missing_ingredients', missing: sel.missing };
      const def = defById[rec.result];
      const near = nearOf(sel.units);
      const first = sel.units[0];
      near.x = first.x; near.z = first.z;
      const pl = findPlacement(def.footprint, new Set(sel.units), near);
      if (!pl) return { ok: false, reason: 'no_room', shape: def.footprint };
      if (dry) return OK;
      const from = sel.units.map(snap);
      for (const u of sel.units) removeUnit(u);
      const nu = placeUnit(def, pl);
      const n = (S.stats.recipesCrafted[rec.id] || 0) + 1;
      S.stats.recipesCrafted[rec.id] = n;
      flush();
      emit('crafted', { uid: nu.uid, def: nu.def, rarity: nu.rarity, recipe: rec.id, cell: nu.cell, rot: nu.rot, cells: nu.cells.slice(), x: nu.x, z: nu.z, firstTime: n === 1, from });
      return { ok: true, uid: nu.uid, def: nu.def, rarity: nu.rarity, cell: nu.cell, firstTime: n === 1 };
    }

    function rebuildPinned() {
      pinnedDefs.clear();
      for (const id of S.pinned) for (const ing of recipeById[id].ingredients) pinnedDefs.add(ing.unit);
    }
    function pinRecipe(id, dry) {
      const rec = getRecipe(id);
      if (!rec) return fail('unknown_recipe');
      if (S.pinned.includes(id)) return fail('already_pinned');
      if (S.pinned.length >= T.maxPins) return fail('pin_limit');
      if (dry) return OK;
      S.pinned.push(id); rebuildPinned();
      emit('pinChanged', { pinned: S.pinned.slice() });
      return { ok: true, pinned: S.pinned.slice() };
    }
    function unpinRecipe(id, dry) {
      const rec = getRecipe(id);
      if (!rec) return fail('unknown_recipe');
      const i = S.pinned.indexOf(id);
      if (i < 0) return fail('not_pinned');
      if (dry) return OK;
      S.pinned.splice(i, 1); rebuildPinned();
      emit('pinChanged', { pinned: S.pinned.slice() });
      return { ok: true, pinned: S.pinned.slice() };
    }

    function sellValue(u) { return Math.floor(rarityById[u.rarity].value * E.sellRate); }
    function sell(uid, dry) {
      if (!active()) return fail('not_running');
      const u = getUnitArg(uid);
      if (!u) return fail('unknown_unit');
      if (dry) return OK;
      const refund = sellValue(u);
      removeUnit(u);
      addCredits(refund);
      S.stats.unitsSold++;
      flush();
      emit('sold', { uid: u.uid, def: u.def, rarity: u.rarity, cell: u.cell, rot: u.rot, cells: u.cells.slice(), x: u.x, z: u.z, refund });
      return { ok: true, refund };
    }

    function upgrade(f, dry) {
      if (!active()) return fail('not_running');
      if (typeof f !== 'string' || !factionIds.includes(f)) return fail('unknown_faction');
      const cost = upgradeCost(f);
      if (S.economy.flux < cost) return fail('insufficient_flux');
      if (dry) return OK;
      S.economy.flux -= cost;
      const level = ++S.economy.factionLevels[f];
      dirty = true; flush();
      emit('upgraded', { target: f, level, cost });
      return { ok: true, level, cost };
    }
    function upgradeBeacon(dry) {
      if (!active()) return fail('not_running');
      const cost = beaconCost();
      if (S.economy.flux < cost) return fail('insufficient_flux');
      if (dry) return OK;
      S.economy.flux -= cost;
      const level = ++S.economy.beaconLevel;
      S.beacon.level = level; S.beacon.dps = beaconDps();
      emit('upgraded', { target: 'beacon', level, cost });
      return { ok: true, level, cost };
    }
    function exchange(dry) {
      if (!active()) return fail('not_running');
      if (S.economy.credits < E.exchangeCredits) return fail('insufficient_credits');
      if (dry) return OK;
      spendCredits(E.exchangeCredits);
      addFlux(E.exchangeFlux);
      emit('exchanged', { credits: E.exchangeCredits, flux: E.exchangeFlux });
      return { ok: true, credits: E.exchangeCredits, flux: E.exchangeFlux };
    }
    function sendNextWave(dry) {
      if (!active()) return fail('not_running');
      if (!S.wave.hasNext || !waveRow(S.wave.current + 1)) return fail('no_next_wave');
      if (dry) return OK;
      const before = S.economy.credits;
      const stip = E.stipendBase + E.stipendPerWave * (S.wave.current + 1);
      startWave(true);
      return { ok: true, wave: S.wave.current, bonus: S.economy.credits - before - stip };
    }
    function startEndless(dry) {
      if (S.phase !== 'victory') return fail('not_victory');
      if (dry) return OK;
      S.phase = 'endless';
      S.wave.endless = true; S.wave.hasNext = true;
      nextWaveTick = S.tick + cadenceTicks;
      S.wave.nextIn = W.cadence;
      emit('endlessStart', { wave: S.wave.current });
      return { ok: true, wave: S.wave.current };
    }

    // =====================================================================================
    // Queries
    // =====================================================================================
    function unitStats(uid) {
      const u = getUnitArg(uid);
      if (!u) return null;
      const fx = u.fx;
      const damage = u.spec.damage * u.dmgMult;
      const attackSpeed = u.spec.attackSpeed * u.spdMult;
      const targets = fx.multishot ? fx.multishot.count : 1;
      const cc = (fx.crit ? fx.crit.chance : 0) + u.critAdd, cm = fx.crit ? fx.crit.mult : 2;
      const next = ranks[u.rank + 1];
      return {
        uid: u.uid, def: u.def, name: u.name, rarity: u.rarity, faction: u.faction, damageType: u.dtype,
        damage, attackSpeed, range: u.range, targets,
        dps: damage * attackSpeed * targets * (1 + Math.min(1, cc) * (cm - 1)),
        dmgMult: u.dmgMult, spdMult: u.spdMult, rank: u.rank, rankName: u.rankName, kills: u.kills,
        nextRankKills: next ? next.kills : null, damageDealt: u.damageDealt, sellValue: sellValue(u),
        pinnedIngredient: pinnedDefs.has(u.def),
      };
    }
    function availableMerges() {
      const groups = new Map();
      for (const u of S.units) {
        const r = rarityById[u.rarity];
        if (!r.mergeInto || !drawPool[r.mergeInto].length) continue;
        let g = groups.get(u.def);
        if (!g) groups.set(u.def, g = []);
        g.push(u.uid);
      }
      const out = [];
      for (const [def, uids] of groups) {
        if (uids.length < 2) continue;
        out.push({ def, rarity: defById[def].rarity, count: uids.length, pairs: uids.length >> 1, uids, pinned: pinnedDefs.has(def) });
      }
      return out;
    }
    function craftableRecipes() {
      return data.recipes.filter(r => !selectIngredients(r).missing).map(r => r.id);
    }
    function recipeStatus(id) {
      const rec = getRecipe(id);
      if (!rec) return null;
      const ingredients = rec.ingredients.map(ing => {
        const floor = ing.minRank ? rankIdx[ing.minRank] : 0;
        let have = 0, qualified = 0;
        for (const u of S.units) if (u.def === ing.unit) { have++; if (u.rank >= floor) qualified++; }
        return { unit: ing.unit, count: ing.count, minRank: ing.minRank || null, have, qualified };
      });
      return {
        id: rec.id, result: rec.result, craftable: !selectIngredients(rec).missing,
        pinned: S.pinned.includes(rec.id), crafted: S.stats.recipesCrafted[rec.id] || 0, ingredients,
      };
    }
    function setProgress() {
      const { counts, fc, total } = boardCounts();
      const keys = new Set(S.activeSets.map(a => a.id));
      return data.sets.map(set => {
        const o = { id: set.id, name: set.name, type: set.type, active: keys.has(set.id), have: 0, need: 0, detail: null };
        if (set.type === 'sameUnit') {
          let best = null, bc = 0;
          for (const d of data.units) if ((counts[d.id] || 0) > bc) { bc = counts[d.id]; best = d.id; }
          o.have = bc; o.need = set.count; o.detail = { def: best };
        } else if (set.type === 'factions') {
          o.have = Math.min(...factionIds.map(f => fc[f])); o.need = set.each; o.detail = { counts: Object.assign({}, fc) };
        } else if (set.type === 'unitCount') {
          o.have = total; o.need = set.count;
        } else if (set.type === 'squad') {
          const present = set.units.filter(id => counts[id] > 0);
          o.have = present.length; o.need = set.units.length;
          o.detail = { present, missing: set.units.filter(id => !(counts[id] > 0)) };
        }
        return o;
      });
    }
    function nextWavePreview() {
      const w = S.wave.current + 1;
      if (!(S.wave.hasNext || S.phase === 'victory')) return null;
      const row = S.phase === 'victory' ? (() => { const e = S.wave.endless; S.wave.endless = true; const r = waveRow(w); S.wave.endless = e; return r; })() : waveRow(w);
      if (!row) return null;
      const agg = new Map();
      let total = 0;
      for (const [k, n] of row.groups) {
        const c = n * (kinds[k].perSlot || 1);
        agg.set(k, (agg.get(k) || 0) + c);
        total += c;
      }
      const groups = [...agg].map(([kind, count]) => ({ kind, armor: kinds[kind].armor, count }));
      if (row.boss) total++;
      return { wave: w, groups, boss: row.boss ? { armor: row.boss.armor, hp: bossHp(w, row) } : null, baseHp: waveHp(w) * diff.hpMult, total };
    }
    function getStats() {
      let best = bestRemoved ? Object.assign({}, bestRemoved) : null;
      for (const u of S.units) if (!best || u.damageDealt > best.damage) best = { uid: u.uid, def: u.def, damage: u.damageDealt };
      return Object.assign({}, S.stats, { bestUnit: best, wave: S.wave.current });
    }

    // ---- hash ----
    const f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);
    function hash() {
      let h = 2166136261 | 0;
      const n = (v) => { f64[0] = v; h = Math.imul(h ^ u32[0], 16777619); h = Math.imul(h ^ u32[1], 16777619); };
      const str = (s) => { for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); n(s.length); };
      n(S.tick); n(rng.state); n(S.economy.credits); n(S.economy.flux); n(S.economy.beaconLevel);
      for (const f of factionIds) n(S.economy.factionLevels[f]);
      n(S.wave.current); n(nextWaveTick); n(S.enemyCount); str(S.phase);
      for (const u of S.units) { n(u.uid); str(u.def); n(u.cell); n(u.rot); for (const c of u.cells) n(c); n(u.kills); n(u.cd); n(u.damageDealt); }
      for (const e of S.enemies) { n(e.id); str(e.kind); n(e.hp); n(e.s); n(e.slow); n(e.burnT); n(e.shred); }
      for (const p of S.projectiles) { n(p.id); n(p.x); n(p.z); }
      n(S.stats.kills); str(S.pinned.join(','));
      return h >>> 0;
    }

    // ---- debug ----
    const debug = {
      spawnEnemy(kind, o) {
        o = o || {};
        return spawnEnemy(kind, o.wave || Math.max(1, S.wave.current), o.s || 0, o.armor, o.hp, o.speedMult);
      },
      // cell = the footprint's first cell; o.rot turns it. null when it does not fit.
      placeUnit(defId, cell, o) {
        const def = defById[defId];
        if (!def || !G.isBuildable(cell)) return null;
        const pl = makePlacement(cell, def.footprint, (o && o.rot) | 0);
        if (!pl || G.staticFit(pl.cells) || !cellsFree(pl.cells, null)) return null;
        const u = placeUnit(def, pl);
        if (o && o.kills) { u.kills = o.kills; u.rank = rankForKills(u.kills); u.rankName = ranks[u.rank].id; }
        flush();
        return u;
      },
      setKills(uid, k) {
        const u = getUnitArg(uid); if (!u) return false;
        u.kills = k; u.rank = rankForKills(k); u.rankName = ranks[u.rank].id; dirty = true; flush(); return true;
      },
      setCredits(n) { S.economy.credits = n; },
      setFlux(n) { S.economy.flux = n; },
      killEnemy(id) {
        const e = S.enemies.find(x => x.id === id && x.alive);
        if (!e) return false;
        killEnemy(e, null); return true;
      },
      rollTicket(tier) { const t = ticketById[tier]; return t ? rollTicket(t, null).id : null; },
      startWave(nw) {
        if (typeof nw === 'number' && nw >= 1) S.wave.current = nw - 1;
        return startWave(false);
      },
      setNoLose(v) { noLose = !!v; },
      setWavesPaused(v) { wavesPaused = !!v; },
      setBeaconPaused(v) { beaconPaused = !!v; },
      clearEnemies() {
        for (const e of S.enemies) if (e.alive) { e.alive = false; bucketRemove(e); S.enemyCount--; }
        compact();
      },
      rng,
    };

    // first recalc
    flush();
    S.beacon.dps = beaconDps();

    const can = {
      buyTicket: (t) => buyTicket(t, true),
      move: (u, c, r) => move(u, c, r, true),
      rotate: (u) => rotate(u, true),
      merge: (u, p) => merge(u, p, true),
      mergeAll: () => mergeAll(true),
      craft: (r) => craft(r, true),
      pinRecipe: (r) => pinRecipe(r, true),
      unpinRecipe: (r) => unpinRecipe(r, true),
      sell: (u) => sell(u, true),
      upgrade: (f) => upgrade(f, true),
      upgradeBeacon: () => upgradeBeacon(true),
      exchange: () => exchange(true),
      sendNextWave: () => sendNextWave(true),
      startEndless: () => startEndless(true),
    };

    return {
      state: S, data, geo: G, dt: DT,
      step, on, off, hash,
      buyTicket: (t) => buyTicket(t, false),
      move: (u, c, r) => move(u, c, r, false),
      rotate: (u) => rotate(u, false),
      placementFor: (uid, cell, rot) => { const u = getUnitArg(uid); return u ? makePlacement(cell, u.shape, rot === undefined ? u.rot : rot) : null; },
      suggestPlacement, placementScores,
      findPlacement: (shape) => { const p = findPlacement(shape, null, null); return p ? { anchor: p.anchor, rot: p.rot, cells: p.cells.slice(), x: p.x, z: p.z } : null; },
      merge: (u, p) => merge(u, p, false),
      mergeAll: () => mergeAll(false),
      craft: (r) => craft(r, false),
      pinRecipe: (r) => pinRecipe(r, false),
      unpinRecipe: (r) => unpinRecipe(r, false),
      sell: (u) => sell(u, false),
      upgrade: (f) => upgrade(f, false),
      upgradeBeacon: () => upgradeBeacon(false),
      exchange: () => exchange(false),
      sendNextWave: () => sendNextWave(false),
      startEndless: () => startEndless(false),
      can,
      getUnit: (uid) => getUnitArg(uid),
      unitAt: (cell) => (G.isBuildable(cell) ? S.board[cell] : null),
      unitStats, availableMerges, craftableRecipes, recipeStatus,
      isPinnedIngredient: (d) => pinnedDefs.has(d),
      activeSets: () => S.activeSets.slice(),
      setProgress, nextWavePreview, getStats,
      upgradeCost: (f) => (factionIds.includes(f) ? upgradeCost(f) : null),
      beaconCost, beaconDps,
      ticketCost: (t) => (ticketById[t] ? ticketById[t].def.cost : null),
      debug,
    };
  }

  LO.buildGeometry = buildGeometry;
  LO.damageMult = damageMult;
  LO.rankForKills = rankForKills;
  LO.unitBaseDps = unitBaseDps;
  LO.validateData = validateData;
  LO.createGame = createGame;
})();


