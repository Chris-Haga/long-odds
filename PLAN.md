# Long Odds v2: implementation plan

Audience: the implementing agent (Opus 5.5). Read this top to bottom before touching code.

- Live artifact: https://claude.ai/artifact/RNYvbCuqfRN2JZ8savSLeu (publish v2 to this same URL)
- Current source: `long-odds-current.html` (single file, 9,881 lines, 568 KB)
- Art reference: `reference-art-style.webp` (a different game; borrow its *style language* only, never its name, logo, or layout verbatim)

## 1. What the owner asked for

| # | Feedback | Where it lands |
|---|---|---|
| 1 | Art style like the reference screenshot | Section 6 (world) and 7 (UI skin) |
| 2 | Far more UI polish | Section 7 |
| 3 | Merging should feel special: camera moves, effects | Section 8 |
| 4 | Odd pulse on the centre object; tone it back, unclear purpose | Section 9 |
| 5 | Layout is confusing, resources hard to read; must be guessable at a glance | Section 7 |
| 6 | Tower footprints are all 1x1; want Tetris-like shapes | Section 5 |
| 7 | Map should feel natural (valleys, peaks, not a square) and be random every run | Section 4 |

## 2. What exists today (verified in the source)

The file is seven modules concatenated in one `<script>`, split by `/* ===== name.js ===== */` markers:

| Module | Lines | Role |
|---|---|---|
| CSS + DOM | 1-862 | Dark navy sci-fi HUD: top bar, enemy meter, left column, hidden drawer, bottom dock |
| `rng.js` | 866 | mulberry32, seeded |
| `data.js` | 949 | Tuning, 48 units, 40 waves, recipes, sets |
| `sim.js` | 1599 | Pure deterministic sim, 30 Hz. Good API reference in its header comment (1600-1773); read that first |
| `models.js` | 3273 | Procedural low-poly kit, vertex colours, `STYLE` constants |
| `scene.js` | 4891 | three.js r128 scene: slab, track shader, beacon, gate, particles, hand-written bloom, camera fit |
| `audio.js` | 6332 | WebAudio synth |
| `render.js` | 7670 | Binds sim events to scene; merge/craft handlers at 7857-7882 |
| `ui.js` | 8198 | DOM HUD, input, coach marks, layout |
| `main.js` | 9607 | Boot, fixed-step loop, storage |

Facts that shape this plan:

- **Board is a hard-coded rectangle.** `data.board` is 12 x 7 cells; enemies loop forever on a rounded-rectangle ring one cell outside it (`buildGeometry`, line 1781). The ring is about 43.4 cells long; 82 cells are buildable.
- **Geometry is a global built once at load** (`LO.geometry`, line 3264), with no seed. It is read directly from sim, render, ui and main (about 17 call sites; grep `LO.geometry`).
- **One unit = one cell.** `state.board[cell]` holds a unit or null; `unit.cell` is a single index; `move` swaps.
- **The centre object is the Beacon.** Every 4 s it burns every enemy on the track (`data.beacon`, sim line 2730). The visual is loud: core flare, a full-board shockwave (`pulse` mesh, 5417), a whole-track flash and a runner lap (`updateBeacon`, 5836), plus a sound. Nothing on screen says what it does.
- **Merge presentation is 0.24 s:** two ghosts slide together, then `celebrate()` (7819) fires particles and a ring. Camera never moves below Legendary; above, it is a small shake.
- **Camera is fixed**, 15 degrees off vertical, yaw 0 or 90 only (`frame()`, 5689). No orbit, zoom or pan.
- **Resources are two 17 px numbers** tagged "CR" and "FX" in the top bar. Upgrades, recipes and sets are in a drawer that is closed by default. Dock buttons carry keyboard glyphs and mono sub-labels.
- **The scene already takes an abstract path** (`sceneGeom`, 7717: `pointAt`, `tangentAt`) and samples it (`sampleTrack`), so a non-rectangular road is feasible without rewriting the track mesh code.
- **Balance was tuned with bots** (`test/balance.mjs`, `src/bot.js`, referenced in the `data.js` header). Those files are not in the bundle.

## 3. Step 0: project setup

1. Ask the owner whether the original multi-file project (with `src/` and `test/`) still exists. If yes, work there.
2. If not, split `long-odds-current.html` on the module markers into `src/*.js`, `src/style.css`, `src/body.html`, and add a tiny Node build script that concatenates them back into one HTML file. No bundler, no dependencies.
3. Recreate a minimal headless harness: load `rng.js`, `data.js`, `sim.js` in Node, run a scripted bot, print median wave and win rate. The sim has no DOM dependencies, and `game.can.*` dry-runs make a greedy bot short to write. This harness is required for sections 4 and 5; do not skip it.
4. Record a baseline: `LO.validateData(LO.data)` is `[]`, and the win-rate table in the `data.js` header reproduces roughly.

Hard constraints for the whole job:

- Ships as one HTML file. Scripts only from cdnjs (three.js r128 stays; do not upgrade). Fonts only from Google Fonts. No image files: every texture is canvas-generated or inline SVG.
- `sim.js` stays pure and deterministic: no DOM, no `Math.random`, no `Date`.
- Keep the quality tiers, reduced-motion setting, portrait and short-landscape layouts, WebGL context-loss recovery and saved progress.
- Keep the game original: its name, units and lottery-ticket identity stay.

## 4. Random natural maps (feedback 7)

### Design

Each run gets its own map from the run seed. The road is still a closed loop (the "enemies circle until you are overrun" rule is the core of the game and stays), but it is an organic loop winding through an island with terraces.

Generator (`src/mapgen.js`, pure, seeded with its own stream `createRng(seed + ':map')` so it never disturbs gameplay rolls):

1. **Lattice.** About 20 x 14 cells. A cell is still 1 world unit.
2. **Road loop.** Closed polar curve `r(t) = R * (1 + sum a_k cos(k t + p_k))` for k = 2..5 with seeded amplitudes and phases, stretched to roughly 16:10, smoothed (Catmull-Rom), then resampled into an arc-length table. Reject and reroll if it self-intersects, if any turn radius is under 1.2 cells, or if two non-adjacent stretches come closer than 2 cells. Scale so `pathLength` is 41 to 46.
3. **Height.** The road is the valley floor (level 0). Cells get terrace levels 1 to 3 from distance-to-road plus low-frequency seeded noise, so the road visibly runs between rises. Mark some cells as scenery: rock peaks, ponds, groves.
4. **Island mask.** Organic coastline: union of everything within about 3.5 cells of the road, roughened with noise. Outside is water.
5. **Buildable cells.** Island cells that are not road, not scenery, and within 3.5 cells of the road. Cells *outside* the loop are buildable too; that is new and adds variety.
6. **Beacon.** A 2 x 1 site on the interior cell farthest from the road; flatten its neighbours.
7. **Gate.** `s = 0` is set where the road passes closest to the coast.
8. **Validate, else reroll** (up to 50 tries, then fall back to a shipped list of known-good seeds):
   - buildable cell count inside the target band (see section 5 for the number);
   - path length band above;
   - *coverage*: for range 3.0, the mean fraction of road in range of a buildable cell is within 10% of the reference value measured on today's board, and no single cell sees more than about twice the mean;
   - at least a handful of legal placements for every footprint shape.

### Code changes

- `buildGeometry` becomes `LO.buildGeometry(map)`. `pathPoint`, `pathTangent`, `closestS` read the arc-length table instead of the line/arc segment list. Add `heightAt(x, z)`, `cellLevel(cell)`, `isRoad`, `isWater`. `rangeBuckets` already samples `pathPoint`, so it keeps working.
- Geometry becomes per-game: `game.geo`. Delete the `LO.geometry` global and thread `geo` through every call site (sim 2056; render 7732; ui 8491, 8498, 9246, 9262, 9350, 9365, 9584, 9587; main 9689).
- `createGame({ seed, difficulty, mapSeed? })`. Results slip shows the map seed; add "Replay this map".
- `scene.js`: split `create()` into a persistent part (renderer, pools, batches, post) and `sc.setMap(geo)` that disposes and rebuilds terrain, road, water, props, beacon and gate transforms, shadow fit and camera fit. `main.js` calls it from `startRun` and `makeAttract`.
- Rendering lifts everything by `geo.heightAt`: units, plinths, projectiles, range rings, selection highlights. The sim stays 2D.
- Picking: replace the single ground-plane pick with a per-terrace test (intersect the ray with each level's plane from highest to lowest; accept the first hit whose cell has that level).

## 5. Tetris-shaped footprints (feedback 6)

### Design

- Shape library: 1 (single), I2, I3, L3, O, I4, L, J, S, Z, T, plus two 5-cell shapes for heroes.
- Each unit definition gets a fixed `footprint` in `data.js`, chosen to suit the model (long cannon = I3, hive = O, tree = T). A unit's shape is part of its identity and is shown on tickets, the unit card and the codex.
- Size grows with rarity, so power reads physically:

  | Rarity | Cells |
  |---|---|
  | Common | 1 (six units), 2 (three units) |
  | Uncommon | 1 to 3 |
  | Rare | 2 to 3 |
  | Epic | 3 to 4 |
  | Legendary | 4 |
  | Hidden, Mythic | 4 to 5 |

- Units rotate in 90 degree steps: R key, right-click, or a rotate button while dragging on touch.
- All cells of a footprint must be buildable, free, and on the **same terrace level**. This is what makes hills and valleys matter to placement.
- Buildable cells go up from 82 to roughly 115 to 125 so a mid-game board holds a similar number of units. Final number comes from the bot runs.

### Sim changes

- `unit.cells` (array), `unit.rot`, `unit.cell` (anchor). `state.board[c]` points to the occupying unit for every covered cell. `unit.x, unit.z` is the footprint centroid; range is measured from there. Auras use the smallest Chebyshev distance between any two cells.
- `move(uid, cell, rot)`: legal if every target cell is buildable, same level, and free or already this unit's. Swap only when both units have the same shape; otherwise `{ ok: false, reason: 'blocked' }`. Add `rotate(uid)` and `can.rotate`.
- `buyTicket`: first fit nearest the Beacon over all rotations. New failure reason `no_room` (replaces `board_full`).
- `merge` / `craft`: the result is placed by trying anchors that overlap the consumed units' cells first, then nearest fit anywhere. If nothing fits, refuse with `no_room`; `can.merge` reports it so the UI can say "No room for the result".
- `mergeAll` skips pairs that have no room and reports the count.
- Extend `validateData`: every unit has a known footprint within its rarity's size band.
- `game.hash()` must include `rot` and `cells`.

### Rendering and input

- The plinth is generated from the footprint outline (one bevelled base per shape). The model sits at the centroid and scales toward the footprint's bounding box.
- While dragging, show the footprint cells on the terrain: green when legal, red with the blocking reason when not.
- Footprint glyphs (tiny cell diagrams, inline SVG) on tickets' odds rows, the unit card and codex tiles.

### Rebalance

Run the bots over at least 20 map seeds x 200 game seeds per difficulty. Targets are the bands in the `data.js` header (naive dies waves 8-14; planner wins 40-70% on Normal; and so on). Add one new check: planner's Normal win rate per map stays within 35-75%, so no map is a gift or a wall. Tune buildable-cell count and the coverage band first, unit stats last.

## 6. Art direction: tabletop diorama (feedback 1)

What the reference does, in words: a hand-made board game on a table. Chunky terrain tiles with thick earth sides sit in stylised teal water. Warm low sun, soft long shadows, earthy saturated colour. Small props (trees, rocks, huts) sell the scale. The UI is physical material: dark walnut and leather frames, brass corner fittings, parchment panels with sepia ink, serif display type, illustrated cards with round count badges.

Translate Long Odds into that world without changing its fiction more than needed: the station slab becomes an island, the Beacon becomes a lighthouse-brazier (the name still fits), the Drift comes ashore from the sea. Unit and faction names stay. The paper lottery tickets already belong in this style and become the visual anchor for the whole UI.

### World (scene.js, models.js)

| Today | v2 |
|---|---|
| Star field, planet, navy fog | Soft sky gradient, warm horizon haze, light fog tinted teal |
| Metal slab with grid texture | Terraced terrain mesh from the map heights: painterly grass tops (canvas noise, vertex colour variation), thick rock and earth cliff sides with a dark skirt, sand at the coast |
| Neon track with chevrons and light packets | Worn dirt and cobble road with soft edges, wheel ruts, a few stones; direction shown by subtle footprints or drifting dust, not neon |
| Empty space around | Animated water plane: depth-tinted teal, foam line along the coast (bake a distance-to-coast texture per map), gentle moving highlights |
| Bare cells | Instanced props on non-buildable cells: tree clusters, rocks, grass tufts, flowers, a jetty at the gate, two or three huts near the Beacon |
| Dark plinths | Stone or timber bases shaped to the footprint |
| Cool rim light, strong bloom on everything | Warm key (keep 0xFFE3C2), sky-blue hemisphere fill, warm bounce. Bloom threshold raised so only real effects glow |
| Fixed near-top-down camera | Orbit camera: default about 50 degrees above the horizon; drag empty ground to orbit, wheel or pinch to zoom, WASD or right-drag to pan, a recenter button. Clamp pitch 30-75 degrees and zoom so the island never leaves the frame entirely |

Post-processing additions in the existing composite pass: warm colour grade, soft vignette, light tilt-shift blur toward the top and bottom of the frame (strong diorama cue; off on Low quality), faint paper grain.

Buildable cells need to be readable without a grid texture: draw a thin inset outline per buildable cell that is faint at rest and brightens while a unit is being dragged.

Enemies and units keep their models; retune materials so they read in daylight (darker hulls need a lighter rim; emissives pulled down).

### Performance budget

60 fps on High on a mid-range laptop with a full board and 400 enemies. Terrain, props and water together under 40 draw calls (merge static geometry per map; instance props). Rebuild a map in under 150 ms.

## 7. UI: layout and polish (feedback 2 and 5)

### Layout rule

One screen, no hidden drawers on desktop, every number has an icon and a plain word, and each concept has exactly one name. Test: show a first-time player a screenshot for five seconds; they must be able to say how many coins they have, what a ticket costs, how close they are to losing, which wave it is, and what to click next.

```
+--------------------------------------------------------------------------------+
| LONG ODDS        Wave 7 of 40 . next in 0:21  [Send now +12]     1x 2x 3x  II  * |
+-----------+----------------------------------------------------+---------------+
| DANGER    |                                                    | (parchment)   |
| 34 / 100  |                                                    | Nothing       |
| lose at   |                                                    | selected:     |
| 100       |                   the island                       |  [Merge all   |
|-----------|                                                    |    3 pairs]   |
| NEXT WAVE |                                                    |  [Craft ...]  |
| chips +   |                                                    | Recipes|Sets| |
| weakness  |                                                    | Upgrades tabs |
+-----------+----------------------------------------------------+---------------+
| [coin] 128      [gem] 4          BRONZE 10   SILVER 30   GOLD 50                |
| Coins           Flux             (ticket)    (ticket)    (ticket)               |
| buy tickets     buy upgrades                                                    |
+--------------------------------------------------------------------------------+
```

- **Bottom tray, left: resources as two large cards.** Icon, a 32 px number, the name, and a one-line caption of what it buys. The Flux card carries a small "Trade 60 coins for 1" button (today's separate Exchange button goes away).
- **Bottom tray, centre: the three tickets**, each with its price on a coin badge. Unaffordable tickets say "Need 12 more" instead of a generic stamp.
- **Right panel: always visible.** With nothing selected it shows the two contextual actions (Merge all, Craft) and the Recipes / Sets / Upgrades tabs that used to be in the drawer. With a unit selected it shows that unit's card with Merge, Rotate and Sell.
- **Left rail:** Danger gauge (the lose condition, the most important number in the game, currently an unlabeled segmented bar), then the next-wave preview with a "weak to" hint per enemy type.
- **Top bar:** title, wave and timer with the send-early button beside the thing it affects, speed, pause, settings.
- **Renames:** CR becomes Coins, FX stays Flux but always with its gem icon, "Drift on the ring" becomes Danger. Keyboard glyphs leave the buttons and go into tooltips and the pause sheet.
- Every disabled control states why. Every button is verb + object + cost.
- Portrait: right panel becomes a bottom sheet over the tray; left rail collapses to a single Danger pill under the top bar. Keep the existing `L-port` / `L-short` breakpoints as the starting point.
- Coach marks: cut to three (buy a ticket, merge a pair, watch Danger).

### Skin

- Materials in CSS only: walnut (layered gradients plus an SVG `feTurbulence` grain), leather strip for the top bar, parchment for panels (reuse the existing `.paper` recipe, 132-141), brass for borders and corner fittings (inline SVG corners replacing `.ticks`).
- Type: one serif display face for titles and numbers on parchment, one humanist face for body. Keep tabular numerals for every counter. Retire Unbounded and Martian Mono.
- Icons: one inline-SVG set, single weight, for coin, gem, skull (danger), wave, merge, craft, rotate, sell, the three damage types and three armour types.

### Polish checklist

- Counters count up or down; coins fly from a kill to the coin card and from the card to a ticket when spent.
- Buttons have rest, hover, pressed (2 px sink), disabled and focus states. Primary actions glow softly only when available.
- Tickets deal in like cards at run start; buying one tears the stub (animation exists) and the drawn unit's card flips over the board.
- Panels slide and settle with a slight overshoot; nothing pops.
- Unit card redesign: big portrait, rarity ribbon, footprint glyph, four stats with icons, effects as plain sentences.
- Wave banner, boss banner and results slip restyled to the same materials.
- UI sounds retuned to match (paper, wood, coin) in `audio.js`.
- Consistent 8 px spacing grid, 44 px minimum hit targets, visible focus rings, reduced-motion honoured.

## 8. Merge as an event (feedback 3)

Replace the 0.24 s slide with a staged sequence run by a small **camera director** (`sc.director`): tweened target, distance, yaw and pitch layered on the orbit camera, always returning control smoothly and cancelled by any player camera input.

| Phase | Time | What happens |
|---|---|---|
| Gather | 0.35 s | Both units lift off their bases and orbit each other with trailing ribbons in the result rarity's colour; the rest of the scene dims slightly; sim drops to 0.35x via the existing `sc.slowMo` |
| Push-in | overlaps | Camera dollies toward the pair and swings about 15 degrees |
| Collide | 0.1 s | White flash, radial blur and a brief chromatic split in the composite pass (new uniforms `uFlash`, `uRadial`), a ground shockwave ring that bends grass and ripples nearby water, camera kick |
| Reveal | 0.5 s | Light pillar; the new unit rises out of it scaled from zero with overshoot; its footprint burns onto the ground as a glowing outline; shards and embers; rarity-coloured rim light sweeps the island |
| Settle | 0.4 s | Camera eases home; a parchment banner slides in: unit name, rarity ribbon, "Rare to Epic" |

Scaling by result rarity:

- Uncommon: Gather and Reveal only, no camera move, about 0.6 s.
- Rare: small push-in, about 0.9 s.
- Epic: full sequence, about 1.3 s.
- Legendary: full sequence with a longer hold, edge glow and a musical sting, about 1.8 s.
- Crafting Hidden and Mythic units reuses the sequence with every ingredient spiralling in.

Rules that keep it from getting in the way:

- **Merge all** plays a rapid cascade (each merge about 0.15 s, pitch rising per step) with the camera wide, then gives only the highest-rarity result the full treatment.
- No camera takeover when Danger is above 85% or a boss timer is under 15 s; use the short version.
- Click or any key skips to the end state.
- Setting: Merge cinematics Full / Short / Off. Reduced motion forces Short with no camera move.
- **Drag a unit onto its twin to merge** (recommended addition): the target shows a merge glow while hovered; dropping commits. The Merge button stays.

Code: `render.js` `merged` and `crafted` handlers (7857-7882) call a new `sc.mergeSequence(...)`; `celebrate()` becomes the Reveal phase; `audio.js` gets layered merge sounds per tier.

## 9. Beacon pulse (feedback 4)

The pulse is a real mechanic (burns every enemy each 4 s) presented too loudly and never explained.

- Remove the full-board shockwave and the whole-track flash and runner at idle.
- Idle: a slow, low-amplitude glow on the flame only.
- When a pulse actually burns enemies (`beaconPulse.enemies > 0`): a small warm ring that fades within about 2 cells of the Beacon, and a brief ember tick on affected enemies. Intensity scales with Beacon level. Halve the sound's volume.
- Explain it: hovering or tapping the Beacon opens a card ("Beacon: burns every enemy for 12 per second. Upgrade with Flux."), with the upgrade button right there.

## 10. Order of work

Each step leaves the game playable.

1. Step 0 setup and headless harness.
2. Map generator and per-game geometry, verified with a flat debug render and the invariant tests.
3. Footprints in the sim, with unit tests for move, rotate, swap, merge placement and `no_room`.
4. Rebalance with bots. **Checkpoint: publish a build for the owner; the rules are final after this.**
5. Scene rebuild: terrain, water, road, props, lighting, post, orbit camera, `setMap`.
6. Footprint rendering, drag preview and rotation input.
7. UI layout, then skin, then the polish checklist.
8. Camera director and merge sequence; Beacon pulse changes; audio.
9. Full pass: quality tiers, portrait and short-landscape, reduced motion, context-loss recovery, 20 random maps eyeballed for ugly cases. Publish to the same artifact URL.

Steps 2-4 (sim) and step 7's layout work (DOM and CSS) do not touch the same files and can run in parallel.

## 11. Acceptance

- Twenty consecutive new runs produce twenty visibly different islands; none has unreachable or pointless build areas; all pass the generator's invariants.
- Units of at least six different shapes appear in a typical first ten minutes; rotation works with mouse, keyboard and touch.
- Bot bands hold across maps (section 5).
- The five-second screenshot test passes (section 7).
- A Legendary merge moves the camera, flashes, and lands a banner; Merge all with ten pairs finishes in under 3 s; skipping works.
- The Beacon no longer draws the eye at idle, and its card explains it.
- Side by side with `reference-art-style.webp`, the game reads as the same family: warm daylight, chunky terrain in teal water, wood, brass and parchment UI.
- 60 fps on High, `validateData` returns `[]`, same seed and inputs give the same `game.hash()`.

## 12. Decisions to confirm with the owner

Defaults below are what this plan assumes.

1. **Fiction:** re-skin as an island and keep all unit, faction and enemy names (default), or rename everything to fantasy.
2. **Common units:** six stay 1x1 so the first minutes are simple (default), or shapes from the very first ticket.
3. **Drag-onto-twin merges** (default: yes).
4. **High ground bonus:** a small range bonus per terrace level would make peaks matter in play as well as looks. Default: off (`terrain.heightRangeBonus: 0`), revisit after the rebalance.
