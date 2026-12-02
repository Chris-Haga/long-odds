// Scripted headless players for balance runs. Bots only read state and call commands; they
// never draw from the game's rng, so a run is a pure function of (bot, difficulty, seed, map).
//
//   naive:   buys Bronze whenever it can. Never merges, moves, crafts or upgrades.
//   basic:   buys the ticket it can afford (Gold > Silver > Bronze, saving for Gold once it
//            has a few units), merges every pair, never moves units, crafts or upgrades.
//   planner: places every new unit where it reaches the most road, merges, pins and crafts
//            recipes, upgrades factions and the Beacon, sells spare low units when out of room.

export const BOTS = ['naive', 'basic', 'planner'];

export function playGame(LO, { bot, difficulty = 'normal', seed = 1, mapSeed, geo, maxWave = 40, every = 10 }) {
  const game = LO.createGame({ seed, difficulty, mapSeed: mapSeed === undefined ? seed : mapSeed, geo });
  const act = makeBot(LO, game, bot);
  let t = 0;
  for (;;) {
    if (t++ % every === 0) act();
    if (!game.step()) break;
    if (game.state.phase === 'victory') break;
    if (game.state.wave.current > maxWave) break;
  }
  const S = game.state;
  const win = S.phase === 'victory';
  const st = game.getStats();
  return {
    bot, difficulty, seed, mapSeed: S.mapSeed, win, wave: S.wave.current,
    reason: win ? 'victory' : S.result ? S.result.reason : 'cut',
    units: S.units.length, cellsUsed: S.units.reduce((a, u) => a + u.cells.length, 0),
    shapes: [...new Set(S.units.map((u) => u.shape))].length,
    merges: st.merges, crafted: Object.values(st.recipesCrafted).reduce((a, b) => a + b, 0),
    tickets: st.ticketsBought, drawsByRarity: st.drawsByRarity, damageByUnit: st.damageByUnit, beaconDamage: st.beaconDamage,
    noRoom: act.noRoom || 0, firstAt: act.firstAt || {},
  };
}

const OPTS = (() => { try { return JSON.parse(process.env.BOT_OPTS || '{}'); } catch (e) { return {}; } })();
export function makeBot(LO, game, kind, opts) {
  opts = Object.assign({ basicUpgrades: true, beaconLevels: 0, basicSilver: 6, basicBronze: 6, plannerSilver: 5, exchangeAt: 400, upgradeBy: 'value', sendEarly: false, swapSeat: true, makeRoom: true, makeRoomMax: 130, reseat: true, reseatTop: 12, reseatGain: 8 }, OPTS, opts || {});
  const D = LO.data, S = game.state;
  const defById = {}; D.units.forEach((d) => { defById[d.id] = d; });
  const rarIdx = {}; D.rarities.forEach((r, i) => { rarIdx[r.id] = i; });
  const firstAt = {};
  const note = (uid) => { const u = game.getUnit(uid); if (u && firstAt[u.rarity] === undefined) firstAt[u.rarity] = S.wave.current; };

  if (kind === 'naive') {
    const act = () => { while (game.buyTicket('bronze').ok); };
    act.firstAt = firstAt;
    return act;
  }

  if (kind === 'basic') {
    const act = () => {
      if (game.can.mergeAll().ok) { const r = game.mergeAll(); if (r.ok) r.results.forEach(note); }
      if (opts.basicUpgrades) {
        const n = {}; for (const u of S.units) n[u.faction] = (n[u.faction] || 0) + 1;
        const f = Object.keys(n).sort((a, b) => n[b] - n[a] || (a < b ? -1 : 1))[0];
        while (f && game.can.upgrade(f).ok) game.upgrade(f);
      }
      for (let guard = 0; guard < 20; guard++) {
        const c = S.economy.credits;
        let tier = null;
        if (c >= 50) tier = 'gold';
        else if (S.units.length < opts.basicBronze && c >= 10) tier = 'bronze';
        else if (S.wave.current < opts.basicSilver && c >= 30) tier = 'silver';
        if (!tier) break;
        const r = game.buyTicket(tier);
        if (!r.ok) { if (r.reason === 'no_room') act.noRoom = (act.noRoom || 0) + 1; break; }
        note(r.uid);
        if (game.can.mergeAll().ok) { const m = game.mergeAll(); if (m.ok) m.results.forEach(note); }
      }
    };
    act.firstAt = firstAt;
    return act;
  }

  // ---------------------------------------------------------------- planner
  let lastWave = -1;
  const place = (uid, swap) => {
    const u = game.getUnit(uid);
    if (!u) return;
    const s = game.suggestPlacement(uid, !!swap && opts.swapSeat);
    if (!s) return;
    if (s.anchor === u.cell && s.rot === u.rot) return;
    game.move(uid, s.anchor, s.rot);
  };
  const recipeProgress = (id) => {
    const st = game.recipeStatus(id);
    let have = 0, need = 0;
    for (const ing of st.ingredients) { need += ing.count; have += Math.min(ing.count, ing.qualified); }
    return have / need;
  };
  const repin = () => {
    // keep the three recipes closest to done pinned (Mythic ones once a Hidden is out)
    const scored = D.recipes.map((r) => ({ id: r.id, p: recipeProgress(r.id) + (defById[r.result].rarity === 'mythic' ? 0.15 : 0) }))
      .filter((x) => x.p >= 0.34).sort((a, b) => b.p - a.p || (a.id < b.id ? -1 : 1)).slice(0, D.tuning.maxPins).map((x) => x.id);
    for (const id of S.pinned.slice()) if (!scored.includes(id)) game.unpinRecipe(id);
    for (const id of scored) if (!S.pinned.includes(id)) game.pinRecipe(id);
  };
  const factionWeight = () => {
    const w = {};
    for (const f of D.factions) w[f.id] = 0;
    for (const u of S.units) w[u.faction] += opts.upgradeBy === 'damage' ? u.damageDealt : D.rarities[rarIdx[u.rarity]].value;
    return w;
  };
  const sellSpare = () => {
    // sell the cheapest unit that is not a pinned ingredient and has no twin to merge with
    const counts = {};
    for (const u of S.units) counts[u.def] = (counts[u.def] || 0) + 1;
    const cand = S.units.filter((u) => !game.isPinnedIngredient(u.def) && rarIdx[u.rarity] <= 1 && counts[u.def] < 2)
      .sort((a, b) => rarIdx[a.rarity] - rarIdx[b.rarity] || a.damageDealt - b.damageDealt || a.uid - b.uid);
    if (!cand.length) return false;
    return game.sell(cand[0].uid).ok;
  };
  // Make room for a draw the board refused: free the cheapest spot for the smallest shape of the
  // missing rarity by moving its occupants elsewhere, else by selling them (cheap units only).
  const G = game.geo;
  const makeRoom = (rarity) => {
    const shapes = [...new Set(D.units.filter((d) => d.rarity === rarity && !d.noTicket).map((d) => d.footprint))]
      .sort((a, b) => D.footprints[a].length - D.footprints[b].length);
    let best = null;
    for (const shape of shapes.slice(0, 2)) {
      for (const p of G.placements(shape)) {
        const occ = [...new Set(p.cells.map((c) => S.board[c]).filter(Boolean))];
        if (occ.length > 2 || occ.some((u) => rarIdx[u.rarity] > rarIdx[rarity] - 1 || rarIdx[u.rarity] >= 3 || game.isPinnedIngredient(u.def))) continue;
        const cost = occ.reduce((a, u) => a + D.rarities[rarIdx[u.rarity]].value, 0);
        if (!best || cost < best.cost) best = { p, occ, cost };
      }
    }
    if (!best || best.cost > opts.makeRoomMax) return false;
    const block = new Set(best.p.cells);
    for (const u of best.occ) {
      // relocate if any free spot outside the target exists, else sell
      const alt = G.placements(u.shape).find((q) => q.cells.every((c) => !block.has(c) && (!S.board[c] || S.board[c] === u)) && !q.cells.every((c, i) => c === u.cells[i]));
      if (!alt || !game.move(u.uid, alt.anchor, alt.rot).ok) game.sell(u.uid);
    }
    return true;
  };
  // Claim a better spot for a strong unit by moving weaker occupants (up to 3) to free spots.
  const reseat = (u) => {
    if (!u || !(u.spec.damage > 0)) return;
    const cur = game.placementScores(u.uid);
    if (!cur.length) return;
    const curScore = (cur.find((p) => p.anchor === u.cell && p.cells.every((c, i) => c === u.cells[i])) || { score: -Infinity }).score;
    for (const p of cur.slice(0, opts.reseatTop)) {
      if (p.score <= curScore + opts.reseatGain) break;
      const occ = [...new Set(p.cells.map((c) => S.board[c]).filter((o) => o && o !== u))];
      if (occ.length > 3 || occ.some((o) => o.ri >= u.ri || game.isPinnedIngredient(o.def) && o.ri >= 3)) continue;
      const block = new Set(p.cells);
      const plan = [];
      const taken = new Set();
      let ok = true;
      for (const o of occ) {
        const alt = G.placements(o.shape).find((q) => q.cells.every((c) => !block.has(c) && !taken.has(c) && (!S.board[c] || S.board[c] === o || S.board[c] === u)));
        if (!alt) { ok = false; break; }
        alt.cells.forEach((c) => taken.add(c));
        plan.push([o, alt]);
      }
      if (!ok) continue;
      // u's old cells may be the landing spot of an occupant: move u out of the way first is not
      // possible while p is occupied, so occupants landing on u's cells go last
      const uCells = new Set(u.cells);
      plan.sort((a, b2) => (a[1].cells.some((c) => uCells.has(c)) ? 1 : 0) - (b2[1].cells.some((c) => uCells.has(c)) ? 1 : 0));
      const late = [];
      for (const [o, alt] of plan) { if (alt.cells.some((c) => uCells.has(c))) { late.push([o, alt]); continue; } if (!game.move(o.uid, alt.anchor, alt.rot).ok) { ok = false; break; } }
      if (!ok) continue;
      if (late.length) {
        // park u is impossible; only proceed if p no longer overlaps any remaining occupant
        if (late.some(([o]) => o.cells.some((c) => block.has(c)))) continue;
      }
      if (!game.move(u.uid, p.anchor, p.rot).ok) continue;
      for (const [o, alt] of late) game.move(o.uid, alt.anchor, alt.rot);
      return;
    }
  };
  const act = () => {
    const w = S.wave.current;
    if (w !== lastWave) {
      lastWave = w;
      repin();
      // once a wave, re-seat the strongest units first
      const order = S.units.slice().sort((a, b) => rarIdx[b.rarity] - rarIdx[a.rarity] || a.uid - b.uid);
      for (const u of order.slice(0, 24)) { place(u.uid, true); if (opts.reseat) reseat(game.getUnit(u.uid)); }
    }
    // craft
    for (const id of game.craftableRecipes()) {
      const r = game.craft(id);
      if (r.ok) { note(r.uid); place(r.uid); repin(); }
    }
    // merge
    if (game.can.mergeAll().ok) {
      const r = game.mergeAll();
      if (r.ok) for (const uid of r.results) { note(uid); place(uid); }
    }
    // upgrades: Beacon first two levels, then the faction holding the most value
    for (let guard = 0; guard < 6; guard++) {
      if (S.economy.beaconLevel < opts.beaconLevels && game.can.upgradeBeacon().ok) { game.upgradeBeacon(); continue; }
      const fw = factionWeight();
      const f = Object.keys(fw).sort((a, b) => fw[b] - fw[a] || (a < b ? -1 : 1))[0];
      if (game.can.upgrade(f).ok) { game.upgrade(f); continue; }
      break;
    }
    // tickets
    for (let guard = 0; guard < 20; guard++) {
      const c = S.economy.credits;
      let tier = null;
      if (c >= 50) tier = 'gold';
      else if (w <= 1 && c >= 10 && S.units.length < 4) tier = 'bronze';
      else if (w >= 1 && w < opts.plannerSilver && c >= 30) tier = 'silver';
      if (!tier) break;
      let r = game.buyTicket(tier);
      if (!r.ok && r.reason === 'no_room') {
        act.noRoom = (act.noRoom || 0) + 1;
        if (game.can.mergeAll().ok) { const m = game.mergeAll(); if (m.ok) m.results.forEach((u) => place(u)); }
        else if (!(opts.makeRoom && r.rarity && makeRoom(r.rarity)) && !sellSpare()) break;
        r = game.buyTicket(tier);
      }
      if (!r.ok) break;
      note(r.uid); place(r.uid);
    }
    // spare credits late in a run become Flux
    while (S.economy.credits > opts.exchangeAt && game.can.exchange().ok) game.exchange();
    // send the next wave early when the board is quiet (bonus credits for the skipped time)
    if (opts.sendEarly && S.wave.current >= 1 && S.enemyCount < S.cap * 0.1 && !S.bosses.length && S.wave.nextIn > 8 && game.can.sendNextWave().ok) game.sendNextWave();
  };
  act.firstAt = firstAt;
  return act;
}
