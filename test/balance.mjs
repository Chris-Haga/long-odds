// Balance runner: bots x difficulties x map seeds x game seeds, in parallel worker threads.
//
// node test/balance.mjs [--maps 20] [--seeds 200] [--legacy] [--bots naive,basic,planner]
//                       [--diffs easy,normal,hard] [--combos default|all] [--json out.json]
//   --legacy   run on the v1 rectangle board instead of random maps (baseline)
//   --combos default runs the five target rows from data.js; all runs every bot x difficulty
import os from 'node:os';
import fs from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { loadLO } from './load.mjs';
import { playGame } from './bot.mjs';

if (!isMainThread) {
  const LO = loadLO();
  if (workerData && workerData.v1) { for (const u of LO.data.units) u.footprint = '1'; for (const r of LO.data.rarities) r.cells = [1, 5]; }
  if (workerData && workerData.overrides) applyOverrides(LO.data, workerData.overrides);
  const geoCache = new Map();
  parentPort.on('message', (job) => {
    if (job === null) { process.exit(0); }
    let geo = geoCache.get(job.mapSeed);
    if (!geo) { geo = LO.buildGeometry(LO.createMap(job.mapSeed)); geoCache.set(job.mapSeed, geo); }
    const r = playGame(LO, { bot: job.bot, difficulty: job.difficulty, seed: job.seed, mapSeed: job.mapSeed, geo });
    parentPort.postMessage(r);
  });
} else setTimeout(main, 0);

function applyOverrides(data, o) {
  // o: { 'path.to.key': value }
  for (const k of Object.keys(o)) {
    const parts = k.split('.');
    let t = data;
    for (let i = 0; i < parts.length - 1; i++) t = t[parts[i]];
    t[parts[parts.length - 1]] = o[k];
  }
}

const TARGETS = [
  { bot: 'naive', difficulty: 'normal', test: (s) => s.median >= 8 && s.median <= 14, text: 'dies in waves 8-14' },
  { bot: 'basic', difficulty: 'normal', test: (s) => s.median >= 22 && s.median <= 32 && s.win < 0.15, text: 'median 22-32, win <15%' },
  { bot: 'planner', difficulty: 'normal', test: (s) => s.win >= 0.40 && s.win <= 0.70, text: 'win 40-70%' },
  { bot: 'basic', difficulty: 'easy', test: (s) => s.win > 0.5, text: 'win > 50%' },
  { bot: 'planner', difficulty: 'hard', test: (s) => s.win >= 0.10 && s.win <= 0.30, text: 'win 10-30%' },
];

async function main() {
  const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; };
  const has = (k) => process.argv.includes('--' + k);
  const nMaps = +arg('maps', 20), nSeeds = +arg('seeds', 200);
  const v1 = has('v1');
  const legacy = has('legacy') || v1;
  const overrides = arg('set', null) ? JSON.parse(arg('set')) : null;
  let combos;
  if (arg('combos', 'default') === 'all') {
    combos = [];
    for (const b of arg('bots', 'naive,basic,planner').split(',')) for (const d of arg('diffs', 'easy,normal,hard').split(',')) combos.push({ bot: b, difficulty: d });
  } else {
    const bots = arg('bots', null), diffs = arg('diffs', null);
    combos = TARGETS.filter((t) => (!bots || bots.split(',').includes(t.bot)) && (!diffs || diffs.split(',').includes(t.difficulty)));
  }
  const maps = legacy ? ['legacy'] : Array.from({ length: nMaps }, (_, i) => 'bal' + (i + 1));
  const seedsPerMap = legacy ? nSeeds : Math.max(1, Math.round(nSeeds / 1));
  const jobs = [];
  for (const c of combos) for (const m of maps) for (let s = 1; s <= seedsPerMap; s++) jobs.push({ bot: c.bot, difficulty: c.difficulty, seed: s, mapSeed: m });
  const nW = Math.max(1, Math.min(os.cpus().length - 1, +arg('workers', 15)));
  const t0 = Date.now();
  const results = await runPool(jobs, nW, overrides, v1);
  const secs = (Date.now() - t0) / 1000;
  console.log(`${jobs.length} games on ${nW} workers in ${secs.toFixed(0)} s (${v1 ? 'v1 rules on the legacy board' : legacy ? 'legacy board' : maps.length + ' maps'} x ${seedsPerMap} seeds)${overrides ? ' overrides ' + JSON.stringify(overrides) : ''}`);
  report(results, combos, maps);
  if (arg('json', null)) fs.writeFileSync(arg('json'), JSON.stringify(results));
}

function runPool(jobs, n, overrides, v1) {
  return new Promise((resolve) => {
    const out = new Array(jobs.length);
    let next = 0, done = 0;
    const file = fileURLToPath(import.meta.url);
    for (let w = 0; w < n; w++) {
      const wk = new Worker(file, { workerData: { overrides, v1 } });
      let cur = -1;
      const feed = () => {
        if (next >= jobs.length) { wk.postMessage(null); return; }
        cur = next++;
        wk.postMessage(jobs[cur]);
      };
      wk.on('message', (r) => {
        out[cur] = r; done++;
        if (process.stderr.isTTY && done % 50 === 0) process.stderr.write(`\r${done}/${jobs.length}`);
        if (done === jobs.length) resolve(out);
        feed();
      });
      wk.on('error', (e) => { console.error(e); process.exit(1); });
      feed();
    }
  });
}

export function summarize(rs) {
  const waves = rs.map((r) => r.wave).sort((a, b) => a - b);
  const q = (p) => waves[Math.min(waves.length - 1, Math.floor(p * waves.length))];
  const wins = rs.filter((r) => r.win).length;
  const boss = rs.filter((r) => r.reason === 'boss').length, over = rs.filter((r) => r.reason === 'overrun').length;
  return { n: rs.length, median: q(0.5), p10: q(0.1), p90: q(0.9), win: wins / rs.length, boss, over };
}

function report(results, combos, maps) {
  const pad = (s, n) => String(s).padEnd(n);
  console.log(pad('bot', 9) + pad('diff', 8) + pad('median', 8) + pad('p10-p90', 9) + pad('win', 7) + pad('boss/over', 11) + pad('target', 26) + 'result');
  for (const c of combos) {
    const rs = results.filter((r) => r.bot === c.bot && r.difficulty === c.difficulty);
    const s = summarize(rs);
    const t = TARGETS.find((x) => x.bot === c.bot && x.difficulty === c.difficulty);
    console.log(pad(c.bot, 9) + pad(c.difficulty, 8) + pad(s.median, 8) + pad(s.p10 + '-' + s.p90, 9) + pad((100 * s.win).toFixed(0) + '%', 7) + pad(s.boss + '/' + s.over, 11) + pad(t ? t.text : '', 26) + (t ? (t.test(s) ? 'PASS' : 'FAIL') : ''));
  }
  // per-map planner/normal win rate (target 35-75% on every map)
  const pn = results.filter((r) => r.bot === 'planner' && r.difficulty === 'normal');
  if (pn.length && maps.length > 1) {
    const per = maps.map((m) => { const rs = pn.filter((r) => r.mapSeed === m); return { m, s: summarize(rs) }; });
    const bad = per.filter((p) => p.s.win < 0.35 || p.s.win > 0.75);
    console.log('planner/normal win by map: ' + per.map((p) => (100 * p.s.win).toFixed(0)).join(' ') + `  -> ${bad.length ? 'FAIL (' + bad.map((b) => b.m).join(', ') + ')' : 'PASS (all 35-75%)'}`);
  }
  // run feel and dominance for planner/normal
  if (pn.length) {
    const dmg = {}; let tot = 0, beacon = 0;
    for (const r of pn) { for (const k in r.damageByUnit) { dmg[k] = (dmg[k] || 0) + r.damageByUnit[k]; tot += r.damageByUnit[k]; } beacon += r.beaconDamage; }
    const top = Object.keys(dmg).sort((a, b) => dmg[b] - dmg[a])[0];
    const med = (arr) => { const v = arr.filter((x) => x !== undefined).sort((a, b) => a - b); return v.length ? v[v.length >> 1] : '-'; };
    const firsts = ['rare', 'epic', 'legendary', 'hidden', 'mythic'].map((k) => `${k} w${med(pn.map((r) => r.firstAt[k]))} (${Math.round(100 * pn.filter((r) => r.firstAt[k] !== undefined).length / pn.length)}%)`).join(', ');
    const allTiers = pn.filter((r) => r.tickets.bronze > 0 && r.tickets.silver > 0 && r.tickets.gold > 0).length;
    console.log(`planner/normal: top unit ${top} ${(100 * dmg[top] / (tot + beacon)).toFixed(0)}% of damage, Beacon ${(100 * beacon / (tot + beacon)).toFixed(1)}%; buys all three tiers in ${Math.round(100 * allTiers / pn.length)}% of runs`);
    console.log(`  first: ${firsts}; shapes on board at end median ${med(pn.map((r) => r.shapes))}; units ${med(pn.map((r) => r.units))}, cells used ${med(pn.map((r) => r.cellsUsed))}; no_room hits median ${med(pn.map((r) => r.noRoom))}`);
  }
}
