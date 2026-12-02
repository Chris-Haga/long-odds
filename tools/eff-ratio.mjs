// Mean effective/raw DPS ratio at waves 15, 25, 35 for a bot, v2 maps vs v1 rules.
import { loadLO } from '../test/load.mjs';
import { makeBot } from '../test/bot.mjs';
const LO = loadLO();
const bt = +(process.argv[2] || 155);
LO.data.mapgen.buildTarget = bt; LO.data.mapgen.coverageTol = 0.15;
function ratio(bot, v1, mapSeed, seed) {
  const fp = LO.data.units.map((u) => u.footprint), cells = LO.data.rarities.map((r) => r.cells);
  if (v1) { LO.data.units.forEach((u) => { u.footprint = '1'; }); LO.data.rarities.forEach((r) => { r.cells = [1, 5]; }); }
  const g = LO.createGame({ seed, mapSeed: v1 ? 'legacy' : mapSeed });
  const act = makeBot(LO, g, bot); let t = 0; const out = {};
  while (g.state.phase === 'playing' && g.state.wave.current < 36) {
    if (t++ % 10 === 0) act(); g.step();
    const w = g.state.wave.current;
    if ((w === 15 || w === 25 || w === 35) && !out[w]) {
      const G = g.geo, p = {}; let d = 0, e = 0;
      for (const u of g.state.units) { const st = g.unitStats(u.uid); let h = 0; for (let i = 0; i < 200; i++) { G.pathPoint(i * G.pathLength / 200, p); if ((p.x - u.x) ** 2 + (p.z - u.z) ** 2 <= u.range * u.range) h++; } d += st.dps; e += st.dps * h / 200; }
      out[w] = e / d;
    }
  }
  if (v1) { LO.data.units.forEach((u, i) => { u.footprint = fp[i]; }); LO.data.rarities.forEach((r, i) => { r.cells = cells[i]; }); }
  return out;
}
for (const bot of ['basic', 'planner']) for (const v1 of [true, false]) {
  const acc = { 15: [], 25: [], 35: [] };
  for (let i = 1; i <= 8; i++) { const r = ratio(bot, v1, 'bal' + i, i); for (const k in r) acc[k].push(r[k]); }
  console.log(bot.padEnd(8), v1 ? 'v1' : 'v2', Object.keys(acc).map((k) => 'w' + k + ' ' + (acc[k].reduce((a, b) => a + b, 0) / acc[k].length).toFixed(3)).join('  '));
}
