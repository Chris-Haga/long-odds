// Generate maps for many seeds and report pass rates, failure reasons and stats.
// node tools/mapgen-report.mjs [count] [--known]
import { loadLO } from '../test/load.mjs';
const LO = loadLO();
const N = +process.argv[2] || 200;
const leg = LO.legacyMap();
console.log('legacy: buildable', leg.stats.buildable, 'coverage', leg.stats.coverage.toFixed(4), 'max', leg.stats.coverageMax.toFixed(3), 'L', leg.stats.pathLength.toFixed(2));
const fails = {}; let ok = 0, attempts = 0; const stats = []; const known = [];
const t0 = Date.now();
for (let s = 1; s <= N; s++) {
  let got = null;
  for (let a = 0; a < LO.data.mapgen.tries; a++) {
    attempts++;
    const r = LO.generateMap(s, a);
    if (r.map) { got = r.map; break; }
    const k = r.fail.split(':')[0]; fails[k] = (fails[k] || 0) + 1;
    if (k === 'coverage' || k === 'build_count') (fails[k + '_vals'] = fails[k + '_vals'] || []).push(+r.fail.split(':')[1]);
  }
  if (got) { ok++; stats.push(got.stats); if (got.attempt === 0 && known.length < 12) known.push([s, 0]); }
}
const ms = Date.now() - t0;
const q = (arr, f) => { const v = arr.map(f).sort((a, b) => a - b); return [v[0], v[v.length >> 1], v[v.length - 1]].map((x) => +x.toFixed(3)); };
console.log(`seeds ${N}: ok ${ok}, attempts ${attempts} (${(attempts / N).toFixed(1)}/seed), ${(ms / attempts).toFixed(1)} ms/attempt`);
for (const k of Object.keys(fails)) if (!k.endsWith('_vals')) console.log('  fail', k, fails[k]);
for (const k of ['coverage_vals', 'build_count_vals']) if (fails[k]) { const v = fails[k].sort((a, b) => a - b); console.log('  ', k, 'min', v[0], 'med', v[v.length >> 1], 'max', v[v.length - 1]); }
if (stats.length) {
  console.log('  buildable min/med/max', q(stats, (s) => s.buildable));
  console.log('  coverage  min/med/max', q(stats, (s) => s.coverage));
  console.log('  covMax    min/med/max', q(stats, (s) => s.coverageMax));
  console.log('  length    min/med/max', q(stats, (s) => s.pathLength));
}
if (process.argv.includes('--known')) console.log('knownGood:', JSON.stringify(known));
