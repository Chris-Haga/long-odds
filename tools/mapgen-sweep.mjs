// node tools/mapgen-sweep.mjs '{"buildMax":3.5}' '{"legGap":4}' ...   raw stats with validation loosened
import { loadLO } from '../test/load.mjs';
const LO = loadLO();
const P = LO.data.mapgen, base = { ...P };
const sets = process.argv.slice(2).map((s) => JSON.parse(s));
if (!sets.length) sets.push({});
for (const o of sets) {
  Object.assign(P, base, o, { coverageTol: 99, coverageMaxRatio: 99, buildTolerance: 999, minPlacements: 0, minPlacements5: 0, premiumMin: 0 });
  const cov = [], bc = [], prem = [], ramps = [], lv = [0, 0, 0, 0, 0, 0], plO = [], plP5 = [], plU5 = [], ratio = []; const fails = {};
  for (let s = 1; s <= 80; s++) {
    const r = LO.generateMap(s, 0);
    if (!r.map) { const k = r.fail.split(':')[0]; fails[k] = (fails[k] || 0) + 1; continue; }
    const m = r.map; cov.push(m.stats.coverage); bc.push(m.stats.buildable); ratio.push(m.stats.coverageMax / m.stats.coverage); prem.push(m.stats.premium); ramps.push(m.stats.ramps);
    for (let c = 0; c < m.kind.length; c++) if (m.kind[c] === LO.CELL.BUILD) lv[m.level[c]]++;
    plO.push(LO.mapPlacementCount(m, 'O')); plP5.push(LO.mapPlacementCount(m, 'P5')); plU5.push(LO.mapPlacementCount(m, 'U5'));
  }
  const p = (a, q) => { const v = a.slice().sort((x, y) => x - y); return v.length ? +v[Math.floor(q * (v.length - 1))].toFixed(3) : NaN; };
  const trip = (a) => `${p(a, .1)}/${p(a, .5)}/${p(a, .9)}`;
  const inBand = cov.filter((c) => Math.abs(c - base.coverageRef) <= base.coverageTol * base.coverageRef).length;
  const bOk = bc.filter((b) => Math.abs(b - base.buildTarget) <= base.buildTolerance).length;
  const tot = lv.reduce((a, b) => a + b, 0);
  console.log(JSON.stringify(o), `| fail ${JSON.stringify(fails)} | cov ${trip(cov)} inBand ${inBand} | build ${trip(bc)} ok ${bOk} | maxRatio ${p(ratio, .5)} | prem ${trip(prem)} | ramps ${trip(ramps)} | lv0-5 ${lv.map((x) => Math.round(100 * x / tot)).join('/')}% | O ${p(plO, .1)} P5 ${p(plP5, .1)} U5 ${p(plU5, .1)}`);
}
