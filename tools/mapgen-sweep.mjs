// node tools/mapgen-sweep.mjs '{"buildMaxIn":5}' '{"buildMaxIn":6}' ...   raw stats with validation loosened
import { loadLO } from '../test/load.mjs';
const LO = loadLO();
const P = LO.data.mapgen, base = { ...P };
const sets = process.argv.slice(2).map((s) => JSON.parse(s));
if (!sets.length) sets.push({});
for (const o of sets) {
  Object.assign(P, base, o, { coverageTol: 99, coverageMaxRatio: 99, buildTolerance: 999, minPlacements: 0, minPlacements5: 0 });
  const cov = [], bc = [], lv = [0, 0, 0, 0], plO = [], plX = [], plI4 = [], ratio = []; let fails = 0;
  for (let s = 1; s <= 80; s++) {
    const r = LO.generateMap(s, 0);
    if (!r.map) { fails++; continue; }
    const m = r.map; cov.push(m.stats.coverage); bc.push(m.stats.buildable); ratio.push(m.stats.coverageMax / m.stats.coverage);
    for (let c = 0; c < m.kind.length; c++) if (m.kind[c] === LO.CELL.BUILD) lv[m.level[c]]++;
    plO.push(LO.mapPlacementCount(m, 'O')); plX.push(LO.mapPlacementCount(m, 'X5')); plI4.push(LO.mapPlacementCount(m, 'I4'));
  }
  const med = (a) => { const v = a.slice().sort((x, y) => x - y); return v.length ? +v[v.length >> 1].toFixed(3) : NaN; };
  const p = (a, q) => { const v = a.slice().sort((x, y) => x - y); return v.length ? +v[Math.floor(q * (v.length - 1))].toFixed(3) : NaN; };
  const inBand = cov.filter((c) => Math.abs(c - base.coverageRef) <= base.coverageTol * base.coverageRef).length;
  const tot = lv.reduce((a, b) => a + b, 0);
  console.log(JSON.stringify(o), `| fail ${fails} cov p10/50/90 ${p(cov, .1)}/${med(cov)}/${p(cov, .9)} inBand ${inBand} | build p10/50/90 ${p(bc, .1)}/${med(bc)}/${p(bc, .9)} | maxRatio ${med(ratio)} | lv ${lv.slice(1).map((x) => Math.round(100 * x / tot)).join('/')}% | O ${p(plO, .1)} X5 ${p(plX, .1)} I4 ${p(plI4, .1)}`);
}
