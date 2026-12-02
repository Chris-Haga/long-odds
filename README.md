# Long Odds

A tower-defence lottery game in one HTML file. You can't choose your defenders: pull tickets, merge
what you get, and hold the island. Enemies (the Drift) come ashore through a portal on the west dock,
walk a winding lane up and down the island's cubes and ramps, and step through a portal on the east
dock straight back to the start. If too many are alive at once, the island falls.

Every run builds a new island from its seed.

Source: https://github.com/Chris-Haga/long-odds (MIT licensed: fork it, change it, share your version).

## Remix it

1. Fork this repo (or download it) and open the folder.
2. Change something: numbers in `src/data.js`, looks in `src/world.js`, rules in `src/sim.js`.
   An AI coding assistant works well here; point it at this README and the header comments in
   `src/sim.js` and `src/data.js`.
3. `node tools/build.mjs`, then open `dist/long-odds.html` in a browser (or `node tools/serve.mjs`).
4. Share it: publish `dist/long-odds.html` anywhere that hosts a single HTML file, or open a pull
   request here.

## Run it

Needs Node 18 or newer. No packages to install.

| Command | What it does |
|---|---|
| `node tools/build.mjs` | Builds `dist/long-odds.html` from `src/` (module order in `src/modules.json`) |
| `node tools/serve.mjs` | Serves `dist/` on http://localhost:5177 |
| `node --test test/sim.test.mjs` | Sim and map-generator tests |
| `node test/balance.mjs --maps 20 --seeds 200` | Bot balance run on random maps (worker threads, about 8 minutes) |
| `node tools/mapgen-report.mjs 300` | Generator pass rates and map stats |
| `node tools/mapgen-ascii.mjs <seed>` | Prints one map as text: kinds on the left, cube heights on the right |
| `node tools/mapgen-sweep.mjs '{"legGap":7}'` | Raw map stats for generator settings you want to try |

`dist/long-odds.html` is the whole game: open it in a browser, or publish it anywhere that serves a
file. Scripts load from cdnjs (three.js r128), fonts from Google Fonts; nothing else.

## Where things live

| File | What it holds |
|---|---|
| `src/data.js` | Everything you'd tune: units, waves, tickets, recipes, enemy stats, and `mapgen` (the island generator's settings). Its header has the current balance results. |
| `src/mapgen.js` | The island generator (pure, seeded) |
| `src/sim.js` | The game rules: a pure, deterministic 30 Hz simulation. Its header documents the whole API. |
| `src/world.js` | How the island looks: terrain, lane, water, portals, trees and props, islets, cloud shadows. Colours are in `PAL` at the top. |
| `src/scene.js`, `src/render.js` | three.js scene, effects, and drawing the sim each frame |
| `src/models.js` | Procedural low-poly models for units, enemies and props; lighting in `STYLE` |
| `src/ui.js`, `src/body.html`, `src/style.css` | HUD, menus, input |
| `src/audio.js` | Synthesised sound |

## How islands are made

The generator follows the chained random walk of a Roblox terrain generator: a grid of cube pillars
at different heights, joined by ramps.

1. **The lane is the first chain.** It walks the grid in north, south and east steps, from the west
   edge to the east edge. Each leg keeps its direction for a few cells, then turns, and legs stay six
   cells apart so there's land to build on between them.
2. **Heights follow one rule.** Only the middle cell of three in a straight line can change height, by one
   level (66% chance), and once a run starts climbing or falling it keeps going until the next corner.
   Straight stretches become staircases of ramps; corners are always flat.
3. **The rest of the island is filled by more chains.** Each starts next to a filled cell, at about its
   height, walks the same way, and gets the same ramp rule (rarely). Tiny pits get raised.
4. **Balance checks.** Buildable cells, how much lane each cell can reach, the best spots and room
   for every unit shape are checked. A map that misses is rerolled (up to 50 tries, then a known-good
   seed).

Enemies keep one number, their distance along the lane, so the sim stays 2-D; heights are only drawn.

## Changing the game

- Tune numbers in `src/data.js`, then run `node --test test/sim.test.mjs`. If you changed anything that
  affects difficulty, run the balance bots and compare against the table in the `data.js` header.
- Map settings are in `data.mapgen`. Try them with `tools/mapgen-sweep.mjs` before running the bots.
- Visual changes (colours, trees, water) are in `src/world.js`; they never affect the game rules.
- Keep `src/sim.js`, `src/mapgen.js`, `src/rng.js` and `src/data.js` free of DOM, `Math.random` and
  `Date`: the same seed and inputs must always give the same game (the tests check this).

`PLAN.md` is the earlier v2 plan (footprints, island maps, UI ideas), kept for its notes.
