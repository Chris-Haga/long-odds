// Print maps as ASCII. node tools/mapgen-ascii.mjs seed [attempt] [--force]   (--force: show even failing attempts)
// Legend: digit = buildable cell at that level, = lane (> v ^ < on lane ramps: the uphill side),
// / non-lane ramp, . open ground, ~ water, B Beacon, # rock, o pond, t grove, E / X entry / exit.
import { loadLO } from '../test/load.mjs';
const LO = loadLO();
const seed = process.argv[2] || 1, att = +(process.argv[3] || 0);
let map;
if (seed === 'legacy') map = LO.legacyMap();
else if (process.argv.includes('--force')) {
  // temporarily loosen validation to see the raw result
  const P = LO.data.mapgen; const save = { ...P };
  Object.assign(P, { coverageTol: 99, coverageMaxRatio: 99, buildTolerance: 999, minPlacements: 0, minPlacements5: 0, premiumMin: 0 });
  const r = LO.generateMap(seed, att); Object.assign(P, save);
  map = r.map; if (!map) { console.log('fail', r.fail); process.exit(); }
} else map = LO.createMap(seed);
const C = LO.CELL;
const ch = { [C.WATER]: '~', [C.GROUND]: '.', [C.ROAD]: '=', [C.BEACON]: 'B', [C.ROCK]: '#', [C.POND]: 'o', [C.GROVE]: 't', [C.RAMP]: '/' };
const arrow = ['', '^', '>', 'v', '<'];
const lv = (i) => String(map.level[i]);
let out = '', hts = '';
for (let r = 0; r < map.rows; r++) {
  let line = '', hl = '';
  for (let c = 0; c < map.cols; c++) {
    const i = r * map.cols + c, k = map.kind[i];
    let g = k === C.BUILD ? lv(i) : ch[k];
    if (k === C.ROAD && map.ramp && map.ramp[i]) g = arrow[map.ramp[i]];
    if (map.entry && i === map.entry.cell) g = 'E';
    if (map.exit && i === map.exit.cell) g = 'X';
    line += g;
    hl += k === C.WATER ? '~' : (map.ramp && map.ramp[i] ? arrow[map.ramp[i]] : lv(i));
  }
  out += line + '   ' + hl + '\n';
}
console.log(`seed ${map.seed} attempt ${map.attempt} ${map.cols}x${map.rows}`, map.stats ? JSON.stringify(map.stats, (k, v) => typeof v === 'number' ? +v.toFixed(3) : v) : '');
console.log('kinds' + ' '.repeat(Math.max(0, map.cols - 2)) + 'heights (ramp arrows point uphill)');
console.log(out);
const shapes = Object.keys(LO.data.footprints).map((s) => s + ':' + LO.mapPlacementCount(map, s)).join(' ');
console.log(shapes);
