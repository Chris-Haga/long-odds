// Coverage profile at several ranges: mean over buildable cells and mean of the top 15%.
// node tools/coverage-probe.mjs '{"legGap":7}' ...
import { loadLO } from '../test/load.mjs';
const LO = loadLO();
const P = LO.data.mapgen, base = { ...P };
const R = [3, 4.5, 5.5];
function prof(m) {
  const P2 = m.road, n = P2.length / 2, out = [];
  for (const r of R) {
    const v = [];
    for (let c = 0; c < m.kind.length; c++) {
      if (m.kind[c] !== LO.CELL.BUILD) continue;
      const x = m.gridMinX + (c % m.cols) + 0.5, z = m.gridMinZ + ((c / m.cols) | 0) + 0.5;
      let h = 0; for (let i = 0; i < n; i += 4) { const dx = P2[i * 2] - x, dz = P2[i * 2 + 1] - z; if (dx * dx + dz * dz <= r * r) h++; }
      v.push(h / Math.ceil(n / 4));
    }
    v.sort((a, b) => b - a);
    const top = v.slice(0, Math.max(1, Math.round(v.length * 0.15)));
    out.push((v.reduce((a, b) => a + b, 0) / v.length).toFixed(3) + '/' + (top.reduce((a, b) => a + b, 0) / top.length).toFixed(3));
  }
  return out;
}
console.log('legacy  ', 'r' + R.join(' r') + ' (mean/top15%)', prof(LO.legacyMap()).join('  '));
for (const a of process.argv.slice(2)) {
  const o = JSON.parse(a);
  Object.assign(P, base, o, { coverageTol: 99, coverageMaxRatio: 99, buildTolerance: 999, minPlacements: 0, minPlacements5: 0 });
  const acc = R.map(() => [0, 0]); let n = 0;
  for (let s = 1; s <= 40; s++) { const r = LO.generateMap(s, 0); if (!r.map) continue; n++; prof(r.map).forEach((t, i) => { const [m, tp] = t.split('/').map(Number); acc[i][0] += m; acc[i][1] += tp; }); }
  console.log(a.padEnd(50), acc.map(([m, t]) => (m / n).toFixed(3) + '/' + (t / n).toFixed(3)).join('  '));
}
