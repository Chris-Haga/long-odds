/*
 * Long Odds - main.js  (LO.main)
 * Boot, WebGL check, the fixed-step loop (30 Hz sim, 1x/2x/3x, pause), the title attract mode,
 * meta progress in localStorage (best effort: every access is wrapped), context-loss recovery and
 * the hot-reload hook.
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};

  // ---------------------------------------------------------------- storage (never throws)
  const KEY = 'longOdds.meta.v1';
  const store = {
    ok: false,
    read() {
      try { const s = globalThis.localStorage.getItem(KEY); store.ok = true; return s ? JSON.parse(s) : null; } catch (e) { store.ok = false; return null; }
    },
    write(obj) {
      try { globalThis.localStorage.setItem(KEY, JSON.stringify(obj)); store.ok = true; return true; } catch (e) { store.ok = false; return false; }
    },
    clear() { try { globalThis.localStorage.removeItem(KEY); } catch (e) { /* ignore */ } },
  };
  function defaultMeta() {
    return {
      best: { easy: 0, normal: 0, hard: 0 }, wins: { easy: 0, normal: 0, hard: 0 },
      recipes: [], seen: [], serials: {}, runs: 0,
      settings: { quality: 'auto', reducedMotion: 'system', coachDone: false },
    };
  }
  function loadMeta() {
    const m = defaultMeta();
    const s = store.read();
    if (s && typeof s === 'object') {
      try {
        if (s.best && typeof s.best === 'object') for (const k in m.best) m.best[k] = +s.best[k] || 0;
        if (s.wins && typeof s.wins === 'object') for (const k in m.wins) m.wins[k] = +s.wins[k] || 0;
        if (Array.isArray(s.recipes)) m.recipes = s.recipes.filter((x) => typeof x === 'string');
        if (Array.isArray(s.seen)) m.seen = s.seen.filter((x) => typeof x === 'string');
        if (s.serials && typeof s.serials === 'object') m.serials = s.serials;
        m.runs = +s.runs || 0;
        if (s.settings && typeof s.settings === 'object') Object.assign(m.settings, s.settings);
      } catch (e) { /* keep defaults */ }
    }
    return m;
  }

  // ---------------------------------------------------------------- state
  const M = {
    meta: null, store, R: null, game: null, attract: null, mode: 'boot',
    speed: 1, paused: false, pauseReason: '', debug: false, lost: false,
    fps: 60, frameMs: 16.7,
  };
  let saveT = 0;
  M.saveMeta = function (now) {
    if (now) { saveT = 0; store.write(M.meta); return; }
    if (!saveT) saveT = setTimeout(() => { saveT = 0; store.write(M.meta); }, 400);
  };
  M.reducedMotion = function () {
    const s = M.meta.settings.reducedMotion;
    if (s === 'on') return true;
    if (s === 'off') return false;
    try { return !!(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; }
  };

  function webglAvailable() {
    try {
      const c = document.createElement('canvas');
      return !!(globalThis.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl') || c.getContext('experimental-webgl')));
    } catch (e) { return false; }
  }

  // ---------------------------------------------------------------- attract mode (title)
  let attractClock = 0;
  function makeAttract() {
    const data = LO.data;
    const g = LO.createGame({ seed: (Math.random() * 1e9) | 0, difficulty: 'easy' });
    g.debug.setNoLose(true); g.debug.setWavesPaused(true);
    const by = (r) => data.units.filter((u) => u.rarity === r);
    const pick = (arr, n) => { const a = arr.slice(), out = []; while (a.length && out.length < n) out.push(a.splice((Math.random() * a.length) | 0, 1)[0]); return out; };
    const roster = [].concat(pick(by('common'), 4), pick(by('uncommon'), 4), pick(by('rare'), 4), pick(by('epic'), 2), pick(by('legendary'), 1), pick(by('hidden'), 1));
    // each defender goes where the placement advice puts it (reach the most road, packed tight)
    roster.forEach((d) => {
      const p = g.findPlacement(d.footprint);
      if (!p) return;
      const u = g.debug.placeUnit(d.id, p.anchor, { rot: p.rot, kills: (Math.random() * 120) | 0 });
      const s2 = u && g.suggestPlacement(u.uid);
      if (s2) g.move(u.uid, s2.anchor, s2.rot);
    });
    return g;
  }
  function attractTick(dt) {
    const g = M.attract;
    if (!g) return;
    attractClock += dt;
    if (attractClock > 0.45 && g.state.enemyCount < 24) {
      attractClock = 0;
      const ks = ['drone', 'drone', 'skitter', 'hulk', 'swarmling', 'mender', 'warded'].filter((k) => LO.data.enemies.kinds[k]);
      const k = ks[(Math.random() * ks.length) | 0];
      g.debug.spawnEnemy(k, { wave: 22 });
    }
    if (g.state.time > 240) { M.attract = makeAttract(); M.R.attach(M.attract, { sound: false }); }
  }

  // ---------------------------------------------------------------- runs
  // mapSeed: replay a known island; default: the run seed, so every run gets a new map
  M.startRun = function (difficulty, mapSeed) {
    const seed = ((Math.random() * 2 ** 31) | 0) ^ Date.now();
    const g = LO.createGame({ seed, difficulty, mapSeed: mapSeed === undefined ? seed : mapSeed });
    M.game = g; M.mode = 'game';
    M.attract = null;
    M.R.attach(g, { sound: true });
    M.setSpeed(1);
    M.paused = false; M.pauseReason = '';
    acc = 0;
    M.meta.runs++; M.saveMeta();
    if (LO.audio) { LO.audio.music.setBoss(false); LO.audio.music.setPressure(0); LO.audio.music.start(); }
    LO.ui.onRunStart(g);
  };
  M.toTitle = function () {
    M.game = null; M.mode = 'title';
    M.attract = makeAttract();
    M.R.attach(M.attract, { sound: false });
    M.paused = false; M.pauseReason = '';
    M.setSpeed(1);
    if (LO.audio) { LO.audio.music.setBoss(false); LO.audio.music.setPressure(0); }
    LO.ui.onTitle();
  };
  M.setSpeed = function (n) {
    M.speed = Math.max(1, Math.min(3, n | 0));
    if (LO.audio) LO.audio.setSpeed(M.speed);
    if (LO.ui && LO.ui.onSpeed) LO.ui.onSpeed(M.speed);
  };
  M.setPaused = function (p, reason) {
    M.paused = !!p; M.pauseReason = p ? (reason || 'user') : '';
    if (LO.ui && LO.ui.onPause) LO.ui.onPause(M.paused, M.pauseReason);
  };
  M.recordEnd = function (diff, wave, won) {
    const m = M.meta;
    const prev = m.best[diff] || 0;
    if (wave > prev) m.best[diff] = wave;
    if (won) m.wins[diff] = (m.wins[diff] || 0) + 1;
    M.saveMeta(true);
    return wave > prev;
  };

  // ---------------------------------------------------------------- loop
  let acc = 0, last = 0, rafId = 0, fpsAcc = 0, fpsN = 0;
  function loop(now) {
    rafId = requestAnimationFrame(loop);
    if (M.lost) return;
    let dt = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    if (dt > 0.25) dt = 0.25;
    if (dt < 0) dt = 0;
    frame(dt);
  }
  /** test hook: run n frames of dt seconds synchronously (works while the tab is throttled); returns ms per frame incl. a GPU sync */
  M.debugStep = function (n, dt, sync) {
    const gl = M.R.sc.renderer.getContext(), px = new Uint8Array(4);
    const t0 = performance.now();
    for (let i = 0; i < (n || 1); i++) { frame(dt || 1 / 60); if (sync) gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); }
    return (performance.now() - t0) / (n || 1);
  };
  function frame(dt) {
    fpsAcc += dt; fpsN++;
    if (fpsAcc >= 0.5) { M.fps = fpsN / fpsAcc; M.frameMs = fpsAcc * 1000 / fpsN; fpsAcc = 0; fpsN = 0; }
    const R = M.R;
    const g = M.mode === 'game' ? M.game : M.attract;
    let steps = 0;
    if (g) {
      const DT = g.dt;
      const running = M.mode === 'game' ? !M.paused : true;
      if (running) {
        acc += dt * (M.mode === 'game' ? M.speed : 1) * R.sc.timeScale;
        const maxSteps = M.speed * 3 + 1;
        while (acc >= DT && steps < maxSteps) {
          if (!g.step()) { acc = 0; break; }
          acc -= DT; steps++;
        }
        if (steps >= maxSteps && acc > DT) acc = DT * 0.5; // drop the backlog instead of spiralling
      }
      if (M.mode !== 'game') attractTick(dt);
    }
    const alpha = g ? Math.min(1, acc / g.dt) : 1;
    try {
      R.frame(dt, alpha);
    } catch (e) { console.error(e); }
    try { LO.ui.frame(dt, steps); } catch (e) { console.error(e); }
  }

  // ---------------------------------------------------------------- context loss
  function hookContext(canvas) {
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      M.lost = true;
      if (M.mode === 'game' && !M.paused) M.setPaused(true, 'context');
      LO.ui.showGlLost(true);
    }, false);
    canvas.addEventListener('webglcontextrestored', () => {
      try {
        const old = M.R;
        const hooks = old.hooks;
        // the old GPU objects died with the lost context: drop them without deleting (deleting would warn)
        try { old.detach(); } catch (e) { /* ignore */ }
        M.R = LO.render.create(canvas, { quality: M.meta.settings.quality, reducedMotion: M.reducedMotion() });
        M.R.hooks = hooks;
        M.R.sc.onQualityChange = (q) => LO.ui.onQualityChange(q);
        const g = M.mode === 'game' ? M.game : M.attract;
        M.R.attach(g, { sound: M.mode === 'game' });
        LO.ui.onRenderer(M.R);
        LO.ui.layout();
        M.lost = false;
        LO.ui.showGlLost(false);
        if (M.paused && M.pauseReason === 'context') M.setPaused(false);
      } catch (e) {
        console.error(e);
        LO.ui.showFatal('The graphics context could not be restored. Reload the page to keep playing.');
      }
    }, false);
  }

  // ---------------------------------------------------------------- boot
  function start(hotData) {
    hotData = hotData || {};
    M.meta = loadMeta();
    if (hotData.settings && typeof hotData.settings === 'object') Object.assign(M.meta.settings, hotData.settings);
    M.debug = (globalThis.location && globalThis.location.hash === '#debug');
    const canvas = document.getElementById('gl');
    LO.ui.init(M);
    if (!webglAvailable()) { LO.ui.showFatal(); return; }
    try {
      M.R = LO.render.create(canvas, { quality: M.meta.settings.quality, reducedMotion: M.reducedMotion() });
    } catch (e) {
      console.error(e);
      LO.ui.showFatal();
      return;
    }
    M.R.sc.onQualityChange = (q) => LO.ui.onQualityChange(q);
    hookContext(canvas);
    LO.ui.onRenderer(M.R);
    M.toTitle();
    LO.ui.layout();
    try {
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => LO.ui.forceLayout());
      // web fonts can arrive after `ready` settles; text metrics change the title and HUD insets
      if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', () => LO.ui.forceLayout());
    } catch (e) { /* ignore */ }
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && M.mode === 'game' && !M.paused) M.setPaused(true, 'hidden');
      last = 0;
    });
    try {
      const hot = globalThis.claude && globalThis.claude.hot;
      if (hot && typeof hot.snapshot === 'function') hot.snapshot(() => ({ settings: Object.assign({}, M.meta.settings), screen: M.mode }));
    } catch (e) { /* ignore */ }
    rafId = requestAnimationFrame(loop);
  }
  M.start = start;
  LO.main = M;

  function boot() {
    try {
      const hot = globalThis.claude && globalThis.claude.hot;
      if (hot && typeof hot.ready === 'function') hot.ready(start);
      else start((hot && hot.data) || {});
    } catch (e) {
      console.error(e);
      try { start({}); } catch (e2) { console.error(e2); }
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

