# Long Odds v2: working copy

Source lives in `src/` (split from `long-odds-current.html`); the build reassembles one self-contained HTML file. No dependencies beyond Node 18+.

| Command | What it does |
|---|---|
| `node tools/build.mjs` | Builds `dist/long-odds.html` from `src/` (module order in `src/modules.json`) |
| `node tools/serve.mjs` | Serves `dist/` on http://localhost:5177 |
| `node --test test/sim.test.mjs` | Sim and map-generator unit tests |
| `node test/balance.mjs --maps 20 --seeds 200` | Bot balance run on random maps (worker threads); `--v1` runs the old rules on the old board |
| `node tools/mapgen-report.mjs 300` | Generator pass rates and map stats |
| `node tools/mapgen-ascii.mjs <seed>` | Prints one map as text (digits = buildable terrace level, `#` road, `~` water) |

Pure modules (no DOM): `rng.js`, `data.js`, `mapgen.js`, `sim.js`. Their API is documented in the header comment of `sim.js` and `mapgen.js`.
