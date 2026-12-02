/*
 * Long Odds - render.js  (LO.render)
 * Owns the scene object and maps sim state onto it every frame: unit and enemy instances with
 * interpolation, aim and recoil; reveal / merge / craft choreography; projectiles and impacts from
 * sim events; status markers; selection, hover and drag visuals; range display; picking.
 *
 *   const R = LO.render.create(canvas, { quality: 'auto'|'high'|'medium'|'low', reducedMotion })
 *   R.attach(game, { sound: bool })   subscribe to a game's events (detaches the previous one)
 *   R.frame(dt, alpha)                push every instance and draw (call once per rAF)
 *   R.resize(w, h, insets)            CSS px; insets = area covered by HUD
 *   R.pickCell(px, py) -> cell | -1   the pointer ray marched against the terrain (no mesh raycasts)
 *   R.groundAt(x, z) -> y             ground height (terrain and ramps; the sea off the island)
 *   R.sel / R.hover / R.cursor / R.drag  UI-owned interaction state (see setSelection, setDrag)
 *   R.hooks = { text(kind, x, y, z, text), reveal(p), crafted(p), bossKilled(p) }  set by the UI
 * scene.js is immediate mode, so everything is re-pushed every frame.
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};
  const T = THREE;
  const TAU = Math.PI * 2;

  const DT_COLOR = { kinetic: 0xFFE2A0, thermal: 0xFF7A3A, arc: 0x7FD8FF };
  const BRASS = 0xF2B45A, DANGER = 0xFF5A3C;

  function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; }

  // ---- unit look resolution (data look, else an archetype by faction + rarity) ----
  const lookCache = Object.create(null);
  let catalogCache = null;
  function lookFor(def) {
    if (!def) return { archetype: 'foundry.plinker', variant: 0 };
    if (lookCache[def.id]) return lookCache[def.id];
    const cat = catalogCache || (catalogCache = LO.models.catalog());
    let look = def.look && def.look.archetype && cat.some((c) => c.id === def.look.archetype) ? def.look : null;
    if (!look) {
      const ri = LO.models.rarityIndex(def.rarity);
      let c = cat.filter((x) => x.faction === def.faction && (ri >= 5 ? x.hero && x.rarity === ri : !x.hero && (x.band || []).indexOf(def.rarity) >= 0));
      if (!c.length) c = cat.filter((x) => x.faction === def.faction && (ri >= 5 ? x.hero : !x.hero));
      if (!c.length) c = cat.filter((x) => !x.hero);
      const h = hashStr(def.id);
      look = { archetype: c[h % c.length].id, variant: (h >>> 5) % 3 };
    }
    lookCache[def.id] = look;
    return look;
  }

  function sceneGeom(G) {
    return {
      cols: G.cols, rows: G.rows, cellSize: 1, gridOrigin: { x: G.gridMinX, z: G.gridMinZ },
      pathLength: G.pathLength, open: G.open, seed: G.mapSeed,
      pointAt: (s, out) => G.pathPoint(s, out),
      tangentAt: (s, out) => G.pathTangent(s, out),
      pathY: G.pathY,
      gate: { x: G.gate.x, z: G.gate.z, y: G.gate.y || 0 },
      entry: G.entry, exit: G.exit, laneCells: G.laneCells,
      beaconCenter: G.beaconCenter, levelHeight: G.levelHeight,
      cellKind: G.cellKind, cellLevel: G.cellLevel, rampAt: G.rampAt, heightAt: G.heightAt,
    };
  }

  function angDelta(a, b) { let d = (b - a) % TAU; if (d > Math.PI) d -= TAU; else if (d < -Math.PI) d += TAU; return d; }
  function ease(t) { return t < 0 ? 0 : t > 1 ? 1 : t * t * (3 - 2 * t); }

  function create(canvas, opts) {
    opts = opts || {};
    const data = LO.data, Mo = LO.models;
    // geometry of the attached game's map (R.attach swaps it and rebuilds the scene's island)
    let G = opts.geo || LO.buildGeometry(LO.createMap(opts.mapSeed === undefined ? 1 : opts.mapSeed));
    const q0 = opts.quality && opts.quality !== 'auto' ? opts.quality : 'high';
    const sc = LO.scene.create(canvas, sceneGeom(G), { quality: q0, autoQuality: !opts.quality || opts.quality === 'auto', reducedMotion: !!opts.reducedMotion });
    const defById = Object.create(null); data.units.forEach((d) => { defById[d.id] = d; });
    const kinds = data.enemies.kinds;
    const modelKinds = Mo.enemyKinds();

    const R = {
      sc, game: null, sound: false,
      sel: { uids: [], primary: 0 }, hover: -1, cursor: -1, drag: null,
      hooks: {}, noSlide: 0,
      stats: { shots: 0 },
    };

    // ---------------------------------------------------------------- batches
    const unitBatches = new Map();
    function unitBatch(defId) {
      let b = unitBatches.get(defId);
      if (!b) {
        const def = defById[defId];
        const model = Mo.buildUnit(lookFor(def), def ? def.rarity : 'common');
        b = sc.createBatch(model, 100);
        unitBatches.set(defId, b);
      }
      return b;
    }
    const enemyBatches = Object.create(null);
    for (const k of Object.keys(kinds)) {
      const mk = modelKinds.indexOf(k) >= 0 ? k : (kinds[k].boss ? 'boss' : 'drone');
      enemyBatches[k] = sc.createBatch(Mo.buildEnemy(mk), kinds[k].boss ? 12 : 470);
    }
    R.unitModel = (defId) => unitBatch(defId).model;
    R.lookFor = (defId) => lookFor(defById[defId]);

    // ---------------------------------------------------------------- range display (ribbon on the track + ring)
    const N_S = 400;
    const ribPos = new Float32Array(N_S * 6 * 3);
    const ribGeo = new T.BufferGeometry();
    const ribAttr = new T.BufferAttribute(ribPos, 3).setUsage(T.DynamicDrawUsage);
    ribGeo.setAttribute('position', ribAttr);
    const ribMat = new T.MeshBasicMaterial({ color: new T.Color(BRASS).convertSRGBToLinear(), transparent: true, opacity: 0.2, blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide });
    const ribbon = new T.Mesh(ribGeo, ribMat); ribbon.frustumCulled = false; ribbon.renderOrder = 4; ribbon.visible = false;
    sc.scene.add(ribbon);
    const ringGeo = new T.RingGeometry(0.988, 1, 160, 1); ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new T.MeshBasicMaterial({ color: new T.Color(BRASS).convertSRGBToLinear(), transparent: true, opacity: 0.16, blending: T.AdditiveBlending, depthWrite: false });
    const rangeRing = new T.Mesh(ringGeo, ringMat); rangeRing.frustumCulled = false; rangeRing.renderOrder = 4; rangeRing.visible = false;
    sc.scene.add(rangeRing);
    let rangeKey = '';
    const pA = { x: 0, z: 0 }, pB = { x: 0, z: 0 }, tg = { x: 0, z: 0 };
    function buildRange(u) {
      const key = u ? u.uid + ':' + u.cell + ':' + u.rot + ':' + u.range.toFixed(3) : '';
      if (key === rangeKey) return;
      rangeKey = key;
      if (!u) { ribbon.visible = false; rangeRing.visible = false; return; }
      const L = G.pathLength, r2 = u.range * u.range, half = 0.42;
      let n = 0;
      for (let i = 0; i < N_S; i++) {
        const s0 = i * L / N_S, s1 = (i + 1) * L / N_S;
        G.pathPoint((s0 + s1) / 2, pA);
        if ((pA.x - u.x) ** 2 + (pA.z - u.z) ** 2 > r2) continue;
        G.pathPoint(s0, pA); G.pathPoint(s1, pB); G.pathTangent(s0, tg);
        const y0 = G.pathY(s0) + 0.03, y1 = G.pathY(s1) + 0.03;   // follows the lane up and down its ramps
        const nx = -tg.z * half, nz = tg.x * half;
        const v = [pA.x + nx, y0, pA.z + nz, pA.x - nx, y0, pA.z - nz, pB.x + nx, y1, pB.z + nz, pB.x - nx, y1, pB.z - nz];
        const tri = [0, 1, 2, 1, 3, 2];
        for (const k of tri) { ribPos[n++] = v[k * 3]; ribPos[n++] = v[k * 3 + 1]; ribPos[n++] = v[k * 3 + 2]; }
      }
      ribGeo.setDrawRange(0, n / 3); ribAttr.needsUpdate = true; ribbon.visible = n > 0;
      const rr = Math.min(u.range, 40);
      rangeRing.scale.set(rr, 1, rr); rangeRing.position.set(u.x, groundY(u) + 0.03, u.z); rangeRing.visible = u.range < 30;
    }

    // ---------------------------------------------------------------- per-unit render records
    const recs = new Map();
    let frameNo = 0;
    function rec(uid) {
      let r = recs.get(uid);
      if (!r) { r = { rot: -0.6 + ((uid * 0.37) % 0.5), recoil: 0, pop: 9, hidden: false, slide: null, seen: 0 }; recs.set(uid, r); }
      return r;
    }
    const ghosts = [];           // sliding copies of consumed units (merge / craft)
    const timers = [];           // { t, fn }
    function after(t, fn) { timers.push({ t, fn }); }

    function rarityI(r) { return Mo.rarityIndex(r); }
    function rc(ri) { return Mo.RARITY_COLOR[ri]; }
    function play(name, o) { if (R.sound && LO.audio) LO.audio.play(name, o); }

    // ground height under a point (terrain, ramps; the sea off the island)
    const gy = (x, z) => sc.groundAt(x, z);
    R.groundAt = gy;

    function celebrate(x, z, ri, kind) {
      const c = rc(ri), fx = sc.fx;
      fx.burst(x, z, c, 18 + ri * 9, { speed: 2.2 + ri * 0.3, life: 0.6 + ri * 0.06, size: 0.1 });
      fx.burst(x, z, 0xFFFFFF, 6 + ri * 2, { speed: 1.3, life: 0.28, size: 0.12, bright: 3 });
      fx.ring(x, z, 0.75 + ri * 0.2, c, { life: 0.5, alpha: 2 });
      if (ri >= 2) fx.column(x, z, c, { life: 0.8 + ri * 0.12, radius: 0.3 + ri * 0.03 });
      if (ri >= 4 && !sc.reducedMotion) { fx.edgeGlow(ri === 6 ? 0xFF6A3D : c, ri >= 5 ? 0.65 : 0.55); fx.shake(ri >= 5 ? 0.45 : 0.25); }
      if (ri >= 5) {
        fx.ring(x, z, 2.4, ri === 6 ? Mo.MYTHIC_COLOR2 : c, { life: 1.0, alpha: 1.6 });
        if (kind === 'craft') sc.slowMo(0.6, 0.35);
      }
    }

    // ---------------------------------------------------------------- event handlers
    let shotBudget = 60, boltBudget = 14, killBudget = 10, ringBudget = 10;
    const splashSeen = new Set();
    const mz = { x: 0, y: 0, z: 0 }, from = { x: 0, y: 0, z: 0 }, to = { x: 0, y: 0, z: 0 };
    let auraDirty = true;
    // A drawn unit's capsule drops on the next frame, so a move the UI issues straight after the draw
    // (auto-placement) retargets it and the reveal lands on the final cell with no visible jump.
    const pendingReveals = new Map();
    function startReveal(p) {
      const r = rec(p.uid);
      const ri = rarityI(p.rarity), x = p.x, z = p.z, uid = p.uid, def = p.def, rarity = p.rarity;
      sc.reveal(x, z, rarity, {
        onOpen() {
          r.hidden = false; r.pop = 0;
          play('reveal', { rarity: ri, x });
          if (R.hooks.reveal) R.hooks.reveal({ uid, def, rarity, ri, x, z });
        },
      });
    }
    const H = {
      unitDrawn(p) {
        const r = rec(p.uid); r.hidden = true; r.hiddenT = 0;
        auraDirty = true;
        pendingReveals.set(p.uid, { uid: p.uid, def: p.def, rarity: p.rarity, x: p.x, z: p.z });
      },
      merged(p) {
        const r = rec(p.uid); r.hidden = true;
        const ri = rarityI(p.rarity), x = p.x, z = p.z, uid = p.uid, def = p.def, rarity = p.rarity;
        const dur = 0.24;
        for (const f of p.from) { const fr = recs.get(f.uid); ghosts.push({ def: f.def, fx: f.x, fz: f.z, tx: x, tz: z, t: 0, dur, rot: fr ? fr.rot : 0, lift: 0.15 }); recs.delete(f.uid); }
        auraDirty = true;
        after(dur, () => {
          r.hidden = false; r.pop = 0;
          celebrate(x, z, ri, 'merge');
          play('merge', { rarity: ri, x });
          if (R.hooks.reveal) R.hooks.reveal({ uid, def, rarity, ri, x, z, merged: true });
        });
      },
      crafted(p) {
        const r = rec(p.uid); r.hidden = true;
        const ri = rarityI(p.rarity), x = p.x, z = p.z, info = { uid: p.uid, def: p.def, rarity: p.rarity, ri, x, z, recipe: p.recipe, firstTime: p.firstTime };
        const dur = sc.reducedMotion ? 0.3 : 0.55;
        p.from.forEach((f, i) => { const fr = recs.get(f.uid); ghosts.push({ def: f.def, fx: f.x, fz: f.z, tx: x, tz: z, t: -i * 0.04, dur, rot: fr ? fr.rot : 0, lift: 0.6, spin: true }); recs.delete(f.uid); });
        auraDirty = true;
        after(dur + 0.05, () => {
          r.hidden = false; r.pop = 0;
          celebrate(x, z, ri, 'craft');
          play('craft', { rarity: ri, x });
          if (R.hooks.crafted) R.hooks.crafted(info);
        });
      },
      sold(p) {
        recs.delete(p.uid); auraDirty = true;
        sc.fx.burst(p.x, p.z, BRASS, 14, { speed: 1.6, life: 0.5, size: 0.07 });
        sc.fx.ring(p.x, p.z, 0.6, BRASS, { life: 0.35, alpha: 1.2 });
        play('sell', { x: p.x });
      },
      unitMoved(p) {
        auraDirty = true;
        const pr = pendingReveals.get(p.uid);
        if (pr) { pr.x = p.x; pr.z = p.z; return; }
        const r = rec(p.uid);
        if (R.noSlide === p.uid) { r.slide = null; return; }
        r.slide = { fx: p.fromX, fz: p.fromZ, t: 0, dur: 0.16 };
      },
      shot(p) {
        const r = recs.get(p.uid);
        if (r) { r.recoil = 1; r.aimNow = true; }
        if (shotBudget-- <= 0) return;
        R.stats.shots++;
        const u = R.game && R.game.getUnit(p.uid);
        const rot = r ? r.rot : Mo.aimAngle(Math.sin(p.aim), Math.cos(p.aim));
        if (u) Mo.muzzleWorld(unitBatch(u.def).model, p.fromX, groundY(u), p.fromZ, Mo.aimAngle(Math.sin(p.aim), Math.cos(p.aim)), sizeScale(u), mz);
        else { mz.x = p.fromX; mz.y = gy(p.fromX, p.fromZ) + 0.45; mz.z = p.fromZ; }
        void rot;
        to.x = p.toX; to.y = gy(p.toX, p.toZ) + 0.22; to.z = p.toZ;
        const type = p.dtype === 'thermal' || p.dtype === 'arc' ? p.dtype : 'kinetic';
        sc.fx.tracer(mz, to, type, type === 'arc' && !p.instant ? { orb: true } : undefined);
        if (shotBudget > 30) play('shot', { damageType: type, x: p.fromX });
      },
      hit(p) {
        if (p.kind === 2 && boltBudget-- > 0) {
          from.x = p.fromX; from.y = gy(p.fromX, p.fromZ) + 0.25; from.z = p.fromZ;
          to.x = p.x; to.y = gy(p.x, p.z) + 0.25; to.z = p.z;
          sc.fx.bolt([{ x: from.x, y: from.y, z: from.z }, { x: to.x, y: to.y, z: to.z }], Math.random() < 0.5 ? 0x7FD8FF : 0xC49BFF, { life: 0.14, width: 0.1 });
        } else if (p.kind === 1) {
          const key = ((p.fromX * 100) | 0) * 7919 + ((p.fromZ * 100) | 0);
          if (!splashSeen.has(key) && ringBudget-- > 0) {
            splashSeen.add(key);
            const u = R.game && R.game.getUnit(p.uid);
            const rad = u && u.fx && u.fx.splash ? u.fx.splash.radius : 1;
            sc.fx.ring(p.fromX, p.fromZ, rad, DT_COLOR[p.dtype] || BRASS, { y: gy(p.fromX, p.fromZ) + 0.04, life: 0.35, alpha: 1.4 });
          }
        }
        if (R.hooks.damage && (p.crit || p.isBoss)) R.hooks.damage(p.x, p.z, p.amount, p.crit, p.isBoss, p.enemyId);
        if (p.isBoss && p.crit) play('hit', { damageType: p.dtype, x: p.x });
      },
      kill(p) {
        if (p.isBoss) return;
        if (killBudget-- > 0) sc.fx.shards(p.x, p.z, R.game && R.game.state.enemyCount > 150 ? 4 : 7);
        else if (killBudget > -12) sc.fx.burst(p.x, p.z, DANGER, 4, { y: gy(p.x, p.z) + 0.2, speed: 1.6, life: 0.35, size: 0.07 });
        if (killBudget > 4) play('kill', { x: p.x });
      },
      enemySpawn(p) {
        if (p.isBoss) return;
        if (ringBudget > 6) sc.fx.burst(p.x, p.z, DANGER, 3, { y: gy(p.x, p.z) + 0.25, speed: 1.2, life: 0.35, size: 0.06 });
      },
      enemyPortal(p) {
        // out of the exit, back in at the entry: a swirl flash on both arches (budgeted)
        sc.world.portalFlash('exit'); sc.world.portalFlash('entry');
        if (ringBudget-- > 4) {
          sc.fx.burst(p.fromX - 0.2, p.fromZ, 0xB45CFF, p.isBoss ? 24 : 5, { y: gy(p.fromX - 0.2, p.fromZ) + 0.45, speed: 1.4, life: 0.4, size: 0.07, grav: 0 });
          sc.fx.burst(p.x + 0.2, p.z, 0xFF7A3A, p.isBoss ? 24 : 5, { y: gy(p.x + 0.2, p.z) + 0.45, speed: 1.4, life: 0.4, size: 0.07, grav: 0 });
        }
      },
      bossSpawn(p) {
        sc.fx.ring(p.x, p.z, 2.6, DANGER, { life: 0.9, alpha: 2 });
        sc.fx.column(p.x, p.z, DANGER, { life: 1.4, radius: 0.6, height: 7 });
        sc.fx.burst(p.x, p.z, DANGER, 50, { y: gy(p.x, p.z) + 0.3, speed: 3.2, life: 0.9, size: 0.1 });
        sc.fx.shake(0.35); sc.fx.edgeGlow(DANGER, 0.55);
        play('bossSpawn', { x: p.x });
        if (R.sound && LO.audio) LO.audio.music.setBoss(true);
      },
      bossKilled(p) {
        sc.fx.shards(p.x, p.z, 28, { scale: 1.6 });
        sc.fx.burst(p.x, p.z, BRASS, 80, { y: gy(p.x, p.z) + 0.4, speed: 4, life: 1.1, size: 0.12 });
        sc.fx.ring(p.x, p.z, 3.2, BRASS, { life: 1.0, alpha: 2.2 });
        sc.fx.column(p.x, p.z, BRASS, { life: 1.4, radius: 0.7, height: 8 });
        sc.fx.shake(0.4); sc.fx.edgeGlow(BRASS, 0.5);
        play('bossKilled', { x: p.x });
        if (R.sound && LO.audio && R.game && R.game.state.bosses.length <= 1) LO.audio.music.setBoss(false);
        if (R.hooks.bossKilled) R.hooks.bossKilled({ x: p.x, z: p.z, credits: p.credits, flux: p.flux });
      },
      beaconPulse(p) { sc.pulseBeacon(p.level + 1); play('beacon', {}); },
      upgraded(p) {
        play('upgrade', {});
        if (p.target === 'beacon') { sc.setBeaconLevel(p.level + 1); sc.fx.column(G.beaconCenter.x, G.beaconCenter.z, BRASS, { life: 1, radius: 0.9 }); return; }
        if (!R.game) return;
        let n = 0;
        for (const u of R.game.state.units) if (u.faction === p.target && n++ < 40) sc.fx.ring(u.x, u.z, 0.55, BRASS, { life: 0.5, alpha: 1.4 });
      },
      rankUp(p) {
        const g0 = gy(p.x, p.z);
        sc.fx.ring(p.x, p.z, 0.7, BRASS, { life: 0.5, alpha: 1.8 });
        sc.fx.burst(p.x, p.z, BRASS, 10, { y: g0 + 0.5, speed: 1.4, life: 0.5, size: 0.07, grav: 2 });
        play('rankUp', { x: p.x });
        if (R.hooks.text) R.hooks.text('rank', p.x, g0 + 1.0, p.z, 'RANK ' + p.rankName);
      },
      waveStart(p) {
        sc.fx.ring(G.gate.x + 0.4, G.gate.z, 1.6, p.boss ? DANGER : 0xFFDCA0, { life: 0.7, alpha: 1.6 });
        sc.world.portalFlash('entry');
        play('waveStart', {});
      },
      gameOver(p) {
        if (p.reason === 'overrun') { sc.fx.shake(0.5); sc.fx.edgeGlow(DANGER, 0.7, 0.8); }
        else sc.fx.edgeGlow(DANGER, 0.6, 0.8);
        play('gameOver', {});
        if (R.sound && LO.audio) { LO.audio.music.setBoss(false); LO.audio.music.stop(); }
      },
      victory() {
        sc.fx.edgeGlow(BRASS, 0.6, 0.9);
        for (let i = 0; i < 4; i++) after(i * 0.25, () => { const a = Math.random() * TAU, x = Math.cos(a) * 3, z = Math.sin(a) * 2; sc.fx.burst(x, z, [BRASS, 0x7FF5E0, 0xFFB547, 0xFF6A3D][i], 60, { y: gy(x, z) + 0.6, speed: 4, life: 1.2, size: 0.11 }); });
        play('victory', {});
        if (R.sound && LO.audio) { LO.audio.music.setBoss(false); LO.audio.music.stop(); }
      },
    };

    let offs = [];
    R.attach = function (game, o) {
      R.detach();
      if (game && game.geo && game.geo !== G) {
        G = game.geo;
        sc.setMap(sceneGeom(G));
        lastHL = new Array(G.cellCount).fill(null); wantHL = new Array(G.cellCount).fill(null);
      }
      R.geo = G;
      R.game = game; R.sound = !!(o && o.sound);
      recs.clear(); ghosts.length = 0; timers.length = 0; pendingReveals.clear(); auraDirty = true; rangeKey = 'x';
      R.sel = { uids: [], primary: 0 }; R.drag = null; R.hover = -1; R.cursor = -1;
      sc.clearHighlights(); lastHL.fill(null);
      sc.setBeaconLevel((game ? game.state.economy.beaconLevel : 0) + 1);
      if (!game) return;
      for (const k of Object.keys(H)) offs.push(game.on(k, H[k]));
      // units already on the board (attract mode): show them without a reveal
      for (const u of game.state.units) rec(u.uid);
    };
    R.detach = function () { offs.forEach((f) => f()); offs = []; R.game = null; };

    // ---------------------------------------------------------------- selection / highlights
    let lastHL = new Array(G.cellCount).fill(null);
    let wantHL = new Array(G.cellCount).fill(null);
    R.geo = G;
    const mark = (u, st) => { for (const c of u.cells) wantHL[c] = st; };
    R.setSelection = function (uids, primary) {
      R.sel = { uids: uids.slice(), primary: primary || uids[0] || 0 };
    };
    function updateHighlights() {
      wantHL.fill(null);
      const g = R.game;
      if (g) {
        for (const u of g.state.units) mark(u, 'occupied');   // footprints always faintly visible
        const pu = R.sel.primary ? g.getUnit(R.sel.primary) : null;
        if (pu && !R.drag) for (const u of g.state.units) if (u.def === pu.def && u.uid !== pu.uid) mark(u, 'target');
        for (const id of R.sel.uids) { const u = g.getUnit(id); if (u) mark(u, 'selected'); }
        if (R.hover >= 0 && !wantHL[R.hover] && !R.drag) { const hu = g.unitAt(R.hover); if (hu) mark(hu, 'hover'); else wantHL[R.hover] = 'hover'; }
        if (R.cursor >= 0 && !R.drag) wantHL[R.cursor] = wantHL[R.cursor] === 'selected' ? 'selected' : 'hover';
        if (R.drag) {
          const du = g.getUnit(R.drag.uid);
          if (du) mark(du, 'selected');
          if (R.drag.cells) for (const c of R.drag.cells) if (c >= 0 && c < wantHL.length) wantHL[c] = R.drag.valid ? 'valid' : 'invalid';
        }
        buildRange(R.drag ? null : pu);
      } else buildRange(null);
      for (let i = 0; i < wantHL.length; i++) {
        if (wantHL[i] !== lastHL[i]) { lastHL[i] = wantHL[i]; sc.highlightCell(G.cellCol(i), G.cellRow(i), wantHL[i]); }
      }
    }
    function updateAuras() {
      if (!auraDirty || !R.game) return;
      auraDirty = false;
      sc.clearAuras();
      for (const u of R.game.state.units) {
        const a = u.spec.effects && u.spec.effects.aura;
        if (!a) continue;
        const rad = a.radius | 0, col = rc(rarityI(u.rarity)), own = new Set(u.cells);
        for (const cell of u.cells) {
          const c0 = G.cellCol(cell), r0 = G.cellRow(cell);
          for (let dr = -rad; dr <= rad; dr++) for (let dc = -rad; dc <= rad; dc++) {
            const c = c0 + dc, r = r0 + dr;
            if (c < 0 || r < 0 || c >= G.cols || r >= G.rows) continue;
            const i = r * G.cols + c;
            if (own.has(i) || !G.isBuildable(i)) continue;
            sc.setCellAura(c, r, col, 0.32);
          }
        }
      }
    }
    R.markAuras = () => { auraDirty = true; };

    // ---------------------------------------------------------------- picking
    const gp = { x: 0, y: 0, z: 0 };
    R.pickGround = function (px, py, out, planeY) { return sc.screenToGround(px, py, out || gp, planeY); };
    // the cell under the pointer: the pointer ray marched against the terrain (cubes and ramps)
    R.pickCell = function (px, py) {
      if (!sc.pickSurface(px, py, gp)) return -1;
      return G.cellAt(gp.x, gp.z);
    };
    // ground height under a unit (its terrace) and model scale for its footprint
    function groundY(u) { return G.cellLevel(u.cell) * (G.levelHeight || 0); }
    R.groundY = groundY;
    function sizeScale(u) { const n = u.cells ? u.cells.length : 1; return 1 + (n - 1) * 0.16; }
    const scr = { x: 0, y: 0, z: 0, visible: true };
    R.worldToScreen = function (x, y, z, out) { return sc.worldToScreen(x, y, z, out || scr); };
    R.unitScreen = function (u, out, extraY) {
      const r = recs.get(u.uid);
      const h = unitBatch(u.def).model.height || 0.6;
      return sc.worldToScreen(u.x, groundY(u) + h * sizeScale(u) + (extraY || 0.1), u.z, out || scr);
    };
    R.isRevealing = (uid) => { const r = recs.get(uid); return !!(r && r.hidden); };

    // ---------------------------------------------------------------- per-frame drawing
    const ep = { x: 0, z: 0 };
    const ARMOR = Mo.ARMOR_COLOR;
    function drawUnits(dt) {
      const g = R.game, S = g.state;
      frameNo++;
      const drag = R.drag;
      for (let i = 0; i < S.units.length; i++) {
        const u = S.units[i];
        const r = rec(u.uid);
        r.seen = frameNo;
        if (r.hidden) {
          // safety net: a reveal whose capsule was recycled (very fast buying) still shows its unit
          r.hiddenT = (r.hiddenT || 0) + dt;
          if (r.hiddenT < 2.5) continue;
          r.hidden = false; r.pop = 0;
        }
        r.hiddenT = 0;
        const b = unitBatch(u.def);
        // aim
        if (u.targetId || r.aimNow) {
          const want = Mo.aimAngle(Math.sin(u.aim), Math.cos(u.aim));
          const d = angDelta(r.rot, want);
          r.rot += d * Math.min(1, dt * 14);
          r.aimNow = false;
        } else r.rot += Math.sin(S.time * 0.4 + u.uid) * dt * 0.08;
        r.recoil = Math.max(0, r.recoil - dt * 9);
        const gy = groundY(u);
        let x = u.x, z = u.z, y = gy, s = sizeScale(u);
        if (r.pop < 1) { r.pop += dt; s = LO.scene.popScale(r.pop); }
        if (r.slide) {
          r.slide.t += dt / r.slide.dur;
          if (r.slide.t >= 1) r.slide = null;
          else { const e = ease(r.slide.t); x = r.slide.fx + (u.x - r.slide.fx) * e; z = r.slide.fz + (u.z - r.slide.fz) * e; y = gy + Math.sin(e * Math.PI) * 0.12; }
        }
        if (drag && drag.uid === u.uid && drag.active) { x = drag.x; z = drag.z; y = Math.max(gy, drag.y || 0) + 0.38; s *= 1.06; }
        const rx = -Math.cos(r.rot) * r.recoil * 0.045, rz = Math.sin(r.rot) * r.recoil * 0.045;
        b.push(x + rx, y, z + rz, r.rot, s, -1, 0);
      }
      // ghosts (consumed units sliding into a merge / craft)
      for (let i = ghosts.length - 1; i >= 0; i--) {
        const gh = ghosts[i];
        gh.t += dt / gh.dur;
        if (gh.t >= 1) { ghosts.splice(i, 1); continue; }
        if (gh.t < 0) { unitBatch(gh.def).push(gh.fx, gy(gh.fx, gh.fz), gh.fz, gh.rot, 1, -1, 0); continue; }
        const e = gh.t * gh.t;
        const x = gh.fx + (gh.tx - gh.fx) * e, z = gh.fz + (gh.tz - gh.fz) * e;
        const y = gy(gh.fx, gh.fz) + (gy(gh.tx, gh.tz) - gy(gh.fx, gh.fz)) * e + Math.sin(gh.t * Math.PI) * gh.lift;
        const s = 1 - gh.t * 0.55;
        if (gh.spin) gh.rot += dt * 10;
        unitBatch(gh.def).push(x, y, z, gh.rot, s, -1, Math.min(1, gh.t * 1.4));
      }
      // draw-call budget: each unit type costs a main + shadow pass. With very many distinct types on the
      // board, the low-rarity types stop casting shadows (their plinth still grounds them).
      if ((frameNo & 15) === 0) {
        let types = 0;
        for (const b of unitBatches.values()) if (b.count > 0) types++;
        const thin = types > 36;
        for (const b of unitBatches.values()) { const cast = !(thin && b.model.rarity <= 1); if (b.main.mesh.castShadow !== cast) b.main.mesh.castShadow = cast; }
      }
      // forget records of units that left the board
      if ((frameNo & 31) === 0) for (const [uid, r] of recs) if (r.seen < frameNo - 2 && !r.hidden) recs.delete(uid);
    }
    function drawEnemies(alpha) {
      const S = R.game.state;
      const list = S.enemies, n = list.length;
      const heavy = n > 160;
      const tick = S.tick;
      for (let i = 0; i < n; i++) {
        const e = list[i];
        if (!e.alive) continue;
        const b = enemyBatches[e.kind] || enemyBatches.drone;
        const x = e.px + (e.x - e.px) * alpha, z = e.pz + (e.z - e.pz) * alpha;
        G.pathTangent(e.s, ep);
        const rot = Mo.aimAngle(ep.x, ep.z);
        const fly = e.kind === 'drone' || e.kind === 'mender' || e.kind === 'warded';
        // walk the lane's height: interpolated path distance (no blend across a portal jump)
        const si = e.s >= e.prevS ? e.prevS + (e.s - e.prevS) * alpha : e.s;
        const slope = (G.pathY(si + 0.12) - G.pathY(si - 0.12)) / 0.24;
        const y = G.pathY(si) + (fly ? 0.04 + Math.sin(sc.time * 3 + e.id) * 0.025 : 0);
        const pitch = Math.atan(slope) * (fly ? 0.35 : 1);
        // a boss is under fire almost every tick: a full white flash would turn it into a white blob
        const flash = tick - e.hitTick <= 1 ? (e.isBoss ? 0.3 : 1) : 0;
        const armor = ARMOR[e.armor];
        b.push(x, y, z, rot, 1, e.slowT > 0 ? LO.scene.FROST : -1, flash, armor === null || armor === undefined ? -1 : armor, pitch);
        const top = y + (b.model.height || 0.4);
        if (e.burnT > 0) sc.status.burn(x, top * 0.6 + 0.1, z, heavy ? 0.25 : 1);
        if (e.stunT > 0) sc.status.stun(x, top, z, e.isBoss ? 2.2 : 1);
        if (e.markT > 0) sc.status.mark(x, top + 0.08, z, e.isBoss ? 2.4 : 1.05);
        if (e.shred > 0 && !heavy && Math.random() < 0.04) sc.fx.embers(x, top * 0.7, z, 0xFF9A3A, 1);
        if (!e.isBoss && e.hp < e.maxHp) sc.status.hp(x, top + 0.04, z, e.hp / e.maxHp, 0.5);
      }
    }

    let lastPressure = -1;
    R.frame = function (dt, alpha) {
      const fdt = dt * sc.timeScale;
      for (let i = timers.length - 1; i >= 0; i--) { const t = timers[i]; t.t -= fdt; if (t.t <= 0) { timers.splice(i, 1); try { t.fn(); } catch (e) { console.error(e); } } }
      if (pendingReveals.size) {
        for (const pr of pendingReveals.values()) if (R.game && R.game.getUnit(pr.uid)) startReveal(pr);
        pendingReveals.clear();
      }
      if (R.game) {
        const S = R.game.state;
        const p = S.cap > 0 ? Math.min(1, S.enemyCount / S.cap) : 0;
        if (Math.abs(p - lastPressure) > 0.004) { lastPressure = p; sc.setPressure(p); }
        updateAuras();
        drawUnits(fdt);
        drawEnemies(alpha === undefined ? 1 : alpha);
      }
      updateHighlights();
      sc.render(dt);
      const load = R.game ? Math.min(1, R.game.state.enemyCount / 300) : 0;
      shotBudget = Math.round(60 - load * 36); boltBudget = Math.round(14 - load * 8); killBudget = Math.round(10 - load * 5); ringBudget = 10;
      splashSeen.clear();
    };
    R.resize = function (w, h, insets) { sc.resize(w, h, insets); };
    R.setQuality = function (q) {
      if (q === 'auto') { sc.autoQuality = true; sc.setQuality('high'); }
      else { sc.autoQuality = false; sc.setQuality(q); }
    };
    R.setReducedMotion = function (v) { sc.setReducedMotion(v); };
    R.dispose = function () { R.detach(); try { sc.dispose(); } catch (e) { /* ignore */ } };
    R.icon = function (defId, size, opts) {
      const def = defById[defId];
      try { return Mo.renderIcon(sc.renderer, lookFor(def), def ? def.rarity : 0, size || 96, opts); } catch (e) { return ''; }
    };
    R.enemyIcon = function (kind, size) {
      const mk = modelKinds.indexOf(kind) >= 0 ? kind : 'drone';
      try { return Mo.renderIcon(sc.renderer, { archetype: mk }, 0, size || 48, { kind: 'enemy' }); } catch (e) { return ''; }
    };
    return R;
  }

  LO.render = { create, lookFor };
})();


