// Print maps as ASCII. node tools/mapgen-ascii.mjs seed [attempt] [--force]   (--force: show even failing attempts)
import { loadLO } from '../test/load.mjs';
const LO = loadLO();
const seed = process.argv[2] || 1, att = +(process.argv[3] || 0);
let map;
if (seed === 'legacy') map = LO.legacyMap();
else if (process.argv.includes('--force')) {
  // temporarily loosen validation to see the raw result
  const P = LO.data.mapgen; const save = { ...P };
  Object.assign(P, { coverageTol: 99, coverageMaxRatio: 99, buildTolerance: 999, minPlacements: 0, minPlacements5: 0 });
  const r = LO.generateMap(seed, att); Object.assign(P, save);
  map = r.map; if (!map) { console.log('fail', r.fail); process.exit(); }
} else map = LO.createMap(seed);
const C = LO.CELL;
const ch = { [C.WATER]: '~', [C.GROUND]: '.', [C.ROAD]: '#', [C.BEACON]: 'B', [C.ROCK]: '^', [C.POND]: 'o', [C.GROVE]: 't' };
let out = '';
for (let r = 0; r < map.rows; r++) {
  let line = '';
  for (let c = 0; c < map.cols; c++) {
    const i = r * map.cols + c, k = map.kind[i];
    line += k === C.BUILD ? String(map.level[i]) : ch[k];
  }
  out += line + '\n';
}
console.log(`seed ${map.seed} attempt ${map.attempt} ${map.cols}x${map.rows}`, map.stats ? JSON.stringify(map.stats) : '');
console.log(out);
const shapes = Object.keys(LO.data.footprints).map((s) => s + ':' + LO.mapPlacementCount(map, s)).join(' ');
console.log(shapes);
