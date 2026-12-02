/*
 * Long Odds - game data (tuning constants + content). Plain data only; sim.js reads it.
 *
 * BALANCE RESULTS v3: lane maps (node test/balance.mjs --maps 20 --seeds 200: test/bot.mjs players
 * on 20 random lane islands x 200 seeds per row, footprints on; 20,000 games; full log in
 * test/balance-v3.txt). Unit and wave data are unchanged from v2; only the map generator changed,
 * and it was tuned until the same bands held.
 *
 *   bot      diff    median wave  p10-p90  win   deaths boss/overrun   target
 *   naive    normal  12           12-22    0%    4000/0                dies in waves 8-14     PASS
 *   basic    normal  32           32-38    0%    3464/527              median 22-32, win <15% PASS
 *   planner  normal  40           32-40    47%   1654/461              win 40-70%             PASS
 *   basic    easy    40           40-40    95%   194/0                 win > 50%              PASS
 *   planner  hard    38           32-40    26%   1855/1119             win 10-30%             PASS
 *   Planner Normal win rate per map: 42-54% on all 20 maps (target 35-75%).
 *   Dominance (Planner, Normal): top unit Cinder Regent 21% of damage (limit 35%); Beacon 2.3%.
 *   Run feel (Planner, Normal): first Epic wave 4, Legendary 9, Hidden 20 (88% of runs), Mythic 26
 *   (34%); about 31 units on 112 of 155 cells at the end, 10 distinct shapes.
 *   Map tuning that got there: the Beacon sits where its reach matches the island maps (0.19; new
 *   units land next to it, so this sets how careless play does), and the best spots inside the
 *   lane's U-turns are capped (mapgen premiumCap), which brought the planner back from 56% / 34%.
 *
 *   v2 (island loop maps) gave naive 12, basic 32, planner Normal 45%, Easy 95%, Hard 22%.
 *   Baseline: the same bots on the v1 rules and board (--v1) give naive 12, basic 32 (Easy 92%),
 *   planner Normal ~40%, Hard ~10%; this planner bot is ~10 points weaker than the v1 tuning bot.
 *
 *   v2 tuning (why): footprints and islands shrink the gap between careful and careless placement
 *   (planner's road-reach advantage over basic fell from 1.9x to 1.15x), and 4-5 cell top tiers cap
 *   the late board. So: 155 buildable cells (not 120), draws pick only units that fit, enemy HP
 *   growth 1.15 -> 1.14, bosses w10/20/30 at 6/13/13 x baseline (were 4.5/12/7) to keep careless
 *   play dying at the bosses, Hard hpMult 1.08 -> 1.15, Hidden and Mythic power x1.35 (crafting
 *   is what careful players do), and a map invariant on best-spot reach (mapgen premiumMin), the
 *   map feature that best predicted per-map win rate.
 *
 * ===================================================================================
 * SCHEMA (this is the contract between content and sim.js; LO.validateData(LO.data)
 * returns a list of problems, [] when valid - keep it at [] when replacing content)
 * ===================================================================================
 *
 * units[]: {
 *   id: 'snake_id' (unique), name: 'Display Name',
 *   footprint: a footprints key; its cell count must sit inside the rarity's cells band,
 *   rarity: a rarities[].id, faction: a factions[].id, damageType: a damageTypes entry,
 *   damage: number per hit before multipliers (0 = pure support unit, never attacks),
 *   attackSpeed: attacks per second (> 0),
 *   range: cells, measured from cell centre to enemy position (use 99 for "unlimited"),
 *   projectileSpeed: cells/s; 0 = instant hit (beam/lightning; render draws a line),
 *   targeting: optional 'first' (default: enemy that has travelled furthest) | 'strongest'
 *              (highest current HP) | 'weakest' (lowest current HP),
 *   noTicket: optional true -> never drawn from tickets or merges (recipe-only unit even
 *             if its rarity is drawable),
 *   role: short UI label for what the unit is for (content only; the sim ignores it),
 *   flavor: one line of flavour text (content only),
 *   look: { archetype, variant } model id from LO.models.catalog() (render only),
 *   effects: optional object, any subset of:
 *     splash:    { radius: cells, pct: fraction of hit damage dealt to others in radius }
 *     chain:     { bounces: int, range: cells per jump, falloff: fraction lost per jump }
 *     slow:      { pct: 0..1 speed reduction, duration: s }        (bosses take pct * slowFactor)
 *     burn:      { pct: fraction of the unit's per-hit damage dealt per second, duration: s,
 *                  spread?: radius in cells - on death the burn jumps to enemies in radius }
 *     shred:     { perStack: +damage taken per hit, max: cap of the total, duration: s }
 *     crit:      { chance: 0..1, mult: damage multiplier }
 *     multishot: { count: total targets per attack (>= 2) }
 *     execute:   { threshold: hp fraction, mult: damage multiplier at or below it }
 *     stun:      { chance: 0..1 per hit, duration: s }                    (bosses immune)
 *     aura:      { radius: cells (Chebyshev; 1 = the 8 neighbours), attackSpeed?: +fraction,
 *                  damage?: +fraction } - buffs other units, not itself
 *     mark:      { pct: +damage taken from every source, duration: s }
 *   On-hit effects (slow, burn, shred, stun, mark) apply to every enemy the attack damages,
 *   including splash and chain victims. Highest value wins for slow/mark/burn; shred stacks.
 * }
 * rarities[]: { id, name, value: credit value (sell refund = floor(value * economy.sellRate)),
 *   mergeInto: rarity id or null, recipeOnly: true for rarities never drawn from tickets/merges,
 *   pips: badge pip count, budget: content-design DPS budget, cells: [min, max] footprint size,
 *   power?: damage multiplier for every unit of this rarity (default 1) }
 * tickets[]: { id, name, cost, odds: { rarityId: percent, ... } }   (unit inside a rarity is uniform)
 * recipes[]: { id, name, result: unit id,
 *   ingredients: [{ unit: unit id, count: int, minRank?: ranks[].id (rank floor) }] }
 * sets[]: { id, name, type, bonus: [modifier], ...type fields, text?: UI description }
 *   type 'sameUnit':  { count }      N copies of one unit -> bonus applies to that unit only
 *   type 'factions':  { each }       at least `each` units of every faction -> bonus
 *   type 'unitCount': { count }      at least `count` units on the board -> bonus
 *   type 'squad':     { units: [4 unit ids] } all present -> bonus
 *   modifier: { stat, value, filter? }
 *     stat: 'damage' (+fraction, additive with rank/upgrades), 'attackSpeed' (+fraction),
 *           'range' (+cells), 'burn' (+fraction burn dps), 'critChance' (+chance),
 *           'enemySlow' (global: every enemy moves pct slower; bosses take half)
 *     filter: optional { faction?, damageType?, rarity?, unit? } restricting unit-stat modifiers
 * enemies.kinds: { id: { name, hp: mult, speed: mult, armor: armor type or null (boss: taken
 *   from the wave row), perSlot: enemies spawned per wave slot (2 = double count),
 *   regen?: fraction of max HP per second, boss?: true, stunImmune?: true,
 *   slowFactor?: multiplier on incoming slows, timer?: seconds a boss may live,
 *   focus?: true -> units with 'first' targeting shoot it before anything else in range } }
 * waves.table[]: one row per wave: { groups: [[kindId, slots], ...], boss: null | { armor, hp? },
 *   note?: design note (content only) }   boss.hp: HP multiplier on the wave baseline for this
 *   boss (replaces enemies.kinds.boss.hp), so each boss can be sized on its own
 *
 * Damage formula for one hit on one enemy:
 *   unit.damage * (1 + rank*rankDamagePerLevel + factionLevel*factionDamagePerLevel
 *                  + set 'damage' mods + aura damage) * (crit ? crit.mult : 1)
 *   * damageMatrix[type][armor] * (1 + enemy shred) * (1 + enemy mark) * (execute ? mult : 1)
 *   * (splash pct | chain falloff^jump when secondary)
 *
 * CONTENT DESIGN NOTES
 *   Rarity DPS budgets (absolute, before rank/upgrades/armor): Common 10, Uncommon 27, Rare 75,
 *   Epic 210, Legendary 600, Hidden 1950, Mythic 6500. Every unit's "valued DPS" (raw damage
 *   plus a fixed price for each effect, defined in test/valuation.mjs) is within 20% of its
 *   rarity budget. Utility units put up to about half their budget into the effect.
 *   Recipes: each Hidden recipe has a key Epic or Legendary piece (True Sight is the all-Rare
 *   exception) plus Rares of the same theme; each Mythic needs a Hidden of its own faction.
 *   Rank floors sit only on high-rarity pieces (Hailmaker C, Pyre Thistle B, Quiet Comet C,
 *   Old Mangrove C): at this HP scale low-rarity units rarely land killing blows, so a floor on
 *   a Rare is effectively unreachable.
 *   Faction lean: Foundry kinetic (answers Light), Verdant thermal (answers Plated), Lumen arc
 *   (answers Shielded). Each faction carries one off-type unit, and every rarity has at least
 *   one unit of every damage type, so every armor has an answer at every stage.
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};

  // ---- 40-wave table, authored ----
  // Kinds: d drone (Light), k skitter (Light, fast), s swarmling (Light, x2), h hulk (Plated,
  // slow, tough), m mender (Plated, regen), w warded (Shielded).
  // Design: waves 1-9 introduce one kind at a time with a teaching wave that is mostly that kind
  // (3 skitter, 5 swarmling, 7 hulk, 9 warded, 13 mender). From 14 on, waves come in short armor
  // themes (plated / shielded / light rush / mixed) so a one-type board falls behind and the
  // player is pushed to diversify. Each boss wave (10, 20, 30, 40) is followed by a smaller
  // breather (11, 21, 31) to give time to finish the boss and rebuild. 32-40 is the final
  // stretch: full-size waves dominated by the two armored kinds.
  const D = 'drone', K = 'skitter', S = 'swarmling', H = 'hulk', M = 'mender', Wd = 'warded';
  // boss: [armor, hp multiplier] or null
  function row(groups, boss, note) { return { groups, boss: boss ? { armor: boss[0], hp: boss[1] } : null, note: note || '' }; }
  const WAVES = [
    /*  1 */ row([[D, 18]], null, 'drones only'),
    /*  2 */ row([[D, 20]]),
    /*  3 */ row([[D, 10], [K, 10]], null, 'teach: skitter'),
    /*  4 */ row([[D, 14], [K, 7]]),
    /*  5 */ row([[D, 9], [K, 4], [S, 8]], null, 'teach: swarmling'),
    /*  6 */ row([[D, 12], [K, 6], [S, 4]]),
    /*  7 */ row([[D, 10], [K, 4], [H, 8]], null, 'teach: hulk (plated)'),
    /*  8 */ row([[D, 10], [K, 4], [S, 4], [H, 4]]),
    /*  9 */ row([[D, 9], [Wd, 13]], null, 'teach: warded (shielded)'),
    /* 10 */ row([[D, 10], [K, 5], [H, 4], [Wd, 4]], ['plated', 6], 'boss: plated'),
    /* 11 */ row([[D, 14], [S, 4]], null, 'breather'),
    /* 12 */ row([[D, 8], [K, 6], [S, 4], [H, 3], [Wd, 3]]),
    /* 13 */ row([[D, 6], [K, 4], [H, 4], [M, 10]], null, 'teach: mender (plated, regen)'),
    /* 14 */ row([[D, 8], [H, 10], [M, 6]], null, 'plated'),
    /* 15 */ row([[D, 6], [K, 5], [H, 8], [M, 6]], null, 'plated'),
    /* 16 */ row([[D, 8], [K, 5], [Wd, 12]], null, 'shielded'),
    /* 17 */ row([[D, 7], [M, 4], [Wd, 14]], null, 'shielded'),
    /* 18 */ row([[D, 6], [K, 10], [S, 10]], null, 'light rush'),
    /* 19 */ row([[D, 6], [K, 4], [H, 6], [M, 4], [Wd, 6]], null, 'mixed'),
    /* 20 */ row([[D, 8], [K, 6], [S, 4], [Wd, 8]], ['shielded', 13], 'boss: shielded'),
    /* 21 */ row([[D, 14], [S, 4]], null, 'breather'),
    /* 22 */ row([[D, 8], [K, 8], [H, 10]], null, 'plated'),
    /* 23 */ row([[D, 7], [H, 12], [M, 8]], null, 'plated'),
    /* 24 */ row([[D, 7], [K, 6], [Wd, 14]], null, 'shielded'),
    /* 25 */ row([[D, 6], [S, 3], [M, 8], [Wd, 10]], null, 'shielded + regen'),
    /* 26 */ row([[D, 6], [K, 10], [S, 12]], null, 'light rush'),
    /* 27 */ row([[D, 6], [H, 8], [M, 6], [Wd, 8]], null, 'mixed armor'),
    /* 28 */ row([[D, 6], [K, 14], [S, 8]], null, 'light rush'),
    /* 29 */ row([[D, 4], [H, 10], [M, 5], [Wd, 10]], null, 'mixed armor'),
    /* 30 */ row([[D, 10], [K, 8], [S, 6], [H, 4]], ['light', 13], 'boss: light'),
    /* 31 */ row([[D, 12], [K, 6]], null, 'breather'),
    /* 32 */ row([[D, 9], [H, 12], [M, 8]], null, 'final stretch: plated'),
    /* 33 */ row([[D, 8], [K, 7], [Wd, 14]], null, 'shielded'),
    /* 34 */ row([[D, 4], [K, 10], [S, 10], [H, 5]], null, 'light rush with hulks'),
    /* 35 */ row([[D, 4], [H, 10], [M, 6], [Wd, 10]], null, 'mixed armor'),
    /* 36 */ row([[D, 4], [H, 8], [M, 12], [Wd, 6]], null, 'regen wall'),
    /* 37 */ row([[K, 8], [H, 8], [Wd, 14]], null, 'shielded'),
    /* 38 */ row([[K, 10], [S, 12], [H, 4], [M, 4]], null, 'light rush'),
    /* 39 */ row([[K, 4], [H, 10], [M, 6], [Wd, 10]], null, 'mixed armor'),
    /* 40 */ row([[D, 4], [K, 4], [H, 8], [M, 6], [Wd, 8]], ['plated', 5], 'final boss: plated'),
  ];

  LO.data = {
    version: 2,
    sim: { dt: 1 / 30 },

    // Legacy v1 board (LO.legacyMap(), tests and baselines only): 12 x 7 cells, one cell = 1
    // world unit, centred on the origin (x right, z down). trackWidth is used by every map.
    board: {
      cols: 12, rows: 7,
      ringMargin: 1.0,      // ring centreline sits this far outside the grid edge
      cornerRadius: 1.5,    // rounded corners of the ring centreline
      trackWidth: 0.9,      // visual only
      beacon: { col: 5, row: 3, w: 2, h: 1 },
    },

    // Random island maps (mapgen.js): cube pillars and ramps from a chained random walk. The lane
    // is the first chain, west shore to east shore; enemies that reach the exit portal back to the
    // entry. Distances are in cells, measured from cell centres to the lane centreline. Every run
    // gets its own map from its map seed.
    mapgen: {
      tries: 50,
      grid: [22, 20],                // lattice cols x rows; the lane spans every column
      pathLength: [41, 46],          // lane length band (entry to exit)
      laneMargin: 5,                 // rows kept free above and below the lane's legs
      laneTries: 400,                // lane walks per attempt before the attempt fails
      endStraight: 2,                // straight east cells at the entry and the exit (kept flat)
      legE: [2, 4], legV: [3, 8],    // straight run lengths of east legs and north / south legs
      eastBias: 0.25,                // lowest chance of turning east when a leg ends
      legGap: 6,                     // lane legs stay this far apart (U-turns leave land to build on)
      cornerRadius: 0.35,            // rounded lane corners
      laneLevels: [0, 3], laneStartLevels: 1, laneRampChance: 0.66,   // Lua HEIGHT_CHANGE_CHANCE
      fillLevels: [1, 4], fillRampChance: 0.05, maxChainLength: 14, chainStraight: 3,
      seedStep: [[-1, 2], [0, 5], [1, 2]],   // a new chain starts this many levels off its neighbour (weights)
      coast: 5.0, coastNoise: 0.9, taper: 3, // island edge distance from the lane, roughened; jetty at both ends
      buildMin: 0.95, buildMax: 3.6, shoreBuild: 3,  // buildable band; shore cells this close to the lane are buildable too
      // Beacon: a flat pair this far from the lane whose share of the lane within premiumRange is
      // closest to beaconReach (new units land nearest the Beacon; the island maps measured 0.19)
      beaconMinDist: 2.0, beaconMaxDist: 4.5, beaconReach: 0.19, beaconFlat: 1, hotSpot: 1.9,
      scenery: [3, 6], sceneryMinDist: 2.2,  // rock / pond / grove clusters on candidate cells
      buildTarget: 155, buildTolerance: 6, trimDist: 1.0,
      coverageRange: 3.0,
      coverageRef: 0.086,            // mean road fraction in range 3 of a buildable cell, measured on the v1 board
      coverageTol: 0.10, coverageMaxRatio: 2.0,
      // best-spot reach (mapgen.js step 10): the island maps measured 0.25-0.28; the lane's U-turns
      // make better spots, so the best cells become groves down to premiumCap
      premiumRange: 4.5, premiumCells: 20, premiumMin: 0.245, premiumCap: 0.30, premiumMax: 0.31,
      minPlacements: 10, minPlacements5: 6,
      knownGood: [[2, 0], [3, 0], [4, 0], [5, 0], [7, 0], [11, 0], [13, 0], [15, 0]],  // [seed, attempt] pairs that pass (tools/mapgen-report.mjs --known)
    },

    // Footprint shapes: [col offset, row offset] cells. Units rotate in 90 degree steps.
    footprints: {
      '1': [[0, 0]],
      I2: [[0, 0], [1, 0]],
      I3: [[0, 0], [1, 0], [2, 0]],
      L3: [[0, 0], [0, 1], [1, 1]],
      O:  [[0, 0], [1, 0], [0, 1], [1, 1]],
      I4: [[0, 0], [1, 0], [2, 0], [3, 0]],
      L:  [[0, 0], [0, 1], [0, 2], [1, 2]],
      J:  [[1, 0], [1, 1], [1, 2], [0, 2]],
      S:  [[1, 0], [2, 0], [0, 1], [1, 1]],
      Z:  [[0, 0], [1, 0], [1, 1], [2, 1]],
      T:  [[0, 0], [1, 0], [2, 0], [1, 1]],
      P5: [[0, 0], [1, 0], [0, 1], [1, 1], [0, 2]],
      U5: [[0, 0], [2, 0], [0, 1], [1, 1], [2, 1]],
    },

    terrain: {
      levelHeight: 0.5,       // world height of one cube level (render only)
      heightRangeBonus: 0,    // +range per terrace level above 1 (off; revisit after the rebalance)
    },

    difficulties: {
      easy:   { name: 'Easy',   cap: 120, hpMult: 0.46 },
      normal: { name: 'Normal', cap: 100, hpMult: 1.0 },
      hard:   { name: 'Hard',   cap: 80,  hpMult: 1.15 },
    },

    economy: {
      startCredits: 60,
      killReward: [[1, 1], [15, 2], [30, 3]],   // [fromWave, credits] by the enemy's wave
      stipendBase: 10, stipendPerWave: 1,       // wave start pays base + perWave * wave
      bossCredits: 100, bossFlux: 5,
      fluxPerKills: 25,                         // +1 Flux every N kills
      exchangeCredits: 60, exchangeFlux: 1,
      sellRate: 0.5,
      sendEarlyPerSecond: 1,                    // credits per whole second skipped
    },

    upgrades: {
      factionDamagePerLevel: 0.10,
      factionCostBase: 1, factionCostPerLevel: 1,   // cost = base + perLevel * level (Flux)
      beaconCostBase: 2, beaconCostPerLevel: 1,
    },

    beacon: {
      interval: 4,            // seconds between pulses; burn lasts until the next pulse
      dpsBase: 4, dpsPerLevel: 4,
      dpsWaveGrowth: 1.04,    // dps *= growth^(wave-1); keep it below enemy HP growth
      damageType: 'thermal',
    },

    ranks: [
      { id: 'D', kills: 0 }, { id: 'C', kills: 10 }, { id: 'B', kills: 30 }, { id: 'A', kills: 80 },
      { id: 'S', kills: 200 }, { id: 'SS', kills: 500 }, { id: 'SSS', kills: 1200 }, { id: 'X', kills: 3000 },
    ],
    rankDamagePerLevel: 0.08,

    damageTypes: ['kinetic', 'thermal', 'arc'],
    armorTypes: ['light', 'plated', 'shielded'],
    damageMatrix: {
      kinetic: { light: 1.25, plated: 1.0,  shielded: 0.6 },
      thermal: { light: 1.0,  plated: 1.25, shielded: 0.75 },
      arc:     { light: 0.75, plated: 0.75, shielded: 1.5 },
    },

    enemies: {
      baseSpeed: 1.5,          // cells per second at speed mult 1
      hpBase: 300, hpGrowth: 1.14,  // baseline HP of wave w = hpBase * hpGrowth^(w-1) * difficulty hpMult
      // Opening ramp: extra HP multiplier for waves 1..n so a first-time player's handful of Commons
      // visibly kills things. Index 0 = wave 1. Waves past the list use 1.
      earlyHp: [0.3, 0.45, 0.6, 0.75, 0.9],
      kinds: {
        drone:     { name: 'Drone',     hp: 1.0,  speed: 1.0, armor: 'light',    perSlot: 1 },
        skitter:   { name: 'Skitter',   hp: 0.55, speed: 1.7, armor: 'light',    perSlot: 1 },
        hulk:      { name: 'Hulk',      hp: 2.4,  speed: 0.7, armor: 'plated',   perSlot: 1 },
        swarmling: { name: 'Swarmling', hp: 0.3,  speed: 1.2, armor: 'light',    perSlot: 2 },
        mender:    { name: 'Mender',    hp: 1.2,  speed: 1.0, armor: 'plated',   perSlot: 1, regen: 0.02 },
        warded:    { name: 'Warded',    hp: 1.0,  speed: 1.0, armor: 'shielded', perSlot: 1 },
        // boss hp applies only when a wave row has no boss.hp (every authored row sets its own)
        boss:      { name: 'Overseer',  hp: 6,   speed: 0.6, armor: null,       perSlot: 1,
                     boss: true, stunImmune: true, slowFactor: 0.5, timer: 90, focus: true },
      },
    },

    waves: {
      total: 40,
      cadence: 35,             // seconds between wave starts, cleared or not
      spawnDuration: 15,       // a wave's slots spawn evenly over this many seconds
      firstDelay: 15,          // prep time before wave 1
      // After the win: wave w > total reuses row cycleFrom + ((w - total - 1) % cycleLength)
      // (so bosses keep coming every 10th wave), HP keeps following hpBase * hpGrowth^(w-1),
      // and each row gains floor((w - total) * extraSlotsPerWave) drone slots.
      endless: { cycleFrom: 31, cycleLength: 10, extraSlotsPerWave: 0.5, extraKind: 'drone' },
      table: WAVES,
    },

    rarities: [
      // budget: design DPS budget per unit (content tests); Hidden 195x and Mythic 650x Common
      { id: 'common',    name: 'Common',    value: 10,   mergeInto: 'uncommon',  pips: 1, budget: 10, cells: [1, 2] },
      { id: 'uncommon',  name: 'Uncommon',  value: 25,   mergeInto: 'rare',      pips: 2, budget: 27, cells: [1, 3] },
      { id: 'rare',      name: 'Rare',      value: 60,   mergeInto: 'epic',      pips: 3, budget: 75, cells: [2, 3] },
      { id: 'epic',      name: 'Epic',      value: 150,  mergeInto: 'legendary', pips: 4, budget: 210, cells: [3, 4] },
      { id: 'legendary', name: 'Legendary', value: 400,  mergeInto: null,        pips: 5, budget: 600, cells: [4, 4] },
      { id: 'hidden',    name: 'Hidden',    value: 900,  mergeInto: null,        pips: 6, budget: 1950, cells: [4, 5], recipeOnly: true, power: 1.35 },
      { id: 'mythic',    name: 'Mythic',    value: 2500, mergeInto: null,        pips: 7, budget: 6500, cells: [4, 5], recipeOnly: true, power: 1.35 },
    ],

    tickets: [
      { id: 'bronze', name: 'Bronze', cost: 10, odds: { common: 78, uncommon: 19, rare: 3 } },
      { id: 'silver', name: 'Silver', cost: 30, odds: { uncommon: 60, rare: 30, epic: 9, legendary: 1 } },
      { id: 'gold',   name: 'Gold',   cost: 50, odds: { rare: 55, epic: 35, legendary: 10 } },
    ],

    factions: [
      { id: 'foundry', name: 'Foundry' },
      { id: 'verdant', name: 'Verdant' },
      { id: 'lumen',   name: 'Lumen' },
    ],

    // =====================================================================================
    // ROSTER: 48 units. 9 Common, 9 Uncommon, 8 Rare, 6 Epic, 5 Legendary, 8 Hidden, 3 Mythic.
    // =====================================================================================
    units: [
      // ---------------- Common (budget 10) ----------------
      { id: 'rivet_pup', name: 'Rivet Pup', footprint: '1', rarity: 'common', faction: 'foundry', damageType: 'kinetic',
        damage: 4.2, attackSpeed: 2.4, range: 2.5, projectileSpeed: 16,
        role: 'Fast single-target plinker',
        flavor: 'Fires rivets at whatever moves. Mostly hits it.',
        look: { archetype: 'foundry.plinker', variant: 0 } },
      { id: 'twin_tack', name: 'Twin Tack', footprint: 'I2', rarity: 'common', faction: 'foundry', damageType: 'kinetic',
        damage: 3.0, attackSpeed: 1.9, range: 2.5, projectileSpeed: 16,
        effects: { multishot: { count: 2 } },
        role: 'Shoots two targets at once',
        flavor: 'Two barrels, one opinion.',
        look: { archetype: 'foundry.plinker', variant: 1 } },
      { id: 'burr_grinder', name: 'Burr Grinder', footprint: 'I2', rarity: 'common', faction: 'foundry', damageType: 'kinetic',
        damage: 6.8, attackSpeed: 1.2, range: 2.5, projectileSpeed: 14,
        effects: { shred: { perStack: 0.03, max: 0.12, duration: 3 } },
        role: 'Shred: grinds armor down for everyone',
        flavor: 'Files the edges off armor, one irritating pass at a time.',
        look: { archetype: 'foundry.drill', variant: 0 } },
      { id: 'sporeling', name: 'Sporeling', footprint: '1', rarity: 'common', faction: 'verdant', damageType: 'thermal',
        damage: 4.8, attackSpeed: 1.2, range: 2.5, projectileSpeed: 10,
        effects: { burn: { pct: 0.6, duration: 3 } },
        role: 'Weak hit, 3 s burn',
        flavor: 'Its spores are slow to land and slower to leave.',
        look: { archetype: 'verdant.sprout', variant: 0 } },
      { id: 'cling_burr', name: 'Cling Burr', footprint: '1', rarity: 'common', faction: 'verdant', damageType: 'thermal',
        damage: 7.2, attackSpeed: 1.1, range: 2.5, projectileSpeed: 10,
        effects: { slow: { pct: 0.2, duration: 1.5 } },
        role: 'Slow: 20% on hit',
        flavor: 'Sticks to anything. Enemies leave the ring wearing it.',
        look: { archetype: 'verdant.thorn', variant: 1 } },
      { id: 'puffcap', name: 'Puffcap', footprint: 'I2', rarity: 'common', faction: 'verdant', damageType: 'thermal',
        damage: 6.5, attackSpeed: 1.0, range: 2.5, projectileSpeed: 8,
        effects: { splash: { radius: 0.8, pct: 0.5 } },
        role: 'Small splash',
        flavor: 'Sneezes a hot cloud of spores over a small crowd.',
        look: { archetype: 'verdant.spore', variant: 1 } },
      { id: 'spark_mote', name: 'Spark Mote', footprint: '1', rarity: 'common', faction: 'lumen', damageType: 'arc',
        damage: 5.4, attackSpeed: 1.1, range: 2.5, projectileSpeed: 0,
        effects: { chain: { bounces: 2, range: 2, falloff: 0.3 } },
        role: 'Chains to 2 more targets',
        flavor: 'A loose spark that refuses to stay in one target.',
        look: { archetype: 'lumen.mote', variant: 0 } },
      { id: 'glint_moth', name: 'Glint Moth', footprint: '1', rarity: 'common', faction: 'lumen', damageType: 'arc',
        damage: 4.5, attackSpeed: 1.8, range: 3, projectileSpeed: 18,
        effects: { crit: { chance: 0.2, mult: 2.5 } },
        role: 'Crits: 20% for 2.5x',
        flavor: 'Mostly flutter. Every fifth bite is the one you remember.',
        look: { archetype: 'lumen.shardfan', variant: 0 } },
      { id: 'tell_bead', name: 'Tell Bead', footprint: '1', rarity: 'common', faction: 'lumen', damageType: 'arc',
        damage: 8.5, attackSpeed: 1.0, range: 3, projectileSpeed: 0,
        effects: { mark: { pct: 0.1, duration: 3 } },
        role: 'Mark: target takes +10% from all',
        flavor: 'Points at an enemy so everyone else knows where to aim.',
        look: { archetype: 'lumen.needle', variant: 0 } },

      // ---------------- Uncommon (budget 27) ----------------
      { id: 'coil_hound', name: 'Coil Hound', footprint: 'I2', rarity: 'uncommon', faction: 'foundry', damageType: 'kinetic',
        damage: 9, attackSpeed: 1.6, range: 3, projectileSpeed: 16,
        effects: { multishot: { count: 2 } },
        role: 'Shoots two targets at once',
        flavor: 'Two spring-loaded jaws, two targets, no patience.',
        look: { archetype: 'foundry.twin', variant: 0 } },
      { id: 'pocket_mortar', name: 'Pocket Mortar', footprint: 'L3', rarity: 'uncommon', faction: 'foundry', damageType: 'kinetic',
        damage: 18, attackSpeed: 0.9, range: 3.5, projectileSpeed: 9,
        effects: { splash: { radius: 1.0, pct: 0.5 } },
        role: 'Splash',
        flavor: 'Small enough to hold, loud enough to regret.',
        look: { archetype: 'foundry.mortar', variant: 0 } },
      { id: 'grease_monk', name: 'Grease Monk', footprint: '1', rarity: 'uncommon', faction: 'foundry', damageType: 'kinetic',
        damage: 10, attackSpeed: 2.0, range: 3, projectileSpeed: 16,
        effects: { aura: { radius: 1, attackSpeed: 0.08 } },
        role: 'Aura: neighbours +8% attack speed',
        flavor: "Oils its neighbours' gears and hums while it works.",
        look: { archetype: 'foundry.anvil', variant: 1 } },
      { id: 'thornspitter', name: 'Thornspitter', footprint: 'I2', rarity: 'uncommon', faction: 'verdant', damageType: 'kinetic',
        damage: 10.5, attackSpeed: 2.2, range: 3, projectileSpeed: 18,
        effects: { crit: { chance: 0.15, mult: 2 } },
        role: 'Kinetic rapid fire, crits',
        flavor: 'A seed pod that learned to spit hard and aim low.',
        look: { archetype: 'verdant.thorn', variant: 0 } },
      { id: 'tar_bloom', name: 'Tar Bloom', footprint: 'L3', rarity: 'uncommon', faction: 'verdant', damageType: 'thermal',
        damage: 9, attackSpeed: 1.0, range: 3, projectileSpeed: 8,
        effects: { splash: { radius: 1.0, pct: 0.6 }, slow: { pct: 0.25, duration: 1.5 } },
        role: 'Splash slow 25%',
        flavor: 'Flowers in hot tar. Everything nearby gets sticky.',
        look: { archetype: 'verdant.bloom', variant: 0 } },
      { id: 'cinder_thistle', name: 'Cinder Thistle', footprint: '1', rarity: 'uncommon', faction: 'verdant', damageType: 'thermal',
        damage: 12.5, attackSpeed: 1.4, range: 3, projectileSpeed: 11,
        effects: { burn: { pct: 0.5, duration: 3 } },
        role: 'Burn',
        flavor: 'Each thorn arrives already on fire.',
        look: { archetype: 'verdant.antler', variant: 0 } },
      { id: 'sun_lens', name: 'Sun Lens', footprint: 'I2', rarity: 'uncommon', faction: 'lumen', damageType: 'thermal',
        damage: 13, attackSpeed: 2.0, range: 3, projectileSpeed: 0,
        role: 'Thermal beam: Lumen answer to plating',
        flavor: 'Focuses starlight into a point that burns through plating.',
        look: { archetype: 'lumen.lens', variant: 0 } },
      { id: 'arc_eel', name: 'Arc Eel', footprint: 'I3', rarity: 'uncommon', faction: 'lumen', damageType: 'arc',
        damage: 11, attackSpeed: 1.2, range: 3, projectileSpeed: 0,
        effects: { chain: { bounces: 3, range: 2, falloff: 0.25 } },
        role: 'Chains to 3 more targets',
        flavor: 'Swims down the current from one machine to the next.',
        look: { archetype: 'lumen.coil', variant: 0 } },
      { id: 'flashbulb', name: 'Flashbulb', footprint: '1', rarity: 'uncommon', faction: 'lumen', damageType: 'arc',
        damage: 15, attackSpeed: 1.1, range: 3, projectileSpeed: 0,
        effects: { splash: { radius: 0.8, pct: 0.4 }, stun: { chance: 0.15, duration: 0.6 } },
        role: 'Splash stun',
        flavor: 'A burst bright enough to make machines forget what they were doing.',
        look: { archetype: 'lumen.mote', variant: 1 } },

      // ---------------- Rare (budget 75) ----------------
      { id: 'rust_hewer', name: 'Rust Hewer', footprint: 'I2', rarity: 'rare', faction: 'foundry', damageType: 'kinetic',
        damage: 36, attackSpeed: 1.4, range: 3.5, projectileSpeed: 14,
        effects: { shred: { perStack: 0.04, max: 0.2, duration: 4 } },
        role: 'Shred up to +20% damage taken',
        flavor: 'Takes armor off in strips so others can finish the job.',
        look: { archetype: 'foundry.drill', variant: 1 } },
      { id: 'picket_rifle', name: 'Picket Rifle', footprint: 'I3', rarity: 'rare', faction: 'foundry', damageType: 'kinetic',
        damage: 60, attackSpeed: 0.9, range: 5, projectileSpeed: 24, targeting: 'strongest',
        effects: { crit: { chance: 0.25, mult: 2.5 } },
        role: 'Long-range sniper, targets the toughest',
        flavor: 'Picks the biggest thing on the ring and keeps picking it.',
        look: { archetype: 'foundry.rail', variant: 0 } },
      { id: 'rivet_organ', name: 'Rivet Organ', footprint: 'L3', rarity: 'rare', faction: 'foundry', damageType: 'kinetic',
        damage: 14, attackSpeed: 2.0, range: 3.5, projectileSpeed: 18,
        effects: { multishot: { count: 3 } },
        role: 'Shoots three targets at once',
        flavor: 'Three pipes, three targets, one hymn of rivets.',
        look: { archetype: 'foundry.hammer', variant: 0 } },
      { id: 'thorn_warden', name: 'Thorn Warden', footprint: 'L3', rarity: 'rare', faction: 'verdant', damageType: 'thermal',
        damage: 46, attackSpeed: 1.3, range: 3.5, projectileSpeed: 12,
        effects: { stun: { chance: 0.25, duration: 1.0 } },
        role: 'Stun: roots 1 s',
        flavor: 'Roots grab, machines stop, the warden keeps hitting.',
        look: { archetype: 'verdant.vine', variant: 1 } },
      { id: 'smolder_gourd', name: 'Smolder Gourd', footprint: 'I2', rarity: 'rare', faction: 'verdant', damageType: 'thermal',
        damage: 24, attackSpeed: 1.0, range: 3.5, projectileSpeed: 9,
        effects: { splash: { radius: 1.0, pct: 0.4 }, burn: { pct: 0.5, duration: 3 } },
        role: 'Splash burn',
        flavor: 'Bursts into burning pulp that keeps cooking the crowd.',
        look: { archetype: 'verdant.pitcher', variant: 0 } },
      { id: 'prism_wisp', name: 'Prism Wisp', footprint: 'L3', rarity: 'rare', faction: 'lumen', damageType: 'arc',
        damage: 22, attackSpeed: 1.2, range: 3.5, projectileSpeed: 0,
        effects: { chain: { bounces: 5, range: 2.2, falloff: 0.15 } },
        role: 'Chains to 5 with falloff',
        flavor: 'Splits one bolt into five, each a little dimmer than the last.',
        look: { archetype: 'lumen.prism', variant: 0 } },
      { id: 'glass_heron', name: 'Glass Heron', footprint: 'I3', rarity: 'rare', faction: 'lumen', damageType: 'arc',
        damage: 40, attackSpeed: 1.3, range: 4.5, projectileSpeed: 0,
        effects: { crit: { chance: 0.3, mult: 2.5 } },
        role: 'Long-range arc crits',
        flavor: 'Stands still for a long time, then hits very hard.',
        look: { archetype: 'lumen.needle', variant: 1 } },
      { id: 'seer_lantern', name: 'Seer Lantern', footprint: 'I2', rarity: 'rare', faction: 'lumen', damageType: 'arc',
        damage: 40, attackSpeed: 1.4, range: 4, projectileSpeed: 0,
        effects: { mark: { pct: 0.15, duration: 3 } },
        role: 'Mark: target takes +15% from all',
        flavor: 'Lights up a target so the whole board can see its weak spots.',
        look: { archetype: 'lumen.lens', variant: 1 } },

      // ---------------- Epic (budget 210) ----------------
      { id: 'anvil_saint', name: 'Anvil Saint', footprint: 'O', rarity: 'epic', faction: 'foundry', damageType: 'kinetic',
        damage: 75, attackSpeed: 1.4, range: 3.5, projectileSpeed: 16,
        effects: { aura: { radius: 1, attackSpeed: 0.2 } },
        role: 'Aura: neighbours +20% attack speed',
        flavor: 'Strikes the beat the whole neighbourhood fires to.',
        look: { archetype: 'foundry.anvil', variant: 0 } },
      { id: 'slag_kettle', name: 'Slag Kettle', footprint: 'L3', rarity: 'epic', faction: 'foundry', damageType: 'thermal',
        damage: 70, attackSpeed: 1.0, range: 4, projectileSpeed: 9,
        effects: { splash: { radius: 1.0, pct: 0.5 }, burn: { pct: 0.4, duration: 2 } },
        role: 'Thermal splash burn: Foundry answer to plating',
        flavor: 'Tips molten slag on the ring. The ring does not enjoy it.',
        look: { archetype: 'foundry.mortar', variant: 1 } },
      { id: 'pyre_thistle', name: 'Pyre Thistle', footprint: 'T', rarity: 'epic', faction: 'verdant', damageType: 'thermal',
        damage: 110, attackSpeed: 1.5, range: 4, projectileSpeed: 13, targeting: 'weakest',
        effects: { execute: { threshold: 0.3, mult: 2 } },
        role: 'Execute: double damage under 30% HP',
        flavor: 'Ignores the healthy. Ends the weak.',
        look: { archetype: 'verdant.antler', variant: 1 } },
      { id: 'mire_matron', name: 'Mire Matron', footprint: 'S', rarity: 'epic', faction: 'verdant', damageType: 'thermal',
        damage: 60, attackSpeed: 0.9, range: 4, projectileSpeed: 9,
        effects: { splash: { radius: 1.2, pct: 0.5 }, slow: { pct: 0.3, duration: 2 } },
        role: 'Splash slow 30%',
        flavor: 'Turns a stretch of track into a swamp, which is her idea of hospitality.',
        look: { archetype: 'verdant.spore', variant: 0 } },
      { id: 'storm_orrery', name: 'Storm Orrery', footprint: 'O', rarity: 'epic', faction: 'lumen', damageType: 'arc',
        damage: 70, attackSpeed: 1.2, range: 4, projectileSpeed: 0,
        effects: { chain: { bounces: 4, range: 2.2, falloff: 0.2 } },
        role: 'Chains to 4',
        flavor: 'Its rings spin up a storm and hand it out in pieces.',
        look: { archetype: 'lumen.coil', variant: 1 } },
      { id: 'verdict_lens', name: 'Verdict Lens', footprint: 'L', rarity: 'epic', faction: 'lumen', damageType: 'arc',
        damage: 70, attackSpeed: 1.2, range: 4.5, projectileSpeed: 0,
        effects: { chain: { bounces: 2, range: 2, falloff: 0.3 }, mark: { pct: 0.2, duration: 3 } },
        role: 'Chain mark: +20% damage taken',
        flavor: "Passes judgement in a chain. The judgement is 'take more damage'.",
        look: { archetype: 'lumen.lattice', variant: 0 } },

      // ---------------- Legendary (budget 600) ----------------
      { id: 'hailmaker', name: 'Hailmaker', footprint: 'J', rarity: 'legendary', faction: 'foundry', damageType: 'kinetic',
        damage: 118, attackSpeed: 1.5, range: 4.5, projectileSpeed: 20,
        effects: { multishot: { count: 4 } },
        role: 'Shoots four targets at once',
        flavor: 'Four barrels and a supply line that never runs dry.',
        look: { archetype: 'foundry.gatling', variant: 0 } },
      { id: 'rot_monarch', name: 'Rot Monarch', footprint: 'T', rarity: 'legendary', faction: 'verdant', damageType: 'thermal',
        damage: 220, attackSpeed: 1.2, range: 4.5, projectileSpeed: 12,
        effects: { burn: { pct: 0.8, duration: 4, spread: 1.5 } },
        role: 'Burn that spreads on death',
        flavor: 'Its burn outlives the target and moves in next door.',
        look: { archetype: 'verdant.monarch', variant: 0 } },
      { id: 'old_mangrove', name: 'Old Mangrove', footprint: 'Z', rarity: 'legendary', faction: 'verdant', damageType: 'thermal',
        damage: 150, attackSpeed: 1.0, range: 4.5, projectileSpeed: 9,
        effects: { splash: { radius: 1.5, pct: 0.5 }, slow: { pct: 0.2, duration: 2.5 }, stun: { chance: 0.1, duration: 1 } },
        role: 'Wide splash, slow and root',
        flavor: 'Roots across the track. Things that pass it slow down, then stop.',
        look: { archetype: 'verdant.vine', variant: 0 } },
      { id: 'corona_loom', name: 'Corona Loom', footprint: 'O', rarity: 'legendary', faction: 'lumen', damageType: 'arc',
        damage: 230, attackSpeed: 1.2, range: 4.5, projectileSpeed: 12,
        effects: { splash: { radius: 1.4, pct: 0.7 } },
        role: 'Heavy arc splash',
        flavor: 'Weaves a sheet of light and drops it on a crowd.',
        look: { archetype: 'lumen.halo', variant: 0 } },
      { id: 'quiet_comet', name: 'Quiet Comet', footprint: 'I4', rarity: 'legendary', faction: 'lumen', damageType: 'arc',
        damage: 300, attackSpeed: 1.25, range: 5.5, projectileSpeed: 30, targeting: 'strongest',
        effects: { crit: { chance: 0.3, mult: 3 } },
        role: 'Sniper: toughest target, big crits',
        flavor: 'One shot, chosen carefully, at whatever is hardest to kill.',
        look: { archetype: 'lumen.lattice', variant: 1 } },

      // ---------------- Hidden (budget 1950, recipes only) ----------------
      { id: 'cathedral_engine', name: 'Cathedral Engine', footprint: 'U5', rarity: 'hidden', faction: 'foundry', damageType: 'kinetic',
        damage: 596, attackSpeed: 1.0, range: 4, projectileSpeed: 18,
        effects: { multishot: { count: 2 }, aura: { radius: 1, attackSpeed: 0.15 } },
        role: 'Two targets; aura: neighbours +15% attack speed',
        flavor: 'A forge, an organ and a choir of gears. Everything nearby fires faster.',
        look: { archetype: 'foundry.hero3', variant: 0 } },
      { id: 'plumb_line', name: 'Plumb Line', footprint: 'I4', rarity: 'hidden', faction: 'foundry', damageType: 'kinetic',
        damage: 900, attackSpeed: 1.4, range: 5.5, projectileSpeed: 30, targeting: 'strongest',
        effects: { crit: { chance: 0.25, mult: 3 } },
        role: 'Very long-range sniper',
        flavor: 'Measures the distance to the target, then closes it at thirty cells a second.',
        look: { archetype: 'foundry.hero4', variant: 0 } },
      { id: 'gnasher_mill', name: 'Gnasher Mill', footprint: 'O', rarity: 'hidden', faction: 'foundry', damageType: 'kinetic',
        damage: 260, attackSpeed: 1.6, range: 4.5, projectileSpeed: 18,
        effects: { multishot: { count: 3 }, shred: { perStack: 0.05, max: 0.3, duration: 4 } },
        role: 'Three targets, heavy shred',
        flavor: 'Feeds armor in one end and leaves only scrap at the other.',
        look: { archetype: 'foundry.hero2', variant: 0 } },
      { id: 'cinder_regent', name: 'Cinder Regent', footprint: 'T', rarity: 'hidden', faction: 'verdant', damageType: 'thermal',
        damage: 310, attackSpeed: 1.0, range: 4.5, projectileSpeed: 11,
        effects: { splash: { radius: 1.2, pct: 0.5 }, burn: { pct: 1.0, duration: 4, spread: 2 } },
        role: 'Splash burn that spreads',
        flavor: "Rot Monarch's heir. The fire is the inheritance.",
        look: { archetype: 'verdant.hero3', variant: 0 } },
      { id: 'mirefather', name: 'Mirefather', footprint: 'P5', rarity: 'hidden', faction: 'verdant', damageType: 'thermal',
        damage: 433, attackSpeed: 1.0, range: 4.5, projectileSpeed: 9,
        effects: { splash: { radius: 1.5, pct: 0.6 }, slow: { pct: 0.3, duration: 3 } },
        role: 'Wide splash slow 30%',
        flavor: 'The swamp that grew a spine. Nothing hurries near it.',
        look: { archetype: 'verdant.hero4', variant: 0 } },
      { id: 'briar_sovereign', name: 'Briar Sovereign', footprint: 'Z', rarity: 'hidden', faction: 'verdant', damageType: 'thermal',
        damage: 718, attackSpeed: 1.5, range: 4.5, projectileSpeed: 14, targeting: 'weakest',
        effects: { execute: { threshold: 0.35, mult: 2.5 }, stun: { chance: 0.2, duration: 1.2 } },
        role: 'Execute and root',
        flavor: 'Holds the weak in thorns until they finish dying.',
        look: { archetype: 'verdant.hero2', variant: 0 } },
      { id: 'null_cantor', name: 'Null Cantor', footprint: 'L', rarity: 'hidden', faction: 'lumen', damageType: 'arc',
        damage: 720, attackSpeed: 1.5, range: 5, projectileSpeed: 0,
        effects: { mark: { pct: 0.3, duration: 3 } },
        role: 'Mark: target takes +30% from all',
        flavor: 'Sings one note, and every machine that hears it starts to come apart.',
        look: { archetype: 'lumen.hero2', variant: 0 } },
      { id: 'aurora_spindle', name: 'Aurora Spindle', footprint: 'P5', rarity: 'hidden', faction: 'lumen', damageType: 'arc',
        damage: 360, attackSpeed: 1.3, range: 4.5, projectileSpeed: 0,
        effects: { chain: { bounces: 6, range: 2.5, falloff: 0.1 }, stun: { chance: 0.1, duration: 0.5 } },
        role: 'Chains to 6, light stun',
        flavor: 'Spins lightning into thread and stitches the ring together.',
        look: { archetype: 'lumen.hero3', variant: 0 } },

      // ---------------- Mythic (budget 6500, recipes only, need a Hidden) ----------------
      { id: 'long_shot', name: 'The Long Shot', footprint: 'P5', rarity: 'mythic', faction: 'foundry', damageType: 'kinetic',
        damage: 2222, attackSpeed: 1.5, range: 99, projectileSpeed: 40, targeting: 'strongest',
        effects: { crit: { chance: 0.05, mult: 20 } },
        role: 'Unlimited range, 5% chance of a 20x crit',
        flavor: 'Sees the whole ring. Rarely misses. Occasionally ends things.',
        look: { archetype: 'foundry.hero1', variant: 0 } },
      { id: 'slow_green', name: 'The Slow Green', footprint: 'U5', rarity: 'mythic', faction: 'verdant', damageType: 'thermal',
        damage: 474, attackSpeed: 1.0, range: 5, projectileSpeed: 10,
        effects: { splash: { radius: 2, pct: 0.6 }, burn: { pct: 0.8, duration: 4, spread: 2 }, slow: { pct: 0.25, duration: 2 } },
        role: 'Huge splash, spreading burn, slow',
        flavor: 'Everything grows over eventually. It just helps.',
        look: { archetype: 'verdant.hero1', variant: 0 } },
      { id: 'ninth_sun', name: 'Ninth Sun', footprint: 'P5', rarity: 'mythic', faction: 'lumen', damageType: 'arc',
        damage: 907, attackSpeed: 1.5, range: 5, projectileSpeed: 0,
        effects: { chain: { bounces: 4, range: 2.5, falloff: 0.15 }, splash: { radius: 1.2, pct: 0.5 }, mark: { pct: 0.2, duration: 3 } },
        role: 'Chain splash that marks',
        flavor: 'There were eight. This one keeps the score.',
        look: { archetype: 'lumen.hero1', variant: 0 } },
    ],

    // =====================================================================================
    // RECIPES: 8 Hidden, 3 Mythic. Ingredients belong together by faction and idea.
    // =====================================================================================
    recipes: [
      { id: 'iron_liturgy', name: 'Iron Liturgy', result: 'cathedral_engine',
        ingredients: [{ unit: 'anvil_saint', count: 1 }, { unit: 'rivet_organ', count: 3 }, { unit: 'rust_hewer', count: 1 }] },
      { id: 'true_sight', name: 'True Sight', result: 'plumb_line',
        ingredients: [{ unit: 'picket_rifle', count: 3 }, { unit: 'glass_heron', count: 2 }] },
      { id: 'scrap_tithe', name: 'Scrap Tithe', result: 'gnasher_mill',
        ingredients: [{ unit: 'hailmaker', count: 1, minRank: 'C' }, { unit: 'rust_hewer', count: 3 }] },
      { id: 'succession', name: 'Succession', result: 'cinder_regent',
        ingredients: [{ unit: 'rot_monarch', count: 1 }, { unit: 'slag_kettle', count: 1 }, { unit: 'smolder_gourd', count: 2 }] },
      { id: 'low_water', name: 'Low Water', result: 'mirefather',
        ingredients: [{ unit: 'mire_matron', count: 1 }, { unit: 'thorn_warden', count: 1 }, { unit: 'smolder_gourd', count: 1 }, { unit: 'tar_bloom', count: 2 }] },
      { id: 'thicket_oath', name: 'Thicket Oath', result: 'briar_sovereign',
        ingredients: [{ unit: 'pyre_thistle', count: 1, minRank: 'B' }, { unit: 'thorn_warden', count: 2 }, { unit: 'smolder_gourd', count: 1 }, { unit: 'cinder_thistle', count: 1 }] },
      { id: 'witness_choir', name: 'Witness Choir', result: 'null_cantor',
        ingredients: [{ unit: 'seer_lantern', count: 3 }, { unit: 'verdict_lens', count: 1 }, { unit: 'glass_heron', count: 1 }] },
      { id: 'cold_weave', name: 'Cold Weave', result: 'aurora_spindle',
        ingredients: [{ unit: 'storm_orrery', count: 1 }, { unit: 'prism_wisp', count: 3 }, { unit: 'seer_lantern', count: 1 }] },
      // Mythic
      { id: 'long_exposure', name: 'Long Exposure', result: 'long_shot',
        ingredients: [{ unit: 'plumb_line', count: 1 }, { unit: 'quiet_comet', count: 1, minRank: 'C' }, { unit: 'picket_rifle', count: 1 }] },
      { id: 'deep_roots', name: 'Deep Roots', result: 'slow_green',
        ingredients: [{ unit: 'mirefather', count: 1 }, { unit: 'old_mangrove', count: 1, minRank: 'C' }, { unit: 'thorn_warden', count: 1 }] },
      { id: 'ninth_dawn', name: 'Ninth Dawn', result: 'ninth_sun',
        ingredients: [{ unit: 'null_cantor', count: 1 }, { unit: 'corona_loom', count: 1 }, { unit: 'storm_orrery', count: 1 }] },
    ],

    sets: [
      { id: 'full_house', name: 'Full House', type: 'sameUnit', count: 8,
        bonus: [{ stat: 'damage', value: 1.0 }], text: '8 copies of one unit: that unit +100% damage' },
      { id: 'tri_colour', name: 'Tri-Colour', type: 'factions', each: 8,
        bonus: [{ stat: 'damage', value: 0.15 }], text: '8+ units of every faction: all units +15% damage' },
      { id: 'packed_ring', name: 'Packed Ring', type: 'unitCount', count: 60,
        bonus: [{ stat: 'damage', value: 0.20 }], text: '60+ units on the board: all units +20% damage' },
      // Named squads: four specific Epic/Legendary/Hidden units on the board together.
      { id: 'ember_court', name: 'Ember Court', type: 'squad',
        units: ['slag_kettle', 'pyre_thistle', 'rot_monarch', 'cinder_regent'],
        bonus: [{ stat: 'burn', value: 0.5 }, { stat: 'damage', value: 0.1, filter: { damageType: 'thermal' } }],
        text: 'All burns +50%, thermal units +10% damage' },
      { id: 'long_night', name: 'Long Night', type: 'squad',
        units: ['mire_matron', 'verdict_lens', 'old_mangrove', 'mirefather'],
        bonus: [{ stat: 'enemySlow', value: 0.15 }],
        text: 'Every enemy moves 15% slower (bosses 7.5%)' },
      { id: 'clockwork_mass', name: 'Clockwork Mass', type: 'squad',
        units: ['anvil_saint', 'hailmaker', 'cathedral_engine', 'gnasher_mill'],
        bonus: [{ stat: 'attackSpeed', value: 0.2, filter: { faction: 'foundry' } }],
        text: 'Foundry units +20% attack speed' },
      { id: 'star_chart', name: 'Star Chart', type: 'squad',
        units: ['storm_orrery', 'corona_loom', 'quiet_comet', 'null_cantor'],
        bonus: [{ stat: 'range', value: 0.5 }, { stat: 'critChance', value: 0.1 }],
        text: 'All units +0.5 range and +10% crit chance' },
    ],

    tuning: {
      maxPins: 3,
      minSpeedMult: 0.25,      // slows can never push an enemy below this fraction of its speed
      bucketLength: 0.5,       // path bucket size (cells) for range queries
      spawnPairGap: 0.35,      // spacing along the path between enemies of one double slot
      placementPack: 2,        // suggestPlacement: score per footprint edge touching something solid
    },
  };
})();


