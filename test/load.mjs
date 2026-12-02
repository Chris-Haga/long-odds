// Load the pure modules (rng, data, mapgen, sim) into this Node context. Returns globalThis.LO.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
export const SRC = path.join(here, '..', 'src');
export function loadLO(mods = ['rng.js', 'data.js', 'mapgen.js', 'sim.js']) {
  if (!globalThis.LO || !globalThis.LO.createGame) {
    for (const m of mods) {
      if (!fs.existsSync(path.join(SRC, m))) continue;
      vm.runInThisContext(fs.readFileSync(path.join(SRC, m), 'utf8'), { filename: m });
    }
  }
  return globalThis.LO;
}
