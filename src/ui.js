/*
 * Long Odds - ui.js  (LO.ui)
 * Every piece of DOM: title, HUD, tickets, selection card, drawer (Codex / Sets / Upgrades), craft picker,
 * banners, toasts, floating text, pins, coach marks, settings, pause, results slip, debug panel.
 * Maps mouse, touch and keyboard input to sim commands. The UI never mutates sim state directly.
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};
  const ui = LO.ui = {};

  // ---------------------------------------------------------------- helpers
  const $ = (id) => document.getElementById(id);
  function el(tag, cls, html) { const e = document.createElement(tag); if (cls) e.className = cls; if (html !== undefined) e.innerHTML = html; return e; }
  function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function fmtBig(n) {
    n = Math.max(0, +n || 0);
    if (n < 1000) return String(Math.round(n));
    if (n < 1e6) return (n / 1e3).toFixed(n < 1e4 ? 2 : 1) + 'k';
    if (n < 1e9) return (n / 1e6).toFixed(n < 1e7 ? 2 : 1) + 'M';
    return (n / 1e9).toFixed(2) + 'B';
  }
  function fmtInt(n) { return Math.round(+n || 0).toLocaleString('en-US'); }
  function fmtNum(n, d) { n = +n || 0; return n >= 100 ? String(Math.round(n)) : n.toFixed(d === undefined ? 1 : d).replace(/\.0+$/, ''); }
  function fmtTime(s) { s = Math.max(0, Math.floor(s)); const m = Math.floor(s / 60); return m + ':' + String(s % 60).padStart(2, '0'); }
  function pct(x) { return Math.round(x * 100); }
  function hex(n) { return '#' + (n >>> 0).toString(16).padStart(6, '0'); }
  function lerpHex(a, b, t) {
    const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255, br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
    return ((ar + (br - ar) * t) << 16) | ((ag + (bg - ag) * t) << 8) | (ab + (bb - ab) * t);
  }

  const SVG = {
    pin: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M10.2 1.5l4.3 4.3-1.4 1.4-.7-.7-2.6 2.6.3 3.2-1.3 1.3-2.3-2.3-3.3 3.3-1-1 3.3-3.3-2.3-2.3 1.3-1.3 3.2.3 2.6-2.6-.7-.7z"/></svg>',
    play: '<svg viewBox="0 0 20 20" fill="currentColor"><path d="M6 3.5v13l11-6.5z"/></svg>',
    pause: '<svg viewBox="0 0 20 20" fill="currentColor"><rect x="4" y="3" width="4" height="14" rx="1"/><rect x="12" y="3" width="4" height="14" rx="1"/></svg>',
    close: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 5l10 10M15 5L5 15"/></svg>',
  };

  // ---------------------------------------------------------------- data lookups
  let D = null, defById = null, rarityById = null, rarityIdx = null, poolSize = null;
  const RLETTER = { common: 'C', uncommon: 'U', rare: 'R', epic: 'E', legendary: 'L', hidden: 'H', mythic: 'M' };
  const DTNAME = { kinetic: 'Kinetic', thermal: 'Thermal', arc: 'Arc' };
  function indexData() {
    D = LO.data;
    defById = Object.create(null); D.units.forEach((u) => { defById[u.id] = u; });
    rarityById = Object.create(null); rarityIdx = Object.create(null);
    D.rarities.forEach((r, i) => { rarityById[r.id] = r; rarityIdx[r.id] = i; });
    poolSize = Object.create(null);
    D.rarities.forEach((r) => { poolSize[r.id] = r.recipeOnly ? 0 : D.units.filter((u) => u.rarity === r.id && !u.noTicket).length; });
  }
  const rName = (r) => (rarityById[r] ? rarityById[r].name : r);
  const facName = (f) => { const x = D.factions.find((q) => q.id === f); return x ? x.name : f; };
  const kindName = (k) => (D.enemies.kinds[k] && D.enemies.kinds[k].name) || k;
  const recipeById = (id) => D.recipes.find((r) => r.id === id);

  // ---------------------------------------------------------------- state
  let M = null, R = null, game = null;
  let offs = [];
  let layoutMode = 'desk';
  const st = {
    sel: [], primary: 0, cardUid: -1,
    drawer: false, tab: 'codex', codexSub: 'units',
    dirty: { board: true, sets: true, eco: true, pane: true, preview: true },
    throttle: 0, paneT: 0, over: false, overT: 0, overInfo: null,
    cursor: -1, serial: {}, lastCr: -1, lastFx: -1, bossShown: false,
    critCd: 0, bossAcc: new Map(), modal: [], coach: null, craftOpen: false,
    runStart: 0, recipesThisRun: new Set(), lastWave: -1,
  };

  // ---------------------------------------------------------------- icons
  const iconQueue = [];
  function icon(defId, size) { return R ? R.icon(defId, size || 96) : ''; }
  function enemyIcon(kind) { return R ? R.enemyIcon(kind, 48) : ''; }
  function iconImg(defId, cls, alt) {
    const src = icon(defId);
    return `<img src="${src}" alt="${esc(alt || '')}" class="${cls || ''}" draggable="false">`;
  }
  function isSeen(defId) {
    if (M.meta.seen.indexOf(defId) >= 0) return true;
    return !!(game && game.state.units.some((u) => u.def === defId));
  }
  function markSeen(defId) {
    if (M.meta.seen.indexOf(defId) < 0) { M.meta.seen.push(defId); M.saveMeta(); st.dirty.pane = true; }
  }

  // ---------------------------------------------------------------- audio
  let audioUnlocked = false;
  function unlockAudio() {
    if (audioUnlocked || !LO.audio) return;
    if (LO.audio.unlock()) {
      audioUnlocked = true;
      LO.audio.music.start();
      const n = $('t-note'); if (n) n.textContent = 'Sound on. Settings has volume and mute.';
    }
  }
  function sfx(name, o) { if (LO.audio) LO.audio.play(name, o || {}); }

  // ================================================================= init
  ui.init = function (main) {
    M = main;
    indexData();
    document.documentElement.classList.toggle('rm', M.reducedMotion());
    buildTickets();
    buildMeter();
    buildTitle();
    bindTop();
    bindDock();
    bindDrawer();
    bindSettings();
    bindPause();
    bindCanvas();
    bindKeys();
    const unlock = () => unlockAudio();
    window.addEventListener('pointerdown', unlock, true);
    window.addEventListener('keydown', unlock, true);
    let rz = 0;
    const onResize = () => { if (rz) return; rz = requestAnimationFrame(() => { rz = 0; ui.layout(); }); };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', onResize);
    if (M.debug) buildDebug();
    const sn = $('storage-note');
    if (sn) sn.textContent = M.store.read() !== null || M.store.ok ? 'Progress and settings are saved in this browser.' : 'This browser is not letting the page save, so progress lasts until you close it. Everything else works.';
  };

  ui.onRenderer = function (r) {
    R = r;
    R.hooks = {
      text: (kind, x, y, z, text) => floater(kind, x, y, z, text),
      damage: onDamage,
      reveal: onReveal,
      crafted: onCrafted,
      bossKilled: (p) => { floater('cash', p.x, 0.9, p.z, '+' + p.credits + ' CR  +' + p.flux + ' FX'); },
    };
    iconQueue.length = 0;
    D.units.forEach((u) => iconQueue.push(['u', u.id]));
    Object.keys(D.enemies.kinds).forEach((k) => iconQueue.push(['e', k]));
  };
  ui.onQualityChange = function (q) { const n = $('q-now'); if (n) n.textContent = 'now ' + q; };

  // ================================================================= screens
  function setMode(m) {
    const app = $('app');
    app.classList.toggle('mode-title', m === 'title');
    app.classList.toggle('mode-game', m === 'game');
  }
  ui.onTitle = function () {
    detachGame();
    closeAllModals();
    hideCoach();
    st.over = false; st.overInfo = null;
    setMode('title');
    buildTitle();
    $('drawer').classList.remove('open'); st.drawer = false;
    ui.layout();
  };
  ui.onRunStart = function (g) {
    detachGame();
    closeAllModals();
    game = g;
    st.sel = []; st.primary = 0; st.cardUid = -1; st.cursor = -1; st.over = false; st.overInfo = null; st.lastWave = -1;
    st.recipesThisRun = new Set(); st.runStart = 0; st.bossAcc.clear();
    for (const k in st.dirty) st.dirty[k] = true;
    setMode('game');
    $('card').hidden = true; $('app').classList.remove('card-on');
    $('boss').hidden = true; st.bossShown = false; $('app').classList.remove('boss-on');
    $('toasts').innerHTML = ''; $('banner').innerHTML = '';
    clearFloaters();
    subscribe(g);
    refreshAll();
    st.drawer = layoutMode === 'desk' && innerWidth >= 1560;
    applyDrawer();
    ui.layout();
    if (!M.meta.settings.coachDone) startCoach();
    setTimeout(() => { const b = document.querySelector('.ticket'); if (b && document.activeElement === document.body) b.focus({ preventScroll: true }); }, 50);
  };
  function detachGame() { offs.forEach((f) => f()); offs = []; game = null; if (R) R.setSelection([], 0); }

  function subscribe(g) {
    const on = (n, f) => offs.push(g.on(n, f));
    on('unitDrawn', (p) => { st.dirty.board = true; markSeen(p.def); coachEvent('unitDrawn'); });
    on('merged', (p) => {
      st.dirty.board = true; markSeen(p.def); coachEvent('merged');
      if (p.from.some((f) => st.sel.indexOf(f.uid) >= 0)) setSel([p.uid], p.uid);
    });
    on('crafted', (p) => {
      st.dirty.board = true; markSeen(p.def);
      st.recipesThisRun.add(p.recipe);
      if (M.meta.recipes.indexOf(p.recipe) < 0) { M.meta.recipes.push(p.recipe); M.saveMeta(); }
      if (p.from.some((f) => st.sel.indexOf(f.uid) >= 0)) setSel([p.uid], p.uid);
    });
    on('sold', (p) => { st.dirty.board = true; if (st.sel.indexOf(p.uid) >= 0) setSel(st.sel.filter((x) => x !== p.uid)); });
    on('unitMoved', () => { st.dirty.board = true; });
    on('waveStart', (p) => {
      st.dirty.preview = true;
      const w = $('wave'); w.classList.remove('flash'); void w.offsetWidth; w.classList.add('flash');
      toast(`<b>Wave ${p.wave}</b>${p.endless ? ' \u00b7 endless' : ''} \u00b7 ${p.enemies} drift \u00b7 +${p.stipend}${p.bonus ? ' +' + p.bonus : ''} CR`, 2600);
    });
    on('bossSpawn', (p) => {
      banner({ k: 'Wave ' + p.wave + ' \u00b7 Boss', t: kindName(bossKind()) + ' inbound', s: 'Destroy it within ' + Math.round(p.timer) + ' s or the station falls', c: 'var(--danger)', d: 2600 });
    });
    on('bossKilled', () => { toast('<b>Boss destroyed</b> \u00b7 +100 CR \u00b7 +5 FX', 2600); st.dirty.eco = true; });
    on('setChanged', (p) => {
      st.dirty.sets = true; st.dirty.pane = true;
      for (const k of p.added) { const id = k.split(':')[0], set = D.sets.find((s) => s.id === id); if (set) toast(`<b>Set active</b> \u00b7 ${esc(set.name)}${k.indexOf(':') > 0 ? ' \u00b7 ' + esc((defById[k.split(':')[1]] || {}).name || '') : ''}`, 2600); }
    });
    on('pinChanged', () => { st.dirty.pane = true; st.dirty.board = true; });
    on('upgraded', () => { st.dirty.eco = true; st.dirty.pane = true; });
    on('exchanged', () => { st.dirty.eco = true; st.dirty.pane = true; });
    on('rankUp', () => { st.dirty.board = true; });
    on('gameOver', (p) => endRun(p, false));
    on('victory', (p) => endRun(p, true));
    on('endlessStart', () => { st.dirty.preview = true; });
  }
  function bossKind() { return Object.keys(D.enemies.kinds).find((k) => D.enemies.kinds[k].boss) || 'boss'; }

  // ================================================================= title
  function buildTitle() {
    const box = $('diffs');
    if (!box || !M) return;
    box.innerHTML = '';
    Object.keys(D.difficulties).forEach((id) => {
      const d = D.difficulties[id];
      const best = M.meta.best[id] || 0, wins = M.meta.wins[id] || 0;
      const b = el('button', 'dticket'); b.type = 'button'; b.dataset.d = id;
      b.setAttribute('aria-label', `Play ${d.name}: overrun at ${d.cap} drift. Best wave ${best || 'none yet'}.`);
      b.innerHTML = `<span class="dt-paper paper notched" style="--stub:26px;display:grid;grid-template-columns:1fr 26px">
          <span class="dt-main"><span class="dt-band"></span><span class="dt-name">${esc(d.name)}</span>
            <span class="dt-rows"><span>Overrun at <b>${d.cap}</b> drift</span><span>Drift HP <b>x${fmtNum(d.hpMult, 2)}</b></span></span>
            <span class="dt-best">${best ? 'BEST W' + best : 'NO RUN YET'}${wins ? ' \u00b7 WON ' + wins : ''}</span></span>
          <span class="stub"><span class="admit">PLAY</span></span></span>`;
      b.addEventListener('click', () => { unlockAudio(); sfx('ticket.tear'); M.startRun(id); });
      box.appendChild(b);
    });
  }

  // ================================================================= tickets
  function buildTickets() {
    const box = $('tickets');
    box.innerHTML = '';
    const keys = ['Q', 'W', 'E', 'R'];
    D.tickets.forEach((t, i) => {
      st.serial[t.id] = (M.meta.serials && M.meta.serials[t.id]) || (1000 + Math.floor(Math.random() * 8000)) * (i + 1);
      const order = D.rarities.filter((r) => t.odds[r.id] > 0);
      const bar = order.map((r) => `<i style="width:${t.odds[r.id]}%;background:var(--r-${r.id})"></i>`).join('');
      const txt = order.map((r) => (RLETTER[r.id] || r.id[0].toUpperCase()) + fmtNum(t.odds[r.id], 1)).join(' ');
      const full = order.map((r) => `${r.name} ${t.odds[r.id]}%`).join(', ');
      const b = el('button', 'ticket'); b.type = 'button'; b.dataset.tier = t.id; b.dataset.i = i;
      b.title = `${t.name} ticket: ${t.cost} credits. Odds: ${full}. Key ${keys[i] || ''}`;
      b.setAttribute('aria-label', b.title);
      b.innerHTML = `<span class="t-paper paper notched">
          <span class="t-main">
            <span class="t-foil"><span class="t-micro">LONG ODDS \u00b7 RELAY LOTTERY \u00b7 LONG ODDS \u00b7 RELAY LOTTERY</span></span>
            <span class="t-row"><span class="t-tier">${esc(t.name)}</span><span class="t-serial">No.${String(st.serial[t.id]).padStart(6, '0')}</span></span>
            <span class="t-bottom"><span class="t-price">${t.cost}<i>CR</i></span><span class="t-odds"><span class="t-oddsbar">${bar}</span><span class="t-oddstext">${txt}</span></span></span>
          </span>
          <span class="stub"><span class="key">${keys[i] || ''}</span><span class="admit">PULL</span></span>
        </span><span class="t-stamp"></span>`;
      b.addEventListener('click', () => buyTicket(i));
      box.appendChild(b);
    });
  }
  function buyTicket(i) {
    if (!game || M.mode !== 'game' || st.over) return;
    const t = D.tickets[i]; if (!t) return;
    const b = document.querySelector(`.ticket[data-i="${i}"]`);
    const res = game.buyTicket(t.id);
    if (res.ok) {
      autoPlace(res.uid);
      sfx('ticket.tear');
      st.serial[t.id]++;
      M.meta.serials[t.id] = st.serial[t.id]; M.saveMeta();
      if (b) {
        b.classList.remove('tear'); void b.offsetWidth; b.classList.add('tear');
        flyStub(b);
        const s = b.querySelector('.t-serial'); if (s) s.textContent = 'No.' + String(st.serial[t.id]).padStart(6, '0');
      }
      st.throttle = 0;
    } else {
      sfx('ui.deny');
      if (b) { b.classList.remove('deny'); void b.offsetWidth; b.classList.add('deny'); }
      if (res.reason === 'no_room') toast(`<b>No room</b> \u00b7 a ${esc(rName(res.rarity))} needs ${D.footprints[res.shape].length} free cells on one level. Merge, sell or move units.`, 2400);
    }
  }
  // ---- auto-placement: the sim drops a drawn unit next to the Beacon; move it (free, through the normal
  // move command) to the empty cell where it reaches the most lane, so a new player sees it fire at once.
  // Units that reach the whole lane from anywhere stay inward and leave the edge for short-range ones;
  // pure support units (auras) go where they touch the most other units.
  function autoPlace(uid) {
    const u = game.getUnit(uid); if (!u) return;
    const s = game.suggestPlacement(uid);
    if (s && (s.anchor !== u.cell || s.rot !== u.rot)) game.move(uid, s.anchor, s.rot);
  }
  function flyStub(b) {
    if (M.reducedMotion()) return;
    const stub = b.querySelector('.stub');
    if (!stub) return;
    const r = stub.getBoundingClientRect();
    const f = el('div', 'flystub paper');
    f.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border-left:2px dotted var(--paper-3)`;
    document.body.appendChild(f);
    setTimeout(() => f.remove(), 600);
  }
  function updateTickets() {
    const S = game.state;
    document.querySelectorAll('.ticket').forEach((b) => {
      const t = D.tickets[+b.dataset.i];
      const c = game.can.buyTicket(t.id);
      const off = !c.ok;
      let reason = '';
      if (!c.ok) {
        if (c.reason === 'insufficient_credits') reason = 'Need ' + (t.cost - Math.floor(S.economy.credits)) + ' more';
        else if (c.reason === 'no_room') reason = 'No room';
        else reason = 'Closed';
      }
      if (b.classList.contains('is-off') !== off) b.classList.toggle('is-off', off);
      b.setAttribute('aria-disabled', off ? 'true' : 'false');
      const sEl = b.querySelector('.t-stamp');
      if (sEl.textContent !== reason) sEl.textContent = reason;
    });
  }

  // ================================================================= meter / top bar
  const SEGS = 40;
  function segColor(t) {
    if (t < 0.55) return lerpHex(0xC98E3A, 0xF2B45A, t / 0.55);
    if (t < 0.8) return lerpHex(0xF2B45A, 0xFF8A3C, (t - 0.55) / 0.25);
    return lerpHex(0xFF8A3C, 0xFF5A3C, (t - 0.8) / 0.2);
  }
  let segEls = [];
  function buildMeter() {
    const bar = $('m-bar'); bar.innerHTML = '';
    segEls = [];
    for (let i = 0; i < SEGS; i++) { const s = el('i'); s.style.setProperty('--c', hex(segColor(i / (SEGS - 1)))); bar.appendChild(s); segEls.push(s); }
  }
  let lastMeterN = -1, lastMeterCap = -1;
  function updateMeter() {
    const S = game.state, n = S.enemyCount, cap = S.cap;
    if (n === lastMeterN && cap === lastMeterCap) return;
    lastMeterN = n; lastMeterCap = cap;
    $('m-n').textContent = n; $('m-cap').textContent = cap;
    const f = Math.min(1, n / cap) * SEGS;
    for (let i = 0; i < SEGS; i++) {
      const on = i + 1 <= f, part = !on && i < f;
      const s = segEls[i];
      s.className = on ? 'on' : part ? 'part' : '';
      if (part) s.style.setProperty('--p', Math.round((f - i) * 100) + '%');
    }
    const m = $('meter'), p = n / cap;
    m.classList.toggle('warn', p >= 0.7 && p < 0.9);
    m.classList.toggle('hot', p >= 0.9);
    m.setAttribute('aria-valuenow', String(n)); m.setAttribute('aria-valuemax', String(cap));
  }
  function updateTop() {
    const S = game.state, w = S.wave;
    const wn = $('wave-n'); if (wn.textContent !== String(w.current)) wn.textContent = w.current;
    const of = w.endless ? '\u00b7 endless' : '/ ' + w.total;
    if ($('wave-of').textContent !== of) $('wave-of').textContent = of;
    const nx = w.hasNext ? 'next ' + Math.ceil(w.nextIn) + 's' : (S.phase === 'victory' ? 'cleared' : 'final');
    const ne = $('wave-next'); if (ne.textContent !== nx) ne.textContent = nx;
    $('wave-line').style.transform = `scaleX(${w.hasNext ? Math.max(0, Math.min(1, w.nextIn / w.cadence)) : 0})`;
    const cr = Math.floor(S.economy.credits), fx = Math.floor(S.economy.flux);
    if (cr !== st.lastCr) { $('cr').textContent = fmtInt(cr); if (cr > st.lastCr && st.lastCr >= 0 && cr - st.lastCr >= 10) bump('cur-cr'); st.lastCr = cr; }
    if (fx !== st.lastFx) { $('fx').textContent = fmtInt(fx); if (st.lastFx >= 0 && fx > st.lastFx) bump('cur-fx'); st.lastFx = fx; st.dirty.pane = st.dirty.pane || st.tab === 'upgrades'; }
  }
  function bump(id) { const e = $(id); e.classList.remove('bump'); void e.offsetWidth; e.classList.add('bump'); }
  function updateBoss() {
    const S = game.state;
    const has = S.bosses.length > 0 && S.phase !== 'over';
    if (has !== st.bossShown) { st.bossShown = has; $('boss').hidden = !has; $('app').classList.toggle('boss-on', has); ui.layout(); }
    if (!has) return;
    let b = S.bosses[0];
    for (const x of S.bosses) if (x.bossTimeLeft < b.bossTimeLeft) b = x;
    const timer = D.enemies.kinds[b.kind] && D.enemies.kinds[b.kind].timer || 90;
    const left = Math.max(0, b.bossTimeLeft);
    const C = 125.66;
    $('b-arc').setAttribute('stroke-dashoffset', String(C * (1 - left / timer)));
    $('b-sec').textContent = Math.ceil(left);
    $('b-hp').style.transform = `scaleX(${Math.max(0, b.hp / b.maxHp)})`;
    $('b-sub').textContent = `${fmtBig(b.hp)} / ${fmtBig(b.maxHp)} HP${S.bosses.length > 1 ? ' \u00b7 ' + S.bosses.length + ' bosses' : ''}`;
    $('b-armor').textContent = 'W' + b.wave + ' \u00b7 ' + b.armor;
    $('b-name').textContent = kindName(b.kind);
    $('boss').classList.toggle('urgent', left < 15);
  }
  function updatePreview() {
    st.dirty.preview = false;
    const p = game.nextWavePreview();
    const chips = $('pv-chips');
    if (!p) { $('pv-title').textContent = 'No more waves'; $('pv-total').textContent = ''; chips.innerHTML = ''; return; }
    $('pv-title').textContent = 'Next \u00b7 wave ' + p.wave;
    $('pv-total').textContent = p.total + ' drift';
    let h = '';
    if (p.boss) h += `<span class="chip boss armor-${p.boss.armor}" title="Boss, ${p.boss.armor} armor, ${fmtBig(p.boss.hp)} HP"><img src="${enemyIcon(bossKind())}" alt="">BOSS</span>`;
    for (const g of p.groups) h += `<span class="chip armor-${g.armor || 'light'}" title="${esc(kindName(g.kind))}: ${g.armor || 'light'} armor"><img src="${enemyIcon(g.kind)}" alt="${esc(kindName(g.kind))}">${g.count}</span>`;
    chips.innerHTML = h;
  }
  function updateSetsLine() {
    st.dirty.sets = false;
    const act = game.activeSets();
    const box = $('setsline');
    if (!act.length) { box.innerHTML = ''; return; }
    box.innerHTML = `<div class="chips">${act.map((a) => `<span class="chip set" title="${esc((D.sets.find((s) => s.id === a.id) || {}).text || '')}">${esc(a.name)}${a.def ? ' \u00b7 ' + esc((defById[a.def] || {}).name || '') : ''}</span>`).join('')}</div>`;
  }

  // ================================================================= dock actions
  function bindDock() {
    $('btn-merge').addEventListener('click', () => doMergeAll());
    $('btn-send').addEventListener('click', () => doSend());
    $('btn-exchange').addEventListener('click', () => doExchange());
    $('btn-craft').addEventListener('click', () => doCraftKey());
    $('handle').addEventListener('click', () => { st.drawer = !st.drawer; applyDrawer(); });
  }
  function doMergeAll() {
    if (!game || st.over) return;
    const r = game.mergeAll();
    if (r.ok) { sfx('ui.click'); } else { sfx('ui.deny'); toast('<b>Nothing to merge</b> \u00b7 you need two copies of the same unit', 1800); }
  }
  function doSend() {
    if (!game || st.over) return;
    const r = game.sendNextWave();
    if (!r.ok) sfx('ui.deny');
  }
  function doExchange() {
    if (!game || st.over) return;
    const r = game.exchange();
    if (r.ok) sfx('ui.click'); else { sfx('ui.deny'); toast(`<b>Exchange</b> needs ${D.economy.exchangeCredits} CR`, 1600); }
  }
  function doCraftKey() {
    if (!game || st.over) return;
    const list = game.craftableRecipes();
    if (!list.length) { sfx('ui.deny'); toast('<b>No recipe ready</b> \u00b7 open the Codex to see what each needs', 2000); return; }
    if (list.length === 1) { craft(list[0]); return; }
    toggleCraftPick();
  }
  function craft(id) {
    const r = game.craft(id);
    closeCraftPick();
    if (!r.ok) { sfx('ui.deny'); return; }
  }
  function toggleCraftPick() { if (st.craftOpen) closeCraftPick(); else openCraftPick(); }
  function openCraftPick() {
    const box = $('craftpick');
    const list = game.craftableRecipes();
    box.innerHTML = list.map((id) => { const rc = recipeById(id), d = defById[rc.result]; return `<button type="button" role="menuitem" data-r="${id}">${iconImg(rc.result, '', d.name)}<span><b>${esc(d.name)}</b><small>${esc(rc.name)} \u00b7 ${rName(d.rarity)}</small></span></button>`; }).join('');
    box.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => craft(b.dataset.r)));
    box.hidden = false; st.craftOpen = true;
    const a = $('btn-craft').getBoundingClientRect();
    const w = Math.min(300, innerWidth - 32);
    box.style.width = w + 'px';
    box.style.left = Math.max(16, Math.min(innerWidth - w - 16, a.left + a.width / 2 - w / 2)) + 'px';
    box.style.top = Math.max(16, a.top - box.offsetHeight - 8) + 'px';
    const f = box.querySelector('button'); if (f) f.focus();
  }
  function closeCraftPick() { $('craftpick').hidden = true; st.craftOpen = false; }
  function updateActions() {
    const S = game.state;
    const can = game.can.mergeAll();
    let pairs = 0;
    for (const m of game.availableMerges()) if (!m.pinned) pairs += m.pairs;
    const bm = $('btn-merge');
    bm.disabled = !can.ok;
    setText('merge-s', can.ok ? pairs + (pairs === 1 ? ' pair' : ' pairs') + (layoutMode === 'desk' ? ' ready' : '') : 'no pairs');
    bm.classList.toggle('hot', can.ok);
    const cs = game.can.sendNextWave();
    $('btn-send').disabled = !cs.ok;
    setText('send-s', cs.ok ? '+' + Math.floor(S.wave.nextIn) * D.economy.sendEarlyPerSecond + (layoutMode === 'desk' ? ' CR bonus' : ' CR') : 'no next wave');
    const ce = game.can.exchange();
    $('btn-exchange').disabled = !ce.ok;
    // non-breaking spaces so a narrow button wraps as "60 CR ->" / "1 FX", never mid-amount
    setText('ex-s', `${D.economy.exchangeCredits}\u00a0CR\u00a0\u2192 ${D.economy.exchangeFlux}\u00a0FX`);
    const list = st.over ? [] : game.craftableRecipes();
    const bc = $('btn-craft');
    bc.classList.toggle('ready', list.length > 0);
    bc.disabled = !list.length;
    setText('craft-s', list.length === 1 ? (defById[recipeById(list[0]).result] || {}).name || '' : list.length ? list.length + ' ready' : 'none ready');
    if (!list.length && st.craftOpen) closeCraftPick();
  }
  function setText(id, t) { const e = $(id); if (e && e.textContent !== t) e.textContent = t; }

  // ================================================================= selection card
  function setSel(uids, primary) {
    st.sel = uids.slice();
    st.primary = primary && uids.indexOf(primary) >= 0 ? primary : (uids[0] || 0);
    if (R) R.setSelection(st.sel, st.primary);
    buildCard();
  }
  function fxLines(d) {
    const fx = d.effects || {}, out = [];
    const P = (x) => pct(x) + '%';
    if (fx.multishot) out.push(['Multishot', `Hits ${fx.multishot.count} targets with every attack.`]);
    if (fx.splash) out.push(['Splash', `${P(fx.splash.pct)} of the hit to everything within ${fmtNum(fx.splash.radius)} cells.`]);
    if (fx.chain) out.push(['Chain', `Jumps to ${fx.chain.bounces} more targets, losing ${P(fx.chain.falloff)} per jump.`]);
    if (fx.slow) out.push(['Slow', `Slows by ${P(fx.slow.pct)} for ${fmtNum(fx.slow.duration)} s (bosses take half).`]);
    if (fx.burn) out.push(['Burn', `Burns for ${P(fx.burn.pct)} of the hit each second for ${fmtNum(fx.burn.duration)} s${fx.burn.spread ? `, spreading ${fmtNum(fx.burn.spread)} cells on death` : ''}.`]);
    if (fx.shred) out.push(['Shred', `Each hit adds +${P(fx.shred.perStack)} damage taken from all sources, up to +${P(fx.shred.max)}.`]);
    if (fx.crit) out.push(['Crit', `${P(fx.crit.chance)} chance to deal ${fmtNum(fx.crit.mult)}x damage.`]);
    if (fx.execute) out.push(['Execute', `${fmtNum(fx.execute.mult)}x damage to enemies under ${P(fx.execute.threshold)} HP.`]);
    if (fx.stun) out.push(['Stun', `${P(fx.stun.chance)} chance to stop a target for ${fmtNum(fx.stun.duration)} s. Bosses are immune.`]);
    if (fx.mark) out.push(['Mark', `Marked enemies take +${P(fx.mark.pct)} damage from everyone for ${fmtNum(fx.mark.duration)} s.`]);
    if (fx.aura) {
      const parts = [];
      if (fx.aura.attackSpeed) parts.push(`+${P(fx.aura.attackSpeed)} attack speed`);
      if (fx.aura.damage) parts.push(`+${P(fx.aura.damage)} damage`);
      out.push(['Aura', `Units within ${fx.aura.radius} cell${fx.aura.radius > 1 ? 's' : ''} get ${parts.join(' and ')}.`]);
    }
    if (d.targeting && d.targeting !== 'first') out.push(['Target', `Aims at the ${d.targeting} enemy in range.`]);
    if (!(d.damage > 0)) out.push(['Support', 'Never attacks; its value is the effect above.']);
    return out;
  }
  function buildCard() {
    const card = $('card');
    const u = game && st.primary ? game.getUnit(st.primary) : null;
    if (!u) { card.hidden = true; st.cardUid = -1; $('app').classList.remove('card-on'); return; }
    const d = defById[u.def], ri = rarityIdx[u.rarity], rar = rarityById[u.rarity];
    const pips = Array.from({ length: 7 }, (_, i) => `<i class="${i < (rar.pips || ri + 1) ? 'on' : ''}"></i>`).join('');
    const recs = D.recipes.filter((r) => r.ingredients.some((g) => g.unit === u.def));
    const copies = game.state.units.filter((x) => x.def === u.def).length;
    card.style.setProperty('--rc', `var(--r-${u.rarity})`);
    card.innerHTML = `
      <button class="ibtn c-close" type="button" id="c-close" aria-label="Clear selection (Escape)">${SVG.close}</button>
      <div class="c-head">
        <div class="c-icon">${iconImg(u.def, '', d.name)}</div>
        <div>
          <h3 class="c-name">${esc(d.name)}</h3>
          <div class="c-meta"><span class="pips" aria-hidden="true">${pips}</span><span class="c-rar">${esc(rar.name)}</span></div>
          <div class="c-meta" style="margin-top:5px"><span>${esc(facName(d.faction))}</span><span class="dt" style="--dc:var(--d-${d.damageType})">${DTNAME[d.damageType] || d.damageType}</span>${copies > 1 ? `<span class="c-multi">${st.sel.length > 1 ? st.sel.length + ' selected' : copies + ' on board'}</span>` : ''}</div>
        </div>
      </div>
      ${d.role ? `<p class="c-role">${esc(d.role)}</p>` : ''}
      <div class="c-rank"><b id="c-rk">D</b><div><div class="bar"><i id="c-rkbar"></i></div><div class="sub" id="c-rksub"></div></div></div>
      <div class="c-stats">
        <div><span class="lbl">DPS</span><b id="c-dps">0</b></div>
        <div><span class="lbl">Hit</span><b id="c-dmg">0</b></div>
        <div><span class="lbl">Atk/s</span><b id="c-as">0</b></div>
        <div><span class="lbl">Range</span><b id="c-rg">0</b></div>
      </div>
      ${fxLines(d).length ? `<ul class="fx-list">${fxLines(d).map(([t, s]) => `<li><span class="tag">${t}</span><span>${esc(s)}</span></li>`).join('')}</ul>` : ''}
      ${d.flavor ? `<p class="c-flavor">${esc(d.flavor)}</p>` : ''}
      ${recs.length ? `<div class="c-recipes-wrap"><div class="lbl" style="margin-bottom:6px">Ingredient in</div><div class="c-recipes">${recs.map((r) => { const known = M.meta.recipes.indexOf(r.id) >= 0 || isSeen(r.result); return `<button type="button" data-r="${r.id}" title="Open in the Codex">${iconImg(r.result, known ? '' : 'sil', '')}${esc(r.name)}${game.state.pinned.indexOf(r.id) >= 0 ? ' \u00b7 pinned' : ''}</button>`; }).join('')}</div></div>` : ''}
      <div class="c-actions">
        <button class="btn" type="button" id="c-merge">Merge <small id="c-merge-s"></small></button>
        <button class="btn" type="button" id="c-sell">Sell <small id="c-sell-s"></small></button>
      </div>`;
    card.hidden = false;
    $('app').classList.add('card-on');
    st.cardUid = u.uid;
    $('c-close').addEventListener('click', () => setSel([]));
    $('c-merge').addEventListener('click', () => mergeSelected());
    $('c-sell').addEventListener('click', () => sellSelected());
    card.querySelectorAll('.c-recipes button').forEach((b) => b.addEventListener('click', () => openRecipe(b.dataset.r)));
    updateCard();
  }
  function updateCard() {
    if (st.cardUid < 0 || !game) return;
    const s = game.unitStats(st.cardUid);
    if (!s) { setSel([]); return; }
    const ranks = D.ranks;
    const cur = ranks[s.rank].kills, nx = s.nextRankKills;
    setText('c-rk', s.rankName);
    $('c-rkbar').style.transform = `scaleX(${nx === null ? 1 : Math.min(1, (s.kills - cur) / (nx - cur))})`;
    setText('c-rksub', nx === null ? `${fmtInt(s.kills)} kills \u00b7 top rank \u00b7 ${fmtBig(s.damageDealt)} dealt` : `${fmtInt(s.kills)} / ${fmtInt(nx)} kills to ${ranks[s.rank + 1].id} \u00b7 ${fmtBig(s.damageDealt)} dealt`);
    setText('c-dps', fmtBig(s.dps)); setText('c-dmg', fmtBig(s.damage)); setText('c-as', fmtNum(s.attackSpeed, 2)); setText('c-rg', s.range >= 30 ? 'all' : fmtNum(s.range, 1));
    const m = game.can.merge(st.cardUid);
    const rar = rarityById[s.rarity];
    $('c-merge').disabled = !m.ok;
    setText('c-merge-s', m.ok ? 'into a random ' + rName(rar.mergeInto) : m.reason === 'no_partner' ? 'needs 2nd copy' : 'does not merge');
    setText('c-sell-s', '+' + s.sellValue + ' CR');
  }
  function mergeSelected() {
    if (!game || !st.primary || st.over) return;
    const r = game.merge(st.primary);
    if (!r.ok) { sfx('ui.deny'); toast(r.reason === 'no_partner' ? '<b>Merge</b> needs a second copy of this unit' : '<b>No merge</b> \u00b7 Legendary and rarer units never merge', 1800); }
    else setSel([r.uid], r.uid);
  }
  function sellSelected() {
    if (!game || !st.primary || st.over) return;
    const u = game.getUnit(st.primary); if (!u) return;
    const s = game.unitStats(u.uid);
    const go = () => { const r = game.sell(u.uid); if (!r.ok) sfx('ui.deny'); };
    if (rarityIdx[u.rarity] >= 3) confirmBox(`Sell ${u.name}?`, `This ${rName(u.rarity)} unit refunds ${s.sellValue} credits. Its rank and kills are lost.`, 'Sell', go);
    else go();
  }

  // ================================================================= drawer
  function bindDrawer() {
    document.querySelectorAll('.tabs [role="tab"]').forEach((b) => b.addEventListener('click', () => { setTab(b.dataset.tab); }));
    $('drawer-close').addEventListener('click', () => { st.drawer = false; applyDrawer(); });
  }
  function setTab(t) {
    st.tab = t; st.dirty.pane = true;
    document.querySelectorAll('.tabs [role="tab"]').forEach((b) => b.setAttribute('aria-selected', b.dataset.tab === t ? 'true' : 'false'));
    $('panes').scrollTop = 0;
    renderPane();
  }
  function applyDrawer() {
    $('drawer').classList.toggle('open', st.drawer);
    $('btn-drawer').setAttribute('aria-expanded', String(st.drawer));
    $('btn-drawer').classList.toggle('on', st.drawer);
    $('handle').setAttribute('aria-expanded', String(st.drawer));
    if (st.drawer) { st.dirty.pane = true; renderPane(); }
    ui.layout();
  }
  function openRecipe(id) {
    st.drawer = true; st.codexSub = 'recipes'; applyDrawer(); setTab('codex');
    const row = document.querySelector(`.rc[data-r="${id}"]`);
    if (row) { row.scrollIntoView({ block: 'center' }); row.classList.add('ready'); setTimeout(() => renderPane(), 1400); }
  }
  function renderPane() {
    if (!st.drawer || !M) return;
    st.dirty.pane = false;
    const pane = $('panes');
    const focusKey = document.activeElement && pane.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    let h = '';
    if (st.tab === 'codex') h = codexHtml();
    else if (st.tab === 'sets') h = setsHtml();
    else h = upgradesHtml();
    pane.innerHTML = h;
    pane.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', onPaneAction));
    if (focusKey) { const f = pane.querySelector(`[data-key="${focusKey}"]`); if (f) f.focus({ preventScroll: true }); }
  }
  function onPaneAction(e) {
    const b = e.currentTarget, a = b.dataset.act, id = b.dataset.id;
    if (a === 'sub') { st.codexSub = id; renderPane(); return; }
    if (!game) return;
    if (a === 'pin') {
      const pinned = game.state.pinned.indexOf(id) >= 0;
      const r = pinned ? game.unpinRecipe(id) : game.pinRecipe(id);
      if (r.ok) sfx('pin'); else { sfx('ui.deny'); if (r.reason === 'pin_limit') toast(`<b>Pin limit</b> \u00b7 unpin a recipe first (${D.tuning.maxPins} max)`, 2000); }
      renderPane();
    } else if (a === 'craft') { craft(id); renderPane(); }
    else if (a === 'up') { const r = game.upgrade(id); if (!r.ok) sfx('ui.deny'); renderPane(); }
    else if (a === 'beacon') { const r = game.upgradeBeacon(); if (!r.ok) sfx('ui.deny'); renderPane(); }
    else if (a === 'exchange') { doExchange(); renderPane(); }
  }
  function unitOdds(d) {
    const r = rarityById[d.rarity];
    if (r.recipeOnly || d.noTicket) return 'recipe only';
    const n = poolSize[d.rarity] || 1;
    const parts = D.tickets.filter((t) => t.odds[d.rarity] > 0).map((t) => t.name[0] + fmtNum(t.odds[d.rarity] / n, t.odds[d.rarity] / n < 1 ? 2 : 1) + '%');
    return parts.length ? parts.join(' ') : 'merge only';
  }
  function codexHtml() {
    let h = `<div class="sub"><button type="button" data-act="sub" data-id="units" data-key="sub-u" aria-pressed="${st.codexSub === 'units'}">Units</button><button type="button" data-act="sub" data-id="recipes" data-key="sub-r" aria-pressed="${st.codexSub === 'recipes'}">Recipes</button></div>`;
    if (st.codexSub === 'units') {
      h += `<p class="note" style="margin:0 0 10px">Chance per ticket of drawing each unit: ${D.tickets.map((t) => `<span class="mono" style="color:var(--text)">${esc(t.name[0])}</span> ${esc(t.name)}`).join(' \u00b7 ')}.</p>`;
      const onBoard = new Set(game ? game.state.units.map((u) => u.def) : []);
      for (const r of D.rarities) {
        const list = D.units.filter((u) => u.rarity === r.id);
        if (!list.length) continue;
        const seen = list.filter((u) => isSeen(u.id)).length;
        h += `<div class="cx-group" style="--rc:var(--r-${r.id})"><div class="cx-gh"><span class="pips">${Array.from({ length: 7 }, (_, i) => `<i class="${i < r.pips ? 'on' : ''}"></i>`).join('')}</span><span class="nm">${esc(r.name)}</span><span class="ct">${seen}/${list.length} found</span></div><div class="cx-grid">`;
        for (const u of list) {
          const known = isSeen(u.id);
          h += `<div class="cx-tile ${known ? '' : 'unk'} ${onBoard.has(u.id) ? 'onb' : ''}" title="${known ? esc(u.name + ' \u00b7 ' + facName(u.faction) + ' \u00b7 ' + (DTNAME[u.damageType] || '') + (u.role ? ' \u00b7 ' + u.role : '')) : 'Not found yet'}">${iconImg(u.id, known ? '' : 'sil', known ? u.name : 'Unknown unit')}<span class="nm">${known ? esc(u.name) : '???'}</span><span class="od">${unitOdds(u)}</span></div>`;
        }
        h += '</div></div>';
      }
      return h;
    }
    const pinned = game ? game.state.pinned : [];
    h += `<p class="note" style="margin:0 0 10px">Pin up to ${D.tuning.maxPins} recipes: Merge all skips their ingredients, and pinned units wear a pin on the board.</p>`;
    for (const rc of D.recipes) {
      const res = defById[rc.result];
      const known = M.meta.recipes.indexOf(rc.id) >= 0 || isSeen(rc.result);
      const s = game ? game.recipeStatus(rc.id) : null;
      const isPinned = pinned.indexOf(rc.id) >= 0;
      h += `<div class="rc ${s && s.craftable ? 'ready' : ''}" data-r="${rc.id}" style="--rc:var(--r-${res.rarity})">
        <div class="rc-top">${iconImg(rc.result, known ? '' : 'sil', known ? res.name : 'Unknown result')}
          <div><div class="rc-name">${esc(rc.name)}</div><div class="rc-res"><b>${known ? esc(res.name) : 'Unknown ' + rName(res.rarity)}</b> \u00b7 ${rName(res.rarity)}</div></div>
          <div class="rc-btns">${game ? `<button class="pinbtn" type="button" data-act="pin" data-id="${rc.id}" data-key="pin-${rc.id}" aria-pressed="${isPinned}" aria-label="${isPinned ? 'Unpin' : 'Pin'} ${esc(rc.name)}" title="${isPinned ? 'Unpin' : 'Pin'}">${SVG.pin}</button>` : ''}</div>
        </div>
        <div class="rc-ings">${rc.ingredients.map((g, i) => { const d = defById[g.unit]; const st2 = s ? s.ingredients[i] : null; const have = st2 ? Math.min(st2.qualified, g.count) : 0; const ok = st2 && st2.qualified >= g.count; return `<span class="ing ${ok ? 'have' : ''}" title="${esc(d.name)}${g.minRank ? ' at rank ' + g.minRank + ' or better' : ''}">${iconImg(g.unit, '', d.name)}${game ? have + '/' : ''}${g.count}${g.minRank ? ` <span class="rk">${g.minRank}+</span>` : ''}</span>`; }).join('')}</div>
        ${s && s.craftable ? `<button class="btn primary" type="button" data-act="craft" data-id="${rc.id}" data-key="craft-${rc.id}">Craft ${esc(res.name)}</button>` : ''}
      </div>`;
    }
    return h;
  }
  function setsHtml() {
    if (!game) return '';
    let h = '';
    for (const p of game.setProgress()) {
      const set = D.sets.find((s) => s.id === p.id) || {};
      const frac = p.need ? Math.min(1, p.have / p.need) : 0;
      let mini = '';
      if (p.type === 'squad') mini = `<div class="mini">${set.units.map((id) => `<img src="${icon(id)}" alt="${esc(defById[id].name)}" title="${esc(defById[id].name)}" class="${p.detail.present.indexOf(id) >= 0 ? '' : 'miss'}">`).join('')}</div>`;
      else if (p.type === 'sameUnit' && p.detail && p.detail.def) mini = `<div class="mini"><img src="${icon(p.detail.def)}" alt="" title="${esc(defById[p.detail.def].name)}"></div><p>Most copies: ${esc(defById[p.detail.def].name)}</p>`;
      else if (p.type === 'factions' && p.detail) mini = `<p class="mono" style="font-size:11px">${D.factions.map((f) => `${f.name} ${p.detail.counts[f.id] || 0}`).join(' \u00b7 ')}</p>`;
      h += `<div class="set ${p.active ? 'on' : ''}"><div class="set-top"><b>${esc(p.name)}</b><span class="num">${p.active ? 'ACTIVE' : p.have + ' / ' + p.need}</span></div><p>${esc(set.text || '')}</p><div class="bar"><i style="transform:scaleX(${frac})"></i></div>${mini}</div>`;
    }
    return h;
  }
  function upgradesHtml() {
    if (!game) return '';
    const S = game.state, E = D.economy, U = D.upgrades;
    let h = `<div class="fluxbar"><span class="lbl">Flux</span><span class="mono" style="color:var(--flux)">${fmtInt(S.economy.flux)} FX</span></div>`;
    for (const f of D.factions) {
      const lv = S.economy.factionLevels[f.id] || 0, cost = game.upgradeCost(f.id), ok = game.can.upgrade(f.id).ok;
      const n = S.units.filter((u) => u.faction === f.id).length;
      h += `<div class="up"><h4>${esc(f.name)} <span class="lv">LV ${lv}</span></h4><p>+${pct(U.factionDamagePerLevel)}% damage per level${lv ? ` (now +${pct(lv * U.factionDamagePerLevel)}%)` : ''}. ${n} on the board.</p><button class="btn ${ok ? 'go' : ''}" type="button" data-act="up" data-id="${f.id}" data-key="up-${f.id}" ${ok ? '' : 'disabled'}>Upgrade<small>${cost} FX</small></button></div>`;
    }
    const bc = game.beaconCost(), bok = game.can.upgradeBeacon().ok;
    h += `<div class="up"><h4>Beacon <span class="lv">LV ${S.economy.beaconLevel}</span></h4><p>Pulses every ${D.beacon.interval} s: burns every enemy for ${fmtBig(S.beacon.dps)}/s</p><button class="btn ${bok ? 'go' : ''}" type="button" data-act="beacon" data-key="beacon" ${bok ? '' : 'disabled'}>Upgrade<small>${bc} FX</small></button></div>`;
    const eok = game.can.exchange().ok;
    h += `<div class="up"><h4>Exchange</h4><p>Trade ${E.exchangeCredits} credits for ${E.exchangeFlux} Flux. You earn Flux from kills (1 per ${E.fluxPerKills}) and bosses.</p><button class="btn" type="button" data-act="exchange" data-key="exchange" ${eok ? '' : 'disabled'}>Exchange<small>${E.exchangeCredits} CR</small></button></div>`;
    return h;
  }

  // ================================================================= banner / toasts / floaters
  const bannerQ = [];
  let bannerOn = false;
  function banner(b) {
    bannerQ.push(b);
    if (bannerQ.length > 3) bannerQ.splice(0, bannerQ.length - 3);
    if (!bannerOn) nextBanner();
  }
  function nextBanner() {
    const b = bannerQ.shift();
    const box = $('banner');
    if (!b) { bannerOn = false; return; }
    bannerOn = true;
    for (const t of $('toasts').children) t.classList.add('out');
    const e = el('div', 'bn', `<div class="k">${esc(b.k)}</div><div class="t">${esc(b.t)}</div>${b.s ? `<div class="s">${esc(b.s)}</div>` : ''}`);
    if (b.c) e.style.setProperty('--bc', b.c);
    box.innerHTML = ''; box.appendChild(e);
    setTimeout(() => { e.classList.add('out'); setTimeout(() => { e.remove(); nextBanner(); }, 300); }, b.d || 1800);
  }
  function toast(html, ms) {
    const box = $('toasts');
    // phones show one toast at a time (it sits in the sheet's handle row; a stack would climb over the board)
    while (box.children.length >= (layoutMode === 'port' ? 1 : 3)) box.firstChild.remove();
    const t = el('div', 'toast panel', html);
    box.appendChild(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 320); }, ms || 2000);
  }
  ui.toast = toast;

  const FL = [];
  const flPos = { x: 0, y: 0, z: 0, visible: true };
  function floater(kind, x, y, z, text) {
    if (!R) return;
    const box = $('floaters');
    let f = FL.find((q) => !q.on);
    if (!f) {
      if (FL.length >= 28) { f = FL.reduce((a, b) => (a.t / a.life > b.t / b.life ? a : b)); }
      else { f = { e: el('div', 'fl'), on: false }; box.appendChild(f.e); FL.push(f); }
    }
    f.on = true; f.t = 0; f.x = x; f.y = y; f.z = z; f.life = kind === 'cash' ? 1.8 : kind === 'rank' ? 1.3 : 0.9;
    f.dx = (Math.random() - 0.5) * 18;
    f.e.className = 'fl ' + kind;
    f.e.textContent = text;
    f.e.style.opacity = '1';
  }
  function clearFloaters() { for (const f of FL) { f.on = false; f.e.style.opacity = '0'; } }
  function updateFloaters(dt) {
    for (const f of FL) {
      if (!f.on) continue;
      f.t += dt;
      if (f.t >= f.life) { f.on = false; f.e.style.opacity = '0'; continue; }
      R.worldToScreen(f.x, f.y, f.z, flPos);
      const k = f.t / f.life;
      const rise = f.e.classList.contains('cash') ? 46 : 30;
      const sc = k < 0.15 ? 0.7 + k * 2 : 1;
      f.e.style.transform = `translate(${(flPos.x + f.dx * k).toFixed(1)}px, ${(flPos.y - rise * Math.sqrt(k)).toFixed(1)}px) translate(-50%, -100%) scale(${sc.toFixed(2)})`;
      f.e.style.opacity = String(k > 0.6 ? 1 - (k - 0.6) / 0.4 : 1);
    }
  }
  function onDamage(x, z, amount, crit, isBoss, enemyId) {
    if (isBoss) {
      let a = st.bossAcc.get(enemyId);
      if (!a) { a = { amt: 0, crit: false, t: 0, x, z }; st.bossAcc.set(enemyId, a); }
      a.amt += amount; a.crit = a.crit || crit; a.x = x; a.z = z;
      return;
    }
    if (st.critCd > 0) return;
    st.critCd = game && game.state.enemyCount > 150 ? 0.25 : 0.1;
    floater(amount > 5000 ? 'crit big' : 'crit', x, (R ? R.groundAt(x, z) : 0) + 0.75, z, fmtBig(amount));
  }
  function flushBossDamage(dt) {
    for (const [id, a] of st.bossAcc) {
      a.t += dt;
      if (a.t < 0.35) continue;
      if (a.amt > 0) floater(a.crit ? 'boss big' : 'boss', a.x, (R ? R.groundAt(a.x, a.z) : 0) + 1.2, a.z, fmtBig(a.amt));
      a.amt = 0; a.crit = false; a.t = 0;
      if (game && !game.state.bosses.some((b) => b.id === id)) st.bossAcc.delete(id);
    }
  }
  function onReveal(p) {
    if (!game) return;
    if (p.ri >= 4) {
      const d = defById[p.def];
      banner({ k: (p.merged ? 'Merged \u00b7 ' : 'Ticket \u00b7 ') + rName(p.rarity), t: d ? d.name : p.def, s: d && d.role ? d.role : '', c: `var(--r-${p.rarity})`, d: 2400 });
    }
  }
  function onCrafted(p) {
    const d = defById[p.def], rc = recipeById(p.recipe);
    banner({ k: (p.firstTime && M.meta.recipes.indexOf(p.recipe) >= 0 ? 'Recipe discovered \u00b7 ' : 'Crafted \u00b7 ') + rName(p.rarity), t: d ? d.name : p.def, s: rc ? rc.name : '', c: `var(--r-${p.rarity})`, d: p.ri >= 5 ? 3000 : 2200 });
    st.dirty.pane = true;
  }

  // ================================================================= pins
  const pinEls = [];
  const pinPos = { x: 0, y: 0, z: 0, visible: true };
  function updatePins() {
    let n = 0;
    if (game && game.state.pinned.length && R) {
      for (const u of game.state.units) {
        if (!game.isPinnedIngredient(u.def) || R.isRevealing(u.uid)) continue;
        if (n >= 60) break;
        let p = pinEls[n];
        if (!p) { p = el('div', 'pin'); $('pins').appendChild(p); pinEls.push(p); }
        R.unitScreen(u, pinPos, 0.25);
        p.style.transform = `translate(${pinPos.x.toFixed(1)}px, ${pinPos.y.toFixed(1)}px)`;
        p.style.display = '';
        n++;
      }
    }
    for (let i = n; i < pinEls.length; i++) if (pinEls[i].style.display !== 'none') pinEls[i].style.display = 'none';
  }

  // ================================================================= end of run
  function endRun(p, won) {
    st.over = true;
    const S = game.state;
    const wave = won ? p.wave : S.wave.current;
    const newBest = M.recordEnd(S.difficulty, wave, won);
    st.overInfo = { won, reason: won ? 'victory' : p.reason, wave, endless: S.wave.endless, stats: p.stats || game.getStats(), newBest, diff: S.difficulty, time: S.time };
    setSel([]);
    closeCraftPick();
    hideCoach();
    if (won) banner({ k: 'Wave ' + wave + ' cleared', t: 'The island holds', s: 'Victory', c: 'var(--brass)', d: 2200 });
    else banner({ k: p.reason === 'boss' ? 'Boss timer expired' : 'Overrun', t: 'Station lost', s: 'Wave ' + wave, c: 'var(--danger)', d: 1800 });
    setTimeout(() => { if (st.overInfo && M.mode === 'game') showResults(); }, won ? 2300 : 1900);
  }
  function showResults() {
    const o = st.overInfo; if (!o) return;
    const s = o.stats || {};
    const d = D.difficulties[o.diff] || { name: o.diff };
    const best = s.bestUnit && defById[s.bestUnit.def] ? s.bestUnit : null;
    const bd = best ? defById[best.def] : null;
    const recipes = [...st.recipesThisRun];
    const tickets = Object.values(s.ticketsBought || {}).reduce((a, b) => a + b, 0);
    const title = o.won ? (o.endless ? 'Endless run over' : 'The island holds') : (o.reason === 'boss' ? 'Boss got away' : 'Island overrun');
    const sub = o.won ? 'All 40 waves held. The last Overseer is scrap.' : (o.reason === 'boss' ? 'A boss outlived its timer.' : 'Too many Drift on the island at once.');
    const slip = $('slip');
    slip.innerHTML = `
      <div class="sl-top"><span>Long Odds \u00b7 Relay Seven</span><span>No.${String((M.meta.runs * 7919) % 1000000).padStart(6, '0')}</span></div>
      <div><div class="lbl" style="color:var(--paper-mute)">Results slip</div><h2 class="sl-title ${o.won && !o.endless ? 'win' : 'lose'}" id="sl-title">${esc(title)}</h2><p class="sl-sub">${esc(sub)}</p></div>
      <hr class="sl-rule">
      <div class="sl-rows">
        <div><span>Difficulty</span><i></i><b>${esc(d.name)}</b></div>
        <div><span>Waves survived</span><i></i><b>${o.won && !o.endless ? o.wave : Math.max(0, o.wave - 1)}${o.endless ? '' : ' / ' + D.waves.total}</b></div>
        <div><span>Drift destroyed</span><i></i><b>${fmtInt(s.kills || 0)}</b></div>
        <div><span>Bosses destroyed</span><i></i><b>${fmtInt(s.bossKills || 0)}</b></div>
        <div><span>Tickets pulled</span><i></i><b>${fmtInt(tickets)}</b></div>
        <div><span>Merges</span><i></i><b>${fmtInt(s.merges || 0)}</b></div>
        <div><span>Run time</span><i></i><b>${fmtTime(o.time)}</b></div>
        <div><span>Best wave, ${esc(d.name)}</span><i></i><b>W${M.meta.best[o.diff] || o.wave}${o.newBest ? '<span class="sl-stamp">NEW BEST</span>' : ''}</b></div>
      </div>
      <hr class="sl-rule">
      <div class="lbl" style="color:var(--paper-mute)">Best unit</div>
      ${bd ? `<div class="sl-best"><img src="${icon(best.def)}" alt=""><div><b>${esc(bd.name)}</b><small>${rName(bd.rarity)} \u00b7 ${esc(facName(bd.faction))}<br>${fmtBig(best.damage)} damage dealt</small></div></div>` : '<p class="sl-sub">No unit dealt damage.</p>'}
      <hr class="sl-rule">
      <div class="lbl" style="color:var(--paper-mute)">Recipes found this run</div>
      ${recipes.length ? `<div class="sl-recipes">${recipes.map((id) => { const rc = recipeById(id); return `<span><img src="${icon(rc.result)}" alt="">${esc(rc.name)}</span>`; }).join('')}</div>` : '<p class="sl-sub">None this run. The Codex lists every recipe.</p>'}
      <div class="sl-actions">
        <button class="again" type="button" id="sl-again"><span class="ag-paper notched" style="--stub:30px"><span class="ag-main"><b>Play again</b><small>${esc(d.name)} \u00b7 new draw</small></span><span class="stub"><span class="admit">PULL</span></span></span></button>
        <button class="btn" type="button" id="sl-title-btn">Title</button>
        ${o.won && !o.endless && game && game.can.startEndless().ok ? '<button class="btn sl-endless" type="button" id="sl-endless">Keep going: Endless</button>' : ''}
      </div>`;
    openModal('m-results');
    $('sl-again').addEventListener('click', () => { sfx('ticket.tear'); closeModal('m-results'); M.startRun(o.diff); });
    $('sl-title-btn').addEventListener('click', () => { closeModal('m-results'); M.toTitle(); });
    const en = $('sl-endless');
    if (en) en.addEventListener('click', () => {
      const r = game.startEndless();
      if (r.ok) { st.over = false; st.overInfo = null; closeModal('m-results'); toast('<b>Endless</b> \u00b7 waves keep scaling; score is your last wave', 3000); if (LO.audio) LO.audio.music.start(); }
    });
    setTimeout(() => $('sl-again').focus(), 60);
  }

  // ================================================================= modals
  function openModal(id) {
    const m = $(id); if (!m) return;
    m.hidden = false;
    if (st.modal.indexOf(id) < 0) st.modal.push(id);
    const f = m.querySelector('[data-close], .btn.primary, button');
    if (f) setTimeout(() => f.focus(), 30);
  }
  function closeModal(id) {
    const m = $(id); if (m) m.hidden = true;
    st.modal = st.modal.filter((x) => x !== id);
  }
  function closeAllModals() { ['m-settings', 'm-pause', 'm-confirm', 'm-results'].forEach(closeModal); }
  let confirmFn = null;
  function confirmBox(title, text, yes, fn) {
    $('cf-h').textContent = title; $('cf-p').textContent = text; $('cf-yes').textContent = yes || 'Confirm';
    confirmFn = fn;
    openModal('m-confirm');
    setTimeout(() => $('cf-no').focus(), 40);
  }
  function bindPause() {
    $('cf-no').addEventListener('click', () => { confirmFn = null; closeModal('m-confirm'); });
    $('cf-yes').addEventListener('click', () => { const f = confirmFn; confirmFn = null; closeModal('m-confirm'); if (f) f(); });
    $('btn-resume').addEventListener('click', () => M.setPaused(false));
    $('btn-p-settings').addEventListener('click', () => openSettings());
    $('btn-restart').addEventListener('click', () => confirmBox('Restart this run?', 'The current run ends and a new one starts on the same difficulty.', 'Restart', () => { const d = game ? game.state.difficulty : 'normal'; if (game) M.recordEnd(d, game.state.wave.current, false); closeModal('m-pause'); M.startRun(d); }));
    $('btn-quit').addEventListener('click', () => confirmBox('Quit to the title?', 'The run ends here. Your best wave is kept.', 'Quit', () => { if (game) M.recordEnd(game.state.difficulty, game.state.wave.current, false); closeModal('m-pause'); M.toTitle(); }));
  }
  ui.onPause = function (p, reason) {
    const b = $('btn-pause');
    b.innerHTML = p ? SVG.play : SVG.pause;
    b.setAttribute('aria-label', p ? 'Resume (Space)' : 'Pause (Space)');
    b.classList.toggle('on', p);
    if (p && (reason === 'user' || reason === 'hidden')) {
      $('pause-why').textContent = reason === 'hidden' ? 'Paused while the page was hidden' : '';
      openModal('m-pause');
    } else if (!p) closeModal('m-pause');
  };
  ui.onSpeed = function (s) {
    document.querySelectorAll('.speed [data-speed]').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.speed === s)));
    const c = $('btn-speed-cycle'); if (c) c.textContent = s + 'x';
  };
  ui.showGlLost = function (on) { if (on) openModal('m-gl'); else closeModal('m-gl'); };
  ui.showFatal = function (text) { if (text) $('fatal-p').textContent = text; $('m-fatal').hidden = false; };

  // ================================================================= settings
  function bindSettings() {
    const bind = (bus) => {
      const r = $('v-' + bus), o = $('o-' + bus);
      const v = Math.round((LO.audio ? LO.audio.getVolume(bus) : 0.8) * 100);
      r.value = v; o.textContent = v; r.style.setProperty('--v', v + '%');
      r.addEventListener('input', () => { o.textContent = r.value; r.style.setProperty('--v', r.value + '%'); if (LO.audio) LO.audio.setVolume(bus, r.value / 100); });
    };
    bind('master'); bind('music'); bind('sfx');
    const seg = (id, get, set) => {
      const box = $(id);
      const sync = () => box.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === get())));
      box.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { set(b.dataset.v); sync(); sfx('ui.click'); }));
      sync();
      return sync;
    };
    st.syncMute = seg('seg-mute', () => (LO.audio && LO.audio.isMuted() ? 'off' : 'on'), (v) => { if (LO.audio) LO.audio.mute(v === 'off'); });
    st.syncQ = seg('seg-quality', () => M.meta.settings.quality, (v) => { M.meta.settings.quality = v; M.saveMeta(); if (R) R.setQuality(v); });
    st.syncRM = seg('seg-motion', () => M.meta.settings.reducedMotion, (v) => {
      M.meta.settings.reducedMotion = v; M.saveMeta();
      const rm = M.reducedMotion();
      if (R) R.setReducedMotion(rm);
      document.documentElement.classList.toggle('rm', rm);
    });
    document.querySelectorAll('#m-settings [data-close]').forEach((b) => b.addEventListener('click', closeSettings));
    $('btn-settings').addEventListener('click', openSettings);
    $('btn-settings-title').addEventListener('click', openSettings);
    $('btn-reset').addEventListener('click', () => confirmBox('Reset all progress?', 'Best waves, discovered units and recipes are erased. Settings stay. This cannot be undone.', 'Reset', () => {
      const keep = M.meta.settings;
      M.store.clear();
      M.meta.best = { easy: 0, normal: 0, hard: 0 }; M.meta.wins = { easy: 0, normal: 0, hard: 0 }; M.meta.recipes = []; M.meta.seen = []; M.meta.runs = 0;
      M.meta.settings = keep; M.saveMeta(true);
      buildTitle(); st.dirty.pane = true; renderPane();
      toast('<b>Progress reset</b>', 1600);
    }));
    $('btn-coach').addEventListener('click', () => { M.meta.settings.coachDone = false; M.saveMeta(); closeSettings(); if (game && M.mode === 'game') startCoach(); else toast('<b>Tips</b> will show at the start of your next run', 2000); });
  }
  function openSettings() {
    if (st.syncMute) st.syncMute();
    if (st.syncQ) st.syncQ();
    if (st.syncRM) st.syncRM();
    ['master', 'music', 'sfx'].forEach((bus) => { const v = Math.round((LO.audio ? LO.audio.getVolume(bus) : 0.8) * 100); $('v-' + bus).value = v; $('o-' + bus).textContent = v; $('v-' + bus).style.setProperty('--v', v + '%'); });
    if (R) ui.onQualityChange(R.sc.quality);
    if (M.mode === 'game' && !M.paused) M.setPaused(true, 'settings');
    openModal('m-settings');
  }
  function closeSettings() {
    closeModal('m-settings');
    if (M.mode === 'game' && M.paused && M.pauseReason === 'settings') M.setPaused(false);
  }

  // ================================================================= top bar buttons
  function bindTop() {
    document.querySelectorAll('.speed [data-speed]').forEach((b) => b.addEventListener('click', () => { M.setSpeed(+b.dataset.speed); sfx('ui.click'); }));
    $('btn-speed-cycle').addEventListener('click', () => { M.setSpeed(M.speed % 3 + 1); sfx('ui.click'); });
    $('btn-pause').addEventListener('click', () => togglePause());
    $('btn-drawer').addEventListener('click', () => { st.drawer = !st.drawer; applyDrawer(); });
  }
  function togglePause() {
    if (M.mode !== 'game' || st.over) return;
    M.setPaused(!M.paused, 'user');
  }

  // ================================================================= board input
  const ptr = { id: -1, down: false, x0: 0, y0: 0, cell: -1, uid: 0, drag: false, long: 0, longFired: false, type: 'mouse' };
  let lastClick = { cell: -1, t: 0 };
  const gp = { x: 0, y: 0, z: 0 };
  function bindCanvas() {
    const cv = $('gl');
    cv.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!game || M.mode !== 'game' || !R || st.over) return;
      if (!R.drag) { const c = R.pickCell(e.clientX, e.clientY); const u = c >= 0 ? game.unitAt(c) : null; if (u && st.primary !== u.uid) setSel([u.uid], u.uid); }
      rotateSelected();
    });
    cv.addEventListener('pointerdown', (e) => {
      if (!game || M.mode !== 'game' || !R || st.over) return;
      if (e.button !== undefined && e.button > 0) return;
      closeCraftPick();
      ptr.id = e.pointerId; ptr.down = true; ptr.x0 = e.clientX; ptr.y0 = e.clientY; ptr.type = e.pointerType || 'mouse';
      ptr.cell = R.pickCell(e.clientX, e.clientY);
      const u = ptr.cell >= 0 ? game.unitAt(ptr.cell) : null;
      ptr.uid = u ? u.uid : 0; ptr.drag = false; ptr.longFired = false;
      try { cv.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      clearTimeout(ptr.long);
      if (u) ptr.long = setTimeout(() => { if (ptr.down && !ptr.drag) { ptr.longFired = true; selectAllOf(u.uid); sfx('ui.click'); } }, 480);
    });
    cv.addEventListener('pointermove', (e) => {
      if (!game || M.mode !== 'game' || !R) return;
      if (!ptr.down) {
        if (e.pointerType === 'mouse') { const c = R.pickCell(e.clientX, e.clientY); R.hover = c >= 0 && game.geo.isBuildable(c) ? c : -1; cv.style.cursor = c >= 0 && game.unitAt(c) ? 'grab' : 'default'; }
        return;
      }
      if (e.pointerId !== ptr.id) return;
      const dist = Math.hypot(e.clientX - ptr.x0, e.clientY - ptr.y0);
      if (!ptr.drag && ptr.uid && dist > (ptr.type === 'mouse' ? 6 : 10) && !ptr.longFired) {
        ptr.drag = true; clearTimeout(ptr.long);
        if (st.sel.indexOf(ptr.uid) < 0) setSel([ptr.uid], ptr.uid);
        const du = game.getUnit(ptr.uid);
        // anchor offset from the grabbed cell, so the footprint keeps its place under the pointer
        const G0 = game.geo, gc = ptr.cell >= 0 ? ptr.cell : du.cell;
        R.drag = { uid: ptr.uid, x: 0, z: 0, y: G0.cellLevel(du.cell) * (G0.levelHeight || 0), cell: -1, anchor: -1, rot: du.rot, cells: null, valid: false, active: true,
          dc: G0.cellCol(du.cell) - G0.cellCol(gc), dr: G0.cellRow(du.cell) - G0.cellRow(gc) };
        cv.style.cursor = 'grabbing';
      }
      if (ptr.drag && R.drag) {
        if (R.pickGround(e.clientX, e.clientY, gp, 0.38)) { R.drag.x = gp.x; R.drag.z = gp.z; }
        R.drag.cell = R.pickCell(e.clientX, e.clientY);
        updateDragTarget();
      }
    });
    const end = (e, cancel) => {
      if (!ptr.down || (e && e.pointerId !== ptr.id)) return;
      ptr.down = false; clearTimeout(ptr.long);
      if (ptr.drag) {
        const d = R.drag; R.drag = null; cv.style.cursor = 'default';
        if (!cancel && d && d.valid) {
          R.noSlide = d.uid;
          const r = game.move(d.uid, d.anchor, d.rot);
          R.noSlide = 0;
          if (r.ok) sfx('ui.click'); else sfx('ui.deny');
        }
        ptr.drag = false;
        return;
      }
      if (cancel || ptr.longFired) return;
      const now = performance.now();
      const cell = ptr.cell;
      if (cell === lastClick.cell && now - lastClick.t < 320 && ptr.uid) { selectAllOf(ptr.uid); lastClick.cell = -1; return; }
      lastClick = { cell, t: now };
      clickCell(cell);
    };
    cv.addEventListener('pointerup', (e) => end(e, false));
    cv.addEventListener('pointercancel', (e) => end(e, true));
    cv.addEventListener('pointerleave', () => { if (R) R.hover = -1; });
  }
  // Drop spot for the dragged unit: the grabbed cell follows the pointer; rotation turns the shape
  // about that cell. Shows every footprint cell green (legal) or red.
  function updateDragTarget() {
    const d = R.drag; if (!d || !game) return;
    const G = game.geo, u = game.getUnit(d.uid);
    if (!u || d.cell < 0) { d.cells = null; d.valid = false; d.anchor = -1; return; }
    // rotate the grab offset with the shape
    let dc = d.dc, dr = d.dr;
    for (let k = 0; k < ((d.rot - u.rot) % 4 + 4) % 4; k++) { const t = dc; dc = -dr; dr = t; }
    const offs = LO.shapeOffsets(u.shape, d.rot), base = LO.shapeOffsets(u.shape, u.rot);
    void base;
    // the anchor is the shape's first cell; place it so the grabbed cell stays under the pointer
    let col = G.cellCol(d.cell) + dc, row = G.cellRow(d.cell) + dr;
    // keep the anchor on the lattice: clamp, then test
    col = Math.max(0, Math.min(G.cols - 1, col)); row = Math.max(0, Math.min(G.rows - 1, row));
    d.anchor = row * G.cols + col;
    const pl = game.placementFor(d.uid, d.anchor, d.rot);
    d.cells = pl ? pl.cells : offs.map(([a, b]) => { const cc = col + a, rr = row + b; return cc >= 0 && rr >= 0 && cc < G.cols && rr < G.rows ? rr * G.cols + cc : -1; });
    const r = game.can.move(d.uid, d.anchor, d.rot);
    d.valid = r.ok; d.why = r.ok ? '' : r.reason;
  }
  function rotateSelected() {
    if (!game) return;
    if (R.drag) { R.drag.rot = (R.drag.rot + 1) % 4; updateDragTarget(); sfx('ui.hover'); return; }
    const u = st.primary && game.getUnit(st.primary);
    if (!u) return;
    const r = game.rotate(u.uid);
    if (r.ok) sfx('ui.click');
    else { sfx('ui.deny'); toast(r.reason === 'symmetric' ? '<b>Rotate</b> \u00b7 this shape looks the same turned' : '<b>Rotate</b> \u00b7 no room to turn here', 1600); }
  }
  function clickCell(cell) {
    if (!game) return;
    const u = cell >= 0 ? game.unitAt(cell) : null;
    if (!u) { if (st.sel.length) setSel([]); return; }
    if (st.sel.length === 1 && st.primary === u.uid) return;
    setSel([u.uid], u.uid);
    sfx('ui.hover');
  }
  function selectAllOf(uid) {
    const u = game.getUnit(uid); if (!u) return;
    const all = game.state.units.filter((x) => x.def === u.def).map((x) => x.uid);
    setSel(all, uid);
    if (all.length > 1) toast(`<b>${all.length} selected</b> \u00b7 ${esc(u.name)}`, 1400);
  }

  // ================================================================= keyboard
  function bindKeys() {
    window.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') { if (e.key === 'Escape') e.target.blur(); return; }
      if (st.modal.length) {
        if (e.key === 'Escape') {
          const top = st.modal[st.modal.length - 1];
          if (top === 'm-settings') closeSettings();
          else if (top === 'm-pause') M.setPaused(false);
          else if (top === 'm-confirm') { confirmFn = null; closeModal('m-confirm'); }
          e.preventDefault();
        } else if (e.key === 'Tab') trapFocus(e);
        return;
      }
      if (M.mode !== 'game' || !game) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      let k = e.key;
      const onBody = document.activeElement === document.body || document.activeElement === $('gl') || !document.activeElement;
      if (k === ' ' || k === 'Spacebar') { if (tag === 'BUTTON' && !onBody) return; e.preventDefault(); togglePause(); return; }
      if (st.over) return;
      const lk = k.length === 1 ? k.toLowerCase() : k;
      const ti = ['q', 'w', 'e', 'r'].indexOf(lk);
      if (ti >= 0 && ti < D.tickets.length) { buyTicket(ti); e.preventDefault(); return; }
      if (lk === 'r') { rotateSelected(); e.preventDefault(); return; }
      if (lk === 'm') { if (e.shiftKey) doMergeAll(); else if (st.primary) mergeSelected(); else doMergeAll(); e.preventDefault(); return; }
      if (lk === 'x' || k === 'Delete') { sellSelected(); e.preventDefault(); return; }
      if (lk === 'c') { doCraftKey(); e.preventDefault(); return; }
      if (lk === 'n') { doSend(); e.preventDefault(); return; }
      if (lk === 'f') { doExchange(); e.preventDefault(); return; }
      if (k === '1' || k === '2' || k === '3') { M.setSpeed(+k); e.preventDefault(); return; }
      if (k === 'Tab' && !e.shiftKey && onBody) {
        e.preventDefault();
        const tabs = ['codex', 'sets', 'upgrades'];
        if (!st.drawer) { st.drawer = true; applyDrawer(); setTab(st.tab); }
        else setTab(tabs[(tabs.indexOf(st.tab) + 1) % tabs.length]);
        return;
      }
      if (k === 'Escape') {
        if (st.craftOpen) closeCraftPick();
        else if (st.sel.length) setSel([]);
        else if (st.cursor >= 0) { st.cursor = -1; R.cursor = -1; }
        else if (st.drawer) { st.drawer = false; applyDrawer(); }
        e.preventDefault(); return;
      }
      if (k.indexOf('Arrow') === 0 && onBody) {
        const G = game.geo;
        if (st.cursor < 0) { const u = st.primary && game.getUnit(st.primary); st.cursor = u ? u.cell : G.nearOrder[0]; }
        else {
          let c = G.cellCol(st.cursor), r = G.cellRow(st.cursor);
          // a quarter-turned board (portrait): screen up is column - 1, screen right is row - 1
          if (st.yaw === 90) k = { ArrowUp: 'ArrowLeft', ArrowDown: 'ArrowRight', ArrowRight: 'ArrowUp', ArrowLeft: 'ArrowDown' }[k] || k;
          if (k === 'ArrowLeft') c = Math.max(0, c - 1); else if (k === 'ArrowRight') c = Math.min(G.cols - 1, c + 1);
          else if (k === 'ArrowUp') r = Math.max(0, r - 1); else if (k === 'ArrowDown') r = Math.min(G.rows - 1, r + 1);
          st.cursor = r * G.cols + c;
        }
        R.cursor = st.cursor; e.preventDefault(); return;
      }
      if (k === 'Enter' && onBody && st.cursor >= 0) {
        const u = game.unitAt(st.cursor);
        const sel = st.primary ? game.getUnit(st.primary) : null;
        if (sel && st.cursor !== sel.cell && game.geo.isBuildable(st.cursor)) { const r = game.move(sel.uid, st.cursor); sfx(r.ok ? 'ui.click' : 'ui.deny'); }
        else if (u) setSel([u.uid], u.uid);
        e.preventDefault();
      }
    });
  }
  function trapFocus(e) {
    const m = $(st.modal[st.modal.length - 1]); if (!m) return;
    const f = [...m.querySelectorAll('button:not([disabled]), input, [tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null);
    if (!f.length) return;
    const i = f.indexOf(document.activeElement);
    if (e.shiftKey && (i <= 0)) { f[f.length - 1].focus(); e.preventDefault(); }
    else if (!e.shiftKey && (i === f.length - 1 || i < 0)) { f[0].focus(); e.preventDefault(); }
  }

  // ================================================================= coach marks
  const COACH = [
    { target: () => document.querySelector('.ticket'), title: '1 / 4 \u00b7 Pull a ticket', text: 'Every ticket draws a random defender. The odds are printed right on it. Bronze is cheap; start there.', until: 'unitDrawn' },
    { target: () => $('tickets'), title: '2 / 4 \u00b7 Pull another', text: 'Each new unit lands where its range reaches the most of the lane. Drag a unit to move it or swap two; moving is free.', until: 'unitDrawn' },
    // shown only once a pair exists, so it never sits over the board waiting for luck
    { target: () => $('btn-merge'), title: '3 / 4 \u00b7 Merge a pair', text: 'You have two of the same unit. Merge them into a random unit one rarity up: press Merge all, or select one and press Merge.', until: 'merged', next: true, when: () => !!game && game.can.mergeAll().ok },
    { target: () => $('meter'), title: '4 / 4 \u00b7 Watch this number', text: 'The Drift never leave: whatever reaches the east portal comes back in at the west one. If this meter reaches the cap, the island falls. A new wave arrives every 35 seconds.', next: true, last: true },
  ];
  function startCoach() { st.coach = { i: 0 }; renderCoach(); }
  function hideCoach() { st.coach = null; $('coach').hidden = true; document.querySelectorAll('.coach-glow').forEach((e) => e.classList.remove('coach-glow')); }
  function finishCoach() { M.meta.settings.coachDone = true; M.saveMeta(); hideCoach(); }
  function coachEvent(name) {
    if (!st.coach) return;
    const s = COACH[st.coach.i];
    if (s && s.until === name) { st.coach.i++; if (st.coach.i >= COACH.length) finishCoach(); else renderCoach(); }
  }
  function renderCoach() {
    const s = COACH[st.coach.i];
    const box = $('coach');
    st.coach.waiting = !!(s.when && !s.when());
    if (st.coach.waiting) { box.hidden = true; document.querySelectorAll('.coach-glow').forEach((e) => e.classList.remove('coach-glow')); return; }
    box.innerHTML = `<div class="lbl k">${esc(s.title)}</div><p>${esc(s.text)}</p><div class="row"><button class="btn" type="button" id="co-skip">Skip tips</button>${s.next ? `<button class="btn primary" type="button" id="co-next">${s.last ? 'Got it' : 'Next'}</button>` : ''}</div><span class="arrow"></span>`;
    box.hidden = false;
    $('co-skip').addEventListener('click', finishCoach);
    const n = $('co-next'); if (n) n.addEventListener('click', () => { st.coach.i++; if (st.coach.i >= COACH.length) finishCoach(); else renderCoach(); });
    document.querySelectorAll('.coach-glow').forEach((e) => e.classList.remove('coach-glow'));
    const t = s.target(); if (t && t.id !== 'tickets') t.classList.add('coach-glow');
    positionCoach();
  }
  function positionCoach() {
    if (!st.coach) return;
    if (st.coach.waiting) { if (COACH[st.coach.i].when()) renderCoach(); return; }
    const s = COACH[st.coach.i]; const t = s && s.target();
    const box = $('coach'); if (!t) return;
    const r = t.getBoundingClientRect();
    const w = Math.min(290, innerWidth - 32); box.style.width = w + 'px';
    const h = box.offsetHeight;
    let left = Math.max(16, Math.min(innerWidth - w - 16, r.left + r.width / 2 - w / 2));
    let top, below = false;
    if (r.top - h - 14 > 8) top = r.top - h - 14; else { top = r.bottom + 14; below = true; }
    // phones: never cover the bottom sheet (the tickets must stay pressable); sit just above it
    let detached = false;
    if (layoutMode === 'port' && !below) {
      const dk = $('dock').getBoundingClientRect();
      if (top + h > dk.top - 8) { top = dk.top - h - 8; detached = r.top - (top + h) > 22; }
    }
    box.style.left = left + 'px'; box.style.top = top + 'px';
    const a = box.querySelector('.arrow');
    if (a) a.hidden = detached;
    if (a && !detached) {
      const ax = Math.max(14, Math.min(w - 28, r.left + r.width / 2 - left - 7));
      a.style.left = ax + 'px';
      if (below) { a.style.top = '-8px'; a.style.bottom = ''; a.style.borderWidth = '1px 0 0 1px'; }
      else { a.style.bottom = '-8px'; a.style.top = ''; a.style.borderWidth = '0 1px 1px 0'; }
      a.style.borderStyle = 'solid';
    }
  }

  // ================================================================= layout
  let lastLayoutKey = '';
  ui.forceLayout = () => { lastLayoutKey = ''; ui.layout(); };
  ui.layout = function () {
    if (!M) return;
    const w = window.innerWidth, h = window.innerHeight;
    const mode = (w < 600 || w / h < 0.95) ? 'port' : (h < 560 ? 'short' : 'desk');
    const root = $('app');
    if (mode !== layoutMode || !root.classList.contains('L-' + mode)) {
      root.classList.remove('L-desk', 'L-port', 'L-short');
      root.classList.add('L-' + mode);
      layoutMode = mode;
    }
    root.classList.toggle('narrow', mode === 'desk' && w < 1240);
    const rs = document.documentElement.style;
    let lw = 0;
    if (mode === 'desk') lw = w >= 1240 ? 300 : w >= 980 ? 260 : 232;
    if (mode === 'short') lw = 216;
    root.style.setProperty('--lw', lw + 'px');
    const dw = st.drawer && mode === 'desk' ? 352 : 0;
    root.style.setProperty('--dw', dw + 'px');
    if (!R) return;
    const ins = { top: 0, right: 0, bottom: 0, left: 0 };
    if (M.mode !== 'game') {
      const head = document.querySelector('.t-head').getBoundingClientRect();
      const foot = document.querySelector('.t-foot').getBoundingClientRect();
      ins.top = head.bottom + (mode === 'port' ? 26 : 14); // the gate pole stands above the slab
      ins.bottom = Math.max(0, h - foot.top + 4);
      // a smaller board beats a board drawn over the title text; only give up on very cramped screens
      if (h - ins.top - ins.bottom < h * 0.18) { ins.top = h * 0.2; ins.bottom = h * 0.4; }
    } else if (mode === 'desk') {
      const tb = $('topbar').getBoundingClientRect(), mt = $('meter').getBoundingClientRect();
      let top = Math.max(tb.bottom, mt.bottom);
      if (!$('boss').hidden) { const bb = $('boss').getBoundingClientRect(); if (bb.left < mt.right + 4 && bb.right > mt.left - 4) top = Math.max(top, bb.bottom); }
      root.style.setProperty('--topband', Math.round(top + 8 - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--st')) || 0)) + 'px');
      ins.top = top + 6;
      let dockTop = h;
      for (const c of [$('tickets'), $('actions')]) { const r = c.getBoundingClientRect(); if (r.height) dockTop = Math.min(dockTop, r.top); }
      ins.bottom = h - dockTop + 8;
      ins.left = lw ? lw + 22 : 8;
      ins.right = dw ? dw + 22 : 8;
      // centre the dock under the board when it fits; lift the left column when they would overlap
      const dock = $('dock'), dwid = dock.offsetWidth, gl = 16;
      const cx = (ins.left + (w - ins.right)) / 2;
      const dx = Math.max(gl, Math.min(w - 16 - dw - dwid, cx - dwid / 2));
      root.style.setProperty('--dockx', Math.round(dx) + 'px');
      root.style.setProperty('--lcb', (dx < gl + lw + 10 ? Math.round(h - dockTop + 12) : 16) + 'px');
    } else if (mode === 'port') {
      // Board between the meter and the bottom sheet, as large as it gets. A 12 x 7 board is wide, so on a
      // tall phone it is turned a quarter (long side down the screen) whenever that draws it bigger.
      // The wave preview (or the boss strip) sits right under it; the selection card opens below it.
      const top = $('meter').getBoundingClientRect().bottom + 6;
      const dock = $('dock').getBoundingClientRect();
      const strip = 50;
      const bottomEdge = Math.max(top + 120, dock.top - strip - 6);
      const box = { top, right: 0, bottom: h - bottomEdge, left: 0 };
      const r0 = R.sc.fitRect(w, h, box, 0), r90 = R.sc.fitRect(w, h, box, 90);
      const yaw = Math.max(r90.w, r90.h) > Math.max(r0.w, r0.h) * 1.04 ? 90 : 0;
      const r = yaw ? r90 : r0;
      ins.top = top; ins.left = 0; ins.right = 0;
      // a width-limited board is anchored under the meter instead of floating in a tall box
      ins.bottom = yaw ? h - bottomEdge : Math.max(h - bottomEdge, h - (top + r.h / 0.93 + 4));
      st.yaw = yaw;
      R.sc.setYaw(yaw);
      const key = w + 'x' + h + ':' + yaw + ':' + [ins.top, ins.bottom].map((v) => Math.round(v)).join(',');
      if (key !== lastLayoutKey) { lastLayoutKey = key; R.resize(w, h, ins); }
      const br = R.sc.boardRect();
      root.style.setProperty('--port-gap-top', Math.round(Math.min(br.y1 + 4, bottomEdge)) + 'px');
      root.style.setProperty('--port-gap-bot', Math.round(h - dock.top + 6) + 'px');
      if (st.coach) positionCoach();
      if (st.craftOpen) closeCraftPick();
      return;
    } else {
      const tb = $('topbar').getBoundingClientRect();
      ins.top = tb.bottom + 2; ins.bottom = 6;
      ins.left = lw + 22;
      const dk = $('dock').getBoundingClientRect();
      ins.right = w - dk.left + 6;
    }
    if (st.yaw) { st.yaw = 0; R.sc.setYaw(0); lastLayoutKey = ''; }
    const key = w + 'x' + h + ':' + [ins.top, ins.right, ins.bottom, ins.left].map((v) => Math.round(v)).join(',');
    if (key !== lastLayoutKey) { lastLayoutKey = key; R.resize(w, h, ins); }
    if (st.coach) positionCoach();
    if (st.craftOpen) closeCraftPick();
  };

  // ================================================================= frame
  function refreshAll() {
    lastMeterN = -1; st.lastCr = -1; st.lastFx = -1;
    updateMeter(); updateTop(); updateTickets(); updateActions(); updatePreview(); updateSetsLine();
  }
  ui.frame = function (dt) {
    // lazy icon generation (keeps the Codex instant later)
    if (iconQueue.length && R && (M.mode !== 'game' || M.paused || (st.throttle > 0.05 && Math.random() < 0.25))) {
      const it = iconQueue.shift();
      if (it[0] === 'u') icon(it[1]); else enemyIcon(it[1]);
    }
    if (M.mode !== 'game' || !game) return;
    const S = game.state;
    if (LO.audio) LO.audio.music.setPressure(S.cap ? S.enemyCount / S.cap : 0);
    updateMeter();
    updateTop();
    updateBoss();
    updateFloaters(dt);
    flushBossDamage(dt);
    updatePins();
    if (st.critCd > 0) st.critCd -= dt;
    st.throttle -= dt;
    if (st.throttle <= 0) {
      st.throttle = 0.12;
      updateTickets();
      updateActions();
      updateCard();
      if (st.dirty.preview) updatePreview();
      if (st.dirty.sets || st.dirty.board) updateSetsLine();
      if (st.dirty.board) { st.dirty.board = false; st.dirty.pane = true; if (st.primary) buildCardIfChanged(); }
      st.paneT -= 0.12;
      if (st.drawer && st.dirty.pane && st.paneT <= 0) { st.paneT = 0.5; renderPane(); }
      if (st.coach) positionCoach();
    }
    if (M.debug) updateDebug(dt);
  };
  function buildCardIfChanged() {
    const u = game.getUnit(st.primary);
    if (!u) { setSel(st.sel.filter((x) => game.getUnit(x))); return; }
    st.sel = st.sel.filter((x) => game.getUnit(x));
    R.setSelection(st.sel, st.primary);
    buildCard();
  }

  // ================================================================= debug panel (#debug)
  let dbgT = 0;
  function buildDebug() {
    const box = $('debug'); box.hidden = false;
    box.innerHTML = `<div class="lbl">Debug</div><div class="grid">
      <button type="button" data-d="cr">+1000 CR</button><button type="button" data-d="fx">+50 FX</button>
      <button type="button" data-d="spawn">Spawn 400</button><button type="button" data-d="fill">Fill board</button>
      <button type="button" data-d="clear">Clear drift</button><button type="button" data-d="nolose">No-lose: off</button>
      <button type="button" data-d="boss">Kill bosses</button><button type="button" data-d="rank">Rank up all</button>
      </div><div class="grid"><input id="dbg-w" type="number" min="1" max="200" value="40" aria-label="Wave"><button type="button" data-d="jump">Jump to wave</button></div><pre id="dbg-s"></pre>`;
    let noLose = false;
    box.querySelectorAll('[data-d]').forEach((b) => b.addEventListener('click', () => {
      if (!game) return;
      const g = game, S = g.state, dbg = g.debug, a = b.dataset.d;
      if (a === 'cr') dbg.setCredits(S.economy.credits + 1000);
      else if (a === 'fx') dbg.setFlux(S.economy.flux + 50);
      else if (a === 'spawn') { const ks = Object.keys(D.enemies.kinds).filter((k) => !D.enemies.kinds[k].boss); for (let i = 0; i < 400; i++) dbg.spawnEnemy(ks[i % ks.length], { s: (i / 400) * game.geo.pathLength, wave: Math.max(1, S.wave.current) }); }
      else if (a === 'fill') {
        const defs = D.units.slice(); let i = 0;
        for (const c of game.geo.buildableCells) if (!S.board[c]) { dbg.placeUnit(defs[(i * 7) % defs.length].id, c, { kills: (i * 37) % 400 }); i++; }
        st.dirty.board = true; if (R) R.markAuras();
      }
      else if (a === 'clear') dbg.clearEnemies();
      else if (a === 'nolose') { noLose = !noLose; dbg.setNoLose(noLose); b.textContent = 'No-lose: ' + (noLose ? 'on' : 'off'); }
      else if (a === 'boss') { for (const e of S.bosses.slice()) dbg.killEnemy(e.id); }
      else if (a === 'rank') { for (const u of S.units) dbg.setKills(u.uid, Math.max(u.kills, 220)); }
      else if (a === 'jump') { const w = Math.max(1, Math.min(200, +$('dbg-w').value || 1)); dbg.startWave(w); st.dirty.preview = true; }
    }));
  }
  function updateDebug(dt) {
    dbgT -= dt; if (dbgT > 0) return; dbgT = 0.25;
    const s = R ? R.sc.stats : {};
    const S = game ? game.state : null;
    $('dbg-s').textContent = `fps      ${M.fps.toFixed(0)}\nframe ms ${M.frameMs.toFixed(1)}\ncpu ms   ${(s.cpuMs || 0).toFixed(2)}\ncalls    ${s.calls}\ntris     ${((s.triangles || 0) / 1000).toFixed(0)}k\nquality  ${R ? R.sc.quality : ''}${R && R.sc.autoQuality ? ' (auto)' : ''}\nenemies  ${S ? S.enemyCount : 0}\nunits    ${S ? S.units.length : 0}\nproj     ${S ? S.projectiles.length : 0}\nspeed    ${M.speed}x`;
  }
  ui.debugState = () => ({ st, layoutMode });
})();


