// Per-wave trace of one planner run: v2 map vs v1 rules. node tools/compare-run.mjs mapSeed seed
import { loadLO } from '../test/load.mjs';
import { makeBot } from '../test/bot.mjs';
const LO = loadLO();
const [mapSeed = 'bal1', seed = 1, bt] = process.argv.slice(2);
if (bt) LO.data.mapgen.buildTarget = +bt;
function trace(v1) {
  const saveFp = LO.data.units.map((u) => u.footprint), saveCells = LO.data.rarities.map((r) => r.cells);
  if (v1) { LO.data.units.forEach((u) => { u.footprint = '1'; }); LO.data.rarities.forEach((r) => { r.cells = [1, 5]; }); }
  const g = LO.createGame({ seed: +seed, mapSeed: v1 ? 'legacy' : mapSeed, difficulty: 'normal' });
  const act = makeBot(LO, g, 'planner');
  const rows = [];
  let t = 0, w = 0, peak = 0;
  while (g.state.phase === 'playing') {
    if (t++ % 10 === 0) act();
    g.step();
    peak = Math.max(peak, g.state.enemyCount);
    if (g.state.wave.current !== w) {
      w = g.state.wave.current;
      const S = g.state;
      const G = g.geo, p = {}, N = 200;
      let dps = 0, eff = 0;
      for (const u of S.units) { const st = g.unitStats(u.uid); if (!st) continue; dps += st.dps; let h = 0; for (let i = 0; i < N; i++) { G.pathPoint(i * G.pathLength / N, p); if ((p.x - u.x) ** 2 + (p.z - u.z) ** 2 <= u.range * u.range) h++; } eff += st.dps * h / N; }
      rows.push({ w, units: S.units.length, dps: Math.round(dps), eff: Math.round(eff), peak, cr: S.economy.credits, kills: S.stats.kills });
      peak = 0;
    }
  }
  if (v1) { LO.data.units.forEach((u, i) => { u.footprint = saveFp[i]; }); LO.data.rarities.forEach((r, i) => { r.cells = saveCells[i]; }); }
  return { rows, end: g.state.wave.current, reason: g.state.result && g.state.result.reason, dmg: g.getStats().damageByUnit };
}
const a = trace(false), b = trace(true);
console.log('wave | v2 units dps effDps peak | v1 units dps effDps peak');
for (let i = 0; i < Math.max(a.rows.length, b.rows.length); i += 2) {
  const x = a.rows[i] || {}, y = b.rows[i] || {};
  console.log(String(x.w || y.w).padStart(4), '|', String(x.units ?? '').padStart(3), String(x.dps ?? '').padStart(7), String(x.eff ?? '').padStart(6), String(x.peak ?? '').padStart(4), '|', String(y.units ?? '').padStart(3), String(y.dps ?? '').padStart(7), String(y.eff ?? '').padStart(6), String(y.peak ?? '').padStart(4));
}
console.log('v2 end', a.end, a.reason, ' v1 end', b.end, b.reason);
