// Per-map features vs planner/normal win rate from a balance JSON. node tools/map-features.mjs test/balance-v2.json
import fs from 'node:fs';
import { loadLO } from '../test/load.mjs';
const LO = loadLO();
const res = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).filter((r) => r.bot === 'planner' && r.difficulty === 'normal');
const maps = [...new Set(res.map((r) => r.mapSeed))];
function feat(m) {
  const P = m.road, n = P.length / 2, out = {};
  for (const r of [3, 4.5]) {
    const v = [];
    for (let c = 0; c < m.kind.length; c++) {
      if (m.kind[c] !== LO.CELL.BUILD) continue;
      const x = m.gridMinX + (c % m.cols) + 0.5, z = m.gridMinZ + ((c / m.cols) | 0) + 0.5;
      let h = 0, t = 0; for (let i = 0; i < n; i += 4) { t++; const dx = P[i * 2] - x, dz = P[i * 2 + 1] - z; if (dx * dx + dz * dz <= r * r) h++; }
      v.push(h / t);
    }
    v.sort((a, b) => b - a);
    out['mean' + r] = v.reduce((a, b) => a + b, 0) / v.length;
    out['top' + r] = v.slice(0, 20).reduce((a, b) => a + b, 0) / 20;
  }
  out.L = m.stats.pathLength;
  out.O = LO.mapPlacementCount(m, 'O'); out.P5 = LO.mapPlacementCount(m, 'P5');
  let lv = [0, 0, 0, 0]; for (let c = 0; c < m.kind.length; c++) if (m.kind[c] === LO.CELL.BUILD) lv[m.level[c]]++;
  out.lv1 = lv[1];
  return out;
}
const rows = maps.map((ms) => { const rs = res.filter((r) => r.mapSeed === ms); return { ms, win: rs.filter((r) => r.win).length / rs.length, ...feat(LO.createMap(ms)) }; });
const keys = Object.keys(rows[0]).filter((k) => k !== 'ms' && k !== 'win');
const corr = (k) => { const xs = rows.map((r) => r[k]), ys = rows.map((r) => r.win); const mx = xs.reduce((a, b) => a + b) / xs.length, my = ys.reduce((a, b) => a + b) / ys.length; let sxy = 0, sxx = 0, syy = 0; for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; } return sxy / Math.sqrt(sxx * syy); };
rows.sort((a, b) => a.win - b.win);
for (const r of rows) console.log(r.ms.padEnd(6), (100 * r.win).toFixed(0).padStart(3) + '%', keys.map((k) => k + ' ' + (+r[k]).toFixed(k.startsWith('mean') || k.startsWith('top') ? 3 : 1)).join('  '));
console.log('correlation with win:', keys.map((k) => k + ' ' + corr(k).toFixed(2)).join('  '));
