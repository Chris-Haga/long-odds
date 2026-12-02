/*
 * Long Odds - audio.js
 * Every sound is synthesized with the Web Audio API (no files).
 *
 * Public API (LO.audio):
 *   unlock()                      create/resume the AudioContext; call from the first user gesture
 *   play(name, opts)              opts: { rarity, pitch, pan, x, gain, damageType, delay }
 *   setVolume(bus, 0..1)          bus: 'master' | 'music' | 'sfx'   (getVolume(bus) reads it back)
 *   mute(bool)                    no argument toggles; isMuted() reads it back
 *   setSpeed(1|2|3)               game speed; thins out high-rate sfx at 2x/3x
 *   attach(game)                  subscribes to game.on(event, fn) via EVENT_MAP; returns detach()
 *   music.start() / stop() / setPressure(0..1) / setBoss(bool) / isPlaying()
 * Before unlock() every call is a silent no-op. Nothing here throws.
 *
 * Graph: voices -> sfx bus  \
 *        music layers -> duck -> music bus -> master gain -> compressor -> soft clip -> out
 *        shared convolution reverb (generated impulse) and a ping-pong delay (reveals) on sends.
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};

  // ---------------------------------------------------------------------------
  // Sim event -> sound mapping. Edit here if the sim's event names or payloads change.
  //   sound: name passed to play()   music: fn(musicApi, payload) for music state changes
  //   opts:  optional fn(payload) -> extra play() opts (overrides the generic extraction)
  // ---------------------------------------------------------------------------
  const EVENT_MAP = {
    unitDrawn:   { sound: 'reveal' },
    merged:      { sound: 'merge' },
    crafted:     { sound: 'craft' },
    sold:        { sound: 'sell' },
    shot:        { sound: 'shot' },
    hit:         { sound: 'hit' },
    kill:        { sound: 'kill' },
    bossSpawn:   { sound: 'bossSpawn', music: function (m) { m.setBoss(true); } },
    bossKilled:  { sound: 'bossKilled', music: function (m) { m.setBoss(false); } },
    beaconPulse: { sound: 'beacon' },
    waveStart:   { sound: 'waveStart' },
    rankUp:      { sound: 'rankUp' },
    upgraded:    { sound: 'upgrade' },
    gameOver:    { sound: 'gameOver', music: function (m) { m.setBoss(false); m.stop(); } },
    victory:     { sound: 'victory', music: function (m) { m.setBoss(false); m.stop(); } },
    // Optional: if the sim emits a pressure event (alive / cap), the music follows it.
    pressure:    { music: function (m, p) { m.setPressure(pressureOf(p)); } },
  };

  // Aliases so play() also accepts sim event names directly.
  const ALIASES = {
    unitDrawn: 'reveal', merged: 'merge', crafted: 'craft', sold: 'sell', beaconPulse: 'beacon',
    upgraded: 'upgrade', click: 'ui.click', hover: 'ui.hover', deny: 'ui.deny', tear: 'ticket.tear',
  };

  const RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'hidden', 'mythic'];
  const MAX_VOICES = 12;
  const STORE_KEY = 'longOdds.audio.v1';
  const SD = 60 / 80 / 4; // a 16th note at 80 bpm

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------
  const mtof = function (m) { return 440 * Math.pow(2, (m - 69) / 12); };
  const clamp = function (x, a, b) { return x < a ? a : x > b ? b : x; };
  const rnd = function (a, b) { return a + Math.random() * (b - a); };
  const smooth = function (a, b, x) { const s = clamp((x - a) / (b - a), 0, 1); return s * s * (3 - 2 * s); };
  const num = function (x) { return typeof x === 'number' && isFinite(x); };
  function firstDef() {
    for (let i = 0; i < arguments.length; i++) if (arguments[i] !== undefined && arguments[i] !== null) return arguments[i];
    return undefined;
  }
  function pressureOf(p) {
    if (num(p)) return clamp(p, 0, 1);
    if (p && typeof p === 'object') {
      if (num(p.value)) return clamp(p.value, 0, 1);
      if (num(p.pressure)) return clamp(p.pressure, 0, 1);
      if (num(p.alive) && num(p.cap) && p.cap > 0) return clamp(p.alive / p.cap, 0, 1);
    }
    return 0;
  }
  function lookupUnit(id) {
    try {
      const units = LO.data && LO.data.units;
      if (!units || typeof id !== 'string') return null;
      for (let i = 0; i < units.length; i++) if (units[i].id === id) return units[i];
    } catch (e) { /* ignore */ }
    return null;
  }
  function rarityIndex(r) {
    if (num(r)) return clamp(Math.round(r), 0, 6);
    if (typeof r === 'string') {
      const i = RARITIES.indexOf(r.toLowerCase());
      if (i >= 0) return i;
      const u = lookupUnit(r);
      return u ? rarityIndex(u.rarity) : 0;
    }
    if (r && typeof r === 'object') return rarityIndex(firstDef(r.rarity, r.id, r.name));
    return 0;
  }
  function damageTypeOf(d) {
    if (num(d)) return ['kinetic', 'thermal', 'arc'][clamp(Math.round(d), 0, 2)];
    if (typeof d === 'string') {
      const s = d.toLowerCase();
      if (s.indexOf('therm') >= 0 || s.indexOf('fire') >= 0 || s.indexOf('heat') >= 0) return 'thermal';
      if (s.indexOf('arc') >= 0 || s.indexOf('elec') >= 0 || s.indexOf('energy') >= 0) return 'arc';
    }
    return 'kinetic';
  }

  // Pull generic play() options out of an arbitrary sim payload.
  function optsFromPayload(p) {
    const o = {};
    if (p == null || typeof p !== 'object') return o;
    const unit = (p.unit && typeof p.unit === 'object') ? p.unit
      : (p.result && typeof p.result === 'object') ? p.result
      : (p.source && typeof p.source === 'object') ? p.source : null;
    const defId = firstDef(p.defId, p.unitDefId, p.typeId, p.unitType, unit && (unit.defId || unit.def || unit.type),
      typeof p.unit === 'string' ? p.unit : undefined, typeof p.result === 'string' ? p.result : undefined);
    const def = (typeof defId === 'string') ? lookupUnit(defId) : null;
    const rar = firstDef(p.rarity, unit && unit.rarity, def && def.rarity);
    if (rar !== undefined) o.rarity = rar;
    const dt = firstDef(p.damageType, p.dmgType, unit && unit.damageType, def && def.damageType);
    if (dt !== undefined) o.damageType = dt;
    const x = firstDef(p.x, p.pos && p.pos.x, p.position && p.position.x, p.target && p.target.x,
      unit && unit.x, p.wx);
    if (num(x)) o.x = x;
    if (num(p.pan)) o.pan = p.pan;
    return o;
  }

  // ---------------------------------------------------------------------------
  // Settings (localStorage, best effort)
  // ---------------------------------------------------------------------------
  const DEFAULTS = { master: 0.9, music: 0.6, sfx: 0.9, muted: false };
  function loadSettings() {
    const s = Object.assign({}, DEFAULTS);
    try {
      const raw = globalThis.localStorage && globalThis.localStorage.getItem(STORE_KEY);
      if (raw) {
        const j = JSON.parse(raw);
        ['master', 'music', 'sfx'].forEach(function (k) { if (num(j[k])) s[k] = clamp(j[k], 0, 1); });
        if (typeof j.muted === 'boolean') s.muted = j.muted;
      }
    } catch (e) { /* storage unavailable */ }
    return s;
  }
  function saveSettings(s) {
    try {
      if (globalThis.localStorage) globalThis.localStorage.setItem(STORE_KEY, JSON.stringify(s));
    } catch (e) { /* storage unavailable */ }
  }

  // ---------------------------------------------------------------------------
  // Node helpers. `v` is a voice-like object { ctx, E, src: [] | null }.
  // ---------------------------------------------------------------------------
  function G(v, val, dest) {
    const g = v.ctx.createGain(); g.gain.value = val;
    if (dest) g.connect(dest);
    return g;
  }
  function F(v, type, freq, q, dest) {
    const f = v.ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq;
    if (q != null) f.Q.value = q;
    if (dest) f.connect(dest);
    return f;
  }
  function O(v, type, freq, t0, t1, dest, detune) {
    const o = v.ctx.createOscillator(); o.type = type; o.frequency.value = freq;
    if (detune) o.detune.value = detune;
    o.connect(dest); o.start(t0); o.stop(t1);
    if (v.src) v.src.push(o);
    return o;
  }
  function N(v, t0, t1, dest) {
    const s = v.ctx.createBufferSource(); s.buffer = v.E.noise; s.loop = true;
    s.connect(dest); s.start(t0, Math.random() * 1.5); s.stop(t1);
    if (v.src) v.src.push(s);
    return s;
  }
  // Percussive envelope: linear attack, exponential decay to silence at t + dur.
  function perc(p, t, a, peak, dur) {
    peak = Math.max(peak, 1e-4);
    p.setValueAtTime(0, t);
    p.linearRampToValueAtTime(peak, t + a);
    p.exponentialRampToValueAtTime(peak * 0.0005, t + dur);
    p.setValueAtTime(0, t + dur + 0.002);
  }
  // Swell: linear attack, hold, smooth release (ends about t + a + hold + rel).
  function swell(p, t, a, peak, hold, rel) {
    p.setValueAtTime(0, t);
    p.linearRampToValueAtTime(peak, t + a);
    p.setValueAtTime(peak, t + a + hold);
    p.setTargetAtTime(0, t + a + hold, rel / 4.5);
  }

  // ---------------------------------------------------------------------------
  // Instruments
  // ---------------------------------------------------------------------------
  function pluck(v, t, f, g, dur, dest, type, bright) {
    bright = bright || 6;
    const amp = G(v, 0, dest);
    const lp = F(v, 'lowpass', Math.min(f * bright, 16000), 1.2, amp);
    lp.frequency.setValueAtTime(Math.min(f * bright, 16000), t);
    lp.frequency.exponentialRampToValueAtTime(Math.max(f * 1.2, 200), t + dur * 0.7);
    O(v, type || 'triangle', f, t, t + dur + 0.02, lp);
    perc(amp.gain, t, 0.003, g, dur);
  }
  // Two-operator FM bell.
  function bell(v, t, f, g, dur, dest, ratio, index) {
    ratio = ratio || 3.5; index = index == null ? 2 : index;
    const amp = G(v, 0, dest);
    const car = O(v, 'sine', f, t, t + dur + 0.02, amp);
    const mg = G(v, 0, car.frequency);
    mg.gain.setValueAtTime(f * index, t);
    mg.gain.exponentialRampToValueAtTime(f * index * 0.02 + 0.01, t + dur * 0.8);
    O(v, 'sine', f * ratio, t, t + dur + 0.02, mg);
    perc(amp.gain, t, 0.002, g, dur);
  }
  // Brass-ish: two detuned saws with an opening filter envelope.
  function brass(v, t, f, g, a, hold, rel, dest, bright, scoop) {
    const b = bright || 5;
    const amp = G(v, 0, dest);
    const lp = F(v, 'lowpass', f * 1.2, 1.6, amp);
    lp.frequency.setValueAtTime(f * 1.2, t);
    lp.frequency.linearRampToValueAtTime(Math.min(f * b, 12000), t + Math.max(a * 1.2, 0.03));
    lp.frequency.setTargetAtTime(Math.min(f * b * 0.55, 9000), t + Math.max(a * 1.2, 0.03), 0.2);
    const end = t + a + hold + rel + 0.05;
    const o1 = O(v, 'sawtooth', f, t, end, lp, -6);
    const o2 = O(v, 'sawtooth', f, t, end, lp, 6);
    if (scoop) {
      [o1, o2].forEach(function (o) {
        o.frequency.setValueAtTime(f * 0.965, t);
        o.frequency.exponentialRampToValueAtTime(f, t + 0.07);
      });
    }
    swell(amp.gain, t, a, g, hold, rel);
    return end;
  }
  // Filtered noise sweep (riser, whoosh, impact tail).
  function noiseSweep(v, t, dur, f0, f1, q, g, dest, type, a) {
    const amp = G(v, 0, dest);
    const bp = F(v, type || 'bandpass', f0, q, amp);
    bp.frequency.setValueAtTime(f0, t);
    bp.frequency.exponentialRampToValueAtTime(f1, t + dur);
    N(v, t, t + dur + 0.05, bp);
    a = a == null ? dur * 0.85 : a;
    amp.gain.setValueAtTime(0, t);
    amp.gain.linearRampToValueAtTime(g, t + a);
    amp.gain.linearRampToValueAtTime(0, t + dur);
  }
  // Sine with a pitch drop: thumps, impacts, kicks.
  function sub(v, t, f0, f1, dur, g, dest) {
    const amp = G(v, 0, dest);
    const o = O(v, 'sine', f0, t, t + dur + 0.02, amp);
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + dur * 0.8);
    perc(amp.gain, t, 0.004, g, dur);
  }
  // Paper tear: one noise source, jagged amplitude grains, jumping band centre.
  function tear(v, t, len, g, dest) {
    const amp = G(v, 0, dest);
    const bp = F(v, 'bandpass', 3000, 1.1, amp);
    const hp = F(v, 'highpass', 900, 0.7, bp);
    N(v, t, t + len + 0.05, hp);
    const n = Math.max(4, Math.round(len * 95));
    const seg = len / n;
    let tt = t;
    amp.gain.setValueAtTime(0, t);
    for (let i = 0; i < n; i++) {
      const peak = g * (0.4 + Math.random() * 0.6) * (i === 0 ? 1.15 : 1);
      amp.gain.setValueAtTime(peak * 0.08, tt);
      amp.gain.linearRampToValueAtTime(peak, tt + 0.0015);
      amp.gain.exponentialRampToValueAtTime(peak * 0.14, tt + seg * 0.92);
      bp.frequency.setValueAtTime(1900 + Math.random() * 3800, tt);
      tt += seg;
    }
    amp.gain.linearRampToValueAtTime(0, tt + 0.012);
  }
  const SPARK_NOTES = [86, 88, 90, 93, 95, 98, 100, 102, 105]; // D major pentatonic, D6..A7
  function sparkle(v, t, dur, count, g, dest) {
    const ctx = v.ctx;
    for (let i = 0; i < count; i++) {
      const tt = t + dur * Math.pow((i + Math.random()) / count, 1.25);
      const f = mtof(SPARK_NOTES[(Math.random() * SPARK_NOTES.length) | 0]);
      let d = dest;
      if (ctx.createStereoPanner) {
        const p = ctx.createStereoPanner(); p.pan.value = rnd(-0.8, 0.8); p.connect(dest); d = p;
      }
      const amp = G(v, 0, d);
      const len = rnd(0.05, 0.18);
      O(v, 'sine', f, tt, tt + len + 0.02, amp);
      perc(amp.gain, tt, 0.001, g * rnd(0.35, 1), len);
    }
  }
  // Choir-like pad: detuned saws summed, then through vowel formant bandpasses.
  const VOWELS = {
    ah: [[730, 1], [1090, 0.5], [2440, 0.22]],
    oo: [[320, 1], [870, 0.4], [2240, 0.15]],
    eh: [[530, 1], [1840, 0.45], [2480, 0.2]],
  };
  function choir(v, t, notes, g, a, hold, rel, dest, vowel) {
    const end = t + a + hold + rel + 0.1;
    const env = G(v, 0, dest);
    swell(env.gain, t, a, g, hold, rel);
    const sum = G(v, 3 / (notes.length * 3), null);
    (VOWELS[vowel] || VOWELS.ah).forEach(function (fm) {
      const bp = F(v, 'bandpass', fm[0], 6, null);
      sum.connect(bp); bp.connect(G(v, fm[1] * 4.5, env));
    });
    const body = F(v, 'lowpass', 700, 0.5, G(v, 0.35, env));
    sum.connect(body);
    const vib = G(v, 10, null);
    O(v, 'sine', 4.7, t, end, vib);
    notes.forEach(function (m) {
      [-15, -3, 10].forEach(function (d) {
        const o = O(v, 'sawtooth', mtof(m), t, end, sum, d + rnd(-3, 3));
        vib.connect(o.detune);
      });
    });
    return end;
  }

  // ---------------------------------------------------------------------------
  // Sound effects. Each fn(v, t, o) schedules from time t into v.out and returns
  // its duration in seconds. o: { r: rarity 0..6, dt: damage type, p: pitch mult }.
  // ---------------------------------------------------------------------------
  function sReveal(v, t, o) {
    const r = o.r, out = v.out, E = v.E;
    let t1 = t;
    if (!o.noTear && !(E.lastTear > t - 0.3)) {
      tear(v, t, 0.06 + r * 0.022, 0.15 + 0.012 * r, out);
      t1 = t + 0.045 + r * 0.012;
    }
    if (r >= 3) E.duckMusic(t, r >= 4 ? 0.4 : 0.6, 0.6 + r * 0.3);
    switch (r) {
      case 0: { // Common: one modest rising pip
        const amp = G(v, 0, out);
        const os = O(v, 'triangle', mtof(69), t1, t1 + 0.3, amp);
        os.frequency.setValueAtTime(mtof(69), t1);
        os.frequency.exponentialRampToValueAtTime(mtof(74), t1 + 0.07);
        perc(amp.gain, t1, 0.004, 0.14, 0.26);
        bell(v, t1 + 0.05, mtof(86), 0.025, 0.25, out, 2, 0.8);
        return t1 - t + 0.35;
      }
      case 1: { // Uncommon: two rising notes
        pluck(v, t1, mtof(76), 0.13, 0.25, out, 'triangle', 5);
        pluck(v, t1 + 0.075, mtof(81), 0.15, 0.4, out, 'triangle', 6);
        bell(v, t1 + 0.075, mtof(93), 0.035, 0.4, out, 2, 1);
        noiseSweep(v, t1, 0.25, 3000, 9000, 4, 0.02, out);
        return t1 - t + 0.55;
      }
      case 2: { // Rare: bright chime
        noiseSweep(v, t, 0.24, 1500, 9000, 3, 0.05, out);
        const tc = t1 + 0.12;
        pluck(v, tc, mtof(74), 0.1, 0.5, out, 'triangle', 6);
        bell(v, tc, mtof(86), 0.16, 1.0, out, 2, 1.5);
        bell(v, tc + 0.06, mtof(93), 0.1, 0.9, out, 2, 1.2);
        sparkle(v, tc + 0.05, 0.5, 6, 0.03, out);
        return tc - t + 1.1;
      }
      case 3: { // Epic: riser into a strummed chord
        noiseSweep(v, t, 0.34, 800, 8000, 2.5, 0.07, out);
        const tc = t1 + 0.25;
        [74, 77, 81, 84, 88].forEach(function (n, i) { bell(v, tc + i * 0.03, mtof(n), 0.07, 1.3, out, 2, 1.3); });
        [50, 57, 62, 65].forEach(function (n) { brass(v, tc, mtof(n), 0.035, 0.05, 0.35, 0.8, out, 3); });
        sub(v, tc, 110, 50, 0.35, 0.2, out);
        sparkle(v, tc + 0.1, 0.9, 10, 0.035, out);
        return tc - t + 1.5;
      }
      case 4: { // Legendary: riser, full rising arpeggio, D major landing, impact, sparkle
        noiseSweep(v, t, 0.44, 600, 10000, 2.5, 0.09, out);
        const ta = t1 + 0.3;
        const notes = [62, 66, 69, 74, 76, 78, 81, 83, 86, 88, 90, 93];
        const step = 0.052;
        notes.forEach(function (n, i) {
          const tn = ta + i * step;
          pluck(v, tn, mtof(n), 0.08 + 0.07 * i / (notes.length - 1), 0.35, out, 'sawtooth', 4);
          bell(v, tn, mtof(n + 12), 0.04, 0.4, out, 2, 1);
        });
        const tc = ta + notes.length * step;
        [50, 57, 62, 66, 69, 74, 78].forEach(function (n) { brass(v, tc, mtof(n), 0.075, 0.03, 0.7, 1.3, out, 6); });
        [86, 90, 93, 98].forEach(function (n, i) { bell(v, tc + i * 0.02, mtof(n), 0.08, 1.6, out, 2, 1.3); });
        sub(v, tc, 90, 38, 0.7, 0.45, out);
        noiseSweep(v, tc, 0.25, 5000, 400, 0.7, 0.08, out, 'lowpass', 0.005);
        sparkle(v, ta, 1.9, 34, 0.05, out);
        return tc - t + 2.2;
      }
      case 5: { // Hidden: low impact, airy choir swell (oo), glassy bells
        const tc = t1 + 0.05;
        sub(v, tc, 70, 30, 0.9, 0.42, out);
        noiseSweep(v, tc, 0.5, 1200, 120, 0.7, 0.12, out, 'lowpass', 0.005);
        choir(v, tc + 0.05, [50, 57, 64, 69, 74], 0.3, 0.7, 0.8, 1.6, out, 'oo');
        bell(v, tc + 0.7, mtof(93), 0.05, 1.4, out, 3.01, 0.7);
        bell(v, tc + 1.0, mtof(100), 0.04, 1.4, out, 3.01, 0.7);
        sparkle(v, tc + 0.4, 1.6, 16, 0.035, out);
        return tc - t + 3.3;
      }
      default: { // Mythic: riser, deep impact, big major choir, bell arpeggio, brass, sparkle
        noiseSweep(v, t, 0.5, 400, 9000, 2.5, 0.09, out);
        const tc = t1 + 0.35;
        sub(v, tc, 80, 26, 1.2, 0.5, out);
        noiseSweep(v, tc, 0.7, 3000, 100, 0.7, 0.14, out, 'lowpass', 0.005);
        choir(v, tc + 0.03, [38, 50, 57, 62, 66, 69, 74], 0.32, 0.6, 1.1, 1.8, out, 'ah');
        [74, 78, 81, 86, 90, 93, 98].forEach(function (n, i) { bell(v, tc + 0.15 + i * 0.07, mtof(n), 0.06, 0.7, out, 2, 1.2); });
        [62, 66, 69].forEach(function (n) { brass(v, tc + 0.6, mtof(n), 0.03, 0.4, 0.6, 1.2, out, 5); });
        sparkle(v, tc, 2.4, 36, 0.045, out);
        return tc - t + 3.9;
      }
    }
  }

  function sMerge(v, t, o) {
    const r = o.r, out = v.out;
    const sh = [0, 2, 3, 5, 7, 9, 10][r];
    noiseSweep(v, t, 0.1, 400, 1800, 1.2, 0.045, out);
    const n1 = 69 + sh, n2 = 74 + sh, t1 = t + 0.07, t2 = t + 0.17;
    pluck(v, t1, mtof(n1), 0.11, 0.25, out, 'triangle', 5);
    bell(v, t1, mtof(n1 + 12), 0.03, 0.25, out, 2, 1);
    pluck(v, t2, mtof(n2), 0.15, 0.5, out, 'triangle', 6);
    bell(v, t2, mtof(n2 + 12), 0.05, 0.6, out, 2, 1.2);
    if (r >= 3) sparkle(v, t2, 0.5, 6 + r * 2, 0.025, out);
    return 0.85;
  }

  function sCraft(v, t, o) {
    const r = o.r, out = v.out, big = r >= 5;
    v.E.duckMusic(t, 0.45, big ? 2.8 : 1.6);
    noiseSweep(v, t, 0.4, 500, 8000, 2.5, 0.08, out);
    const tn = t + 0.3;
    [74, 78, 81].forEach(function (n, i) {
      pluck(v, tn + i * 0.075, mtof(n), 0.1, 0.3, out, 'sawtooth', 4);
      bell(v, tn + i * 0.075, mtof(n + 12), 0.035, 0.35, out, 2, 1);
    });
    const tc = tn + 0.24;
    [50, 57, 62, 66, 69, 74].forEach(function (n) {
      brass(v, tc, mtof(n), 0.045, 0.04, big ? 0.9 : 0.6, big ? 1.6 : 1.1, out, 5);
    });
    [86, 90, 93].forEach(function (n, i) { bell(v, tc + i * 0.02, mtof(n), 0.06, 1.5, out, 2, 1.3); });
    sub(v, tc, 95, 40, 0.6, 0.32, out);
    if (big) {
      choir(v, tc, r === 6 ? [38, 50, 57, 62, 66, 69, 74] : [50, 57, 62, 66, 69], 0.26, 0.5, 1.0, 1.6, out, r === 6 ? 'ah' : 'oo');
      sparkle(v, tc, 2.2, 28, 0.04, out);
    } else {
      sparkle(v, tc, 1.0, 10, 0.03, out);
    }
    return tc - t + (big ? 3.2 : 2.0);
  }

  function sSell(v, t) {
    bell(v, t, mtof(88), 0.08, 0.25, v.out, 2.4, 1.2);
    bell(v, t + 0.07, mtof(83), 0.07, 0.35, v.out, 2.4, 1.0);
    noiseSweep(v, t, 0.04, 5000, 7000, 0.8, 0.02, v.out, 'highpass', 0.002);
    return 0.45;
  }

  function sShot(v, t, o) {
    const p = o.p * rnd(0.88, 1.12), out = v.out;
    if (o.dt === 'thermal') { // soft whoosh
      noiseSweep(v, t, 0.13, 550 * p, 1500 * p, 1.4, 0.04, out, 'bandpass', 0.035);
      return 0.15;
    }
    if (o.dt === 'arc') { // crackle
      const amp = G(v, 0, out);
      const hp = F(v, 'highpass', 2600 * p, 0.8, amp);
      N(v, t, t + 0.1, hp);
      let tt = t;
      amp.gain.setValueAtTime(0, t);
      for (let k = 0; k < 5; k++) {
        const pk = 0.028 * rnd(0.5, 1);
        amp.gain.setValueAtTime(0, tt);
        amp.gain.linearRampToValueAtTime(pk, tt + 0.001);
        amp.gain.exponentialRampToValueAtTime(pk * 0.05, tt + rnd(0.008, 0.014));
        tt += rnd(0.009, 0.02);
      }
      amp.gain.setValueAtTime(0, tt + 0.002);
      const a2 = G(v, 0, out);
      const bp = F(v, 'bandpass', 1400 * p, 3, a2);
      O(v, 'square', rnd(300, 500) * p, t, t + 0.06, bp);
      perc(a2.gain, t, 0.001, 0.018, 0.05);
      return 0.11;
    }
    // kinetic: click + thump
    const a1 = G(v, 0, out);
    const hp = F(v, 'highpass', 3200 * p, 0.7, a1);
    N(v, t, t + 0.03, hp);
    perc(a1.gain, t, 0.0005, 0.032, 0.014);
    sub(v, t, 190 * p, 65 * p, 0.06, 0.045, out);
    return 0.08;
  }

  function sHit(v, t, o) {
    const base = o.dt === 'thermal' ? 1100 : o.dt === 'arc' ? 3200 : 1900;
    const p = o.p * rnd(0.85, 1.15);
    const amp = G(v, 0, v.out);
    const bp = F(v, 'bandpass', base * p, 1.6, amp);
    N(v, t, t + 0.05, bp);
    perc(amp.gain, t, 0.0005, 0.45, 0.035);
    // tiny tonal body so the tick has some weight
    const a2 = G(v, 0, v.out);
    const os = O(v, 'sine', (o.dt === 'thermal' ? 620 : 900) * p, t, t + 0.05, a2);
    os.frequency.exponentialRampToValueAtTime((o.dt === 'thermal' ? 380 : 520) * p, t + 0.035);
    perc(a2.gain, t, 0.001, 0.05, 0.035);
    return 0.05;
  }

  function sKill(v, t, o) {
    const p = o.p * rnd(0.9, 1.1), out = v.out;
    sub(v, t, 115 * p, 42 * p, 0.16, 0.17, out);
    noiseSweep(v, t, 0.09, 700 * p, 160, 0.8, 0.05, out, 'lowpass', 0.004);
    const a = G(v, 0, out);
    const lp = F(v, 'lowpass', 260, 1.5, a);
    O(v, 'square', 52 * p, t, t + 0.12, lp);
    perc(a.gain, t, 0.003, 0.035, 0.11);
    return 0.18;
  }

  function sBossSpawn(v, t) {
    const out = v.out;
    v.E.duckMusic(t, 0.5, 3.5);
    const amp = G(v, 0, out);
    const lp = F(v, 'lowpass', 90, 3, amp);
    lp.frequency.setValueAtTime(90, t);
    lp.frequency.exponentialRampToValueAtTime(650, t + 2.0);
    lp.frequency.exponentialRampToValueAtTime(180, t + 3.8);
    [36.71, 36.95, 73.0, 55.1].forEach(function (f) { O(v, 'sawtooth', f, t, t + 4.3, lp); });
    swell(amp.gain, t, 1.6, 0.11, 0.9, 1.6);
    noiseSweep(v, t, 2.5, 200, 1200, 4, 0.03, out, 'bandpass', 2.0);
    // two-note horn call: D3 then down a fourth to A2
    const h1 = t + 0.9, h2 = t + 1.55;
    brass(v, h1, mtof(50), 0.1, 0.06, 0.38, 0.25, out, 3.5, true);
    brass(v, h2, mtof(45), 0.11, 0.1, 0.9, 0.9, out, 3.5, true);
    sub(v, h1, 60, 36, 0.9, 0.2, out);
    return 4.3;
  }

  function sBossKilled(v, t) {
    const out = v.out;
    v.E.duckMusic(t, 0.4, 2.5);
    sub(v, t, 85, 26, 1.0, 0.5, out);
    noiseSweep(v, t, 0.9, 6000, 120, 0.6, 0.2, out, 'lowpass', 0.005);
    const tc = t + 0.35;
    [50, 57, 62, 66, 69, 74].forEach(function (n) { brass(v, tc, mtof(n), 0.04, 0.25, 0.6, 1.4, out, 5); });
    [86, 90, 93, 98].forEach(function (n, i) { bell(v, tc + 0.05 * i, mtof(n), 0.05, 1.8, out, 2, 1.2); });
    sparkle(v, tc, 2.0, 24, 0.04, out);
    return 3.2;
  }

  function sBeacon(v, t) {
    bell(v, t, mtof(50), 0.12, 2.4, v.out, 1.41, 1.4);
    sub(v, t, mtof(38), mtof(38), 1.8, 0.07, v.out);
    bell(v, t + 0.01, mtof(62), 0.03, 1.6, v.out, 2.76, 0.6);
    return 2.4;
  }

  function sWaveStart(v, t) {
    sub(v, t, 72, 46, 0.32, 0.34, v.out);
    const a = G(v, 0, v.out);
    const lp = F(v, 'lowpass', 380, 1.4, a);
    O(v, 'sawtooth', 73.4, t, t + 0.25, lp);
    perc(a.gain, t, 0.006, 0.06, 0.22);
    return 0.4;
  }

  function sRankUp(v, t) {
    const a = G(v, 0, v.out);
    const os = O(v, 'sine', 2350, t, t + 0.09, a);
    os.frequency.setValueAtTime(2350, t);
    os.frequency.exponentialRampToValueAtTime(2800, t + 0.03);
    perc(a.gain, t, 0.001, 0.05, 0.08);
    bell(v, t + 0.045, 3520, 0.035, 0.12, v.out, 2, 0.5);
    return 0.2;
  }

  function sUpgrade(v, t) {
    noiseSweep(v, t, 0.2, 1000, 6000, 2, 0.03, v.out);
    [76, 81, 86].forEach(function (n, i) {
      pluck(v, t + 0.08 + i * 0.05, mtof(n), 0.09, 0.3, v.out, 'triangle', 6);
      bell(v, t + 0.08 + i * 0.05, mtof(n + 12), 0.035, 0.4, v.out, 2, 1);
    });
    return 0.8;
  }

  function sGameOver(v, t) {
    const out = v.out;
    v.E.duckMusic(t, 0.2, 4);
    const amp = G(v, 0, out);
    const lp = F(v, 'lowpass', 1800, 0.8, amp);
    lp.frequency.setValueAtTime(1800, t);
    lp.frequency.exponentialRampToValueAtTime(160, t + 2.8);
    [50, 53, 57, 62].forEach(function (n) {
      const f = mtof(n);
      [-7, 7].forEach(function (d) {
        const os = O(v, 'sawtooth', f, t, t + 3.3, lp, d);
        os.frequency.setValueAtTime(f, t + 0.2);
        os.frequency.exponentialRampToValueAtTime(f * 0.66, t + 3.0);
      });
    });
    swell(amp.gain, t, 0.06, 0.09, 0.4, 2.6);
    sub(v, t, 70, 30, 1.0, 0.3, out);
    return 3.4;
  }

  function sVictory(v, t) {
    const out = v.out;
    v.E.duckMusic(t, 0.3, 3);
    [[69, 0], [69, 0.14], [74, 0.28], [78, 0.42]].forEach(function (s) {
      brass(v, t + s[1], mtof(s[0]), 0.07, 0.02, 0.08, 0.1, out, 6);
    });
    const tc = t + 0.58;
    [50, 57, 62, 66, 69, 74, 78].forEach(function (n) { brass(v, tc, mtof(n), 0.045, 0.05, 0.9, 1.4, out, 6); });
    [86, 90, 93].forEach(function (n, i) { bell(v, tc + i * 0.03, mtof(n), 0.06, 1.6, out, 2, 1.3); });
    sub(v, tc, 90, 40, 0.6, 0.3, out);
    sparkle(v, tc, 1.8, 22, 0.04, out);
    return 3.0;
  }

  function sClick(v, t) {
    const a = G(v, 0, v.out);
    O(v, 'triangle', 1800, t, t + 0.07, a);
    perc(a.gain, t, 0.002, 0.2, 0.055);
    noiseSweep(v, t, 0.02, 4000, 6000, 0.7, 0.05, v.out, 'highpass', 0.001);
    return 0.07;
  }
  function sHover(v, t) {
    const a = G(v, 0, v.out);
    O(v, 'sine', 2600, t, t + 0.05, a);
    perc(a.gain, t, 0.002, 0.13, 0.035);
    return 0.05;
  }
  function sDeny(v, t) {
    const a = G(v, 0, v.out);
    const lp = F(v, 'lowpass', 520, 2, a);
    O(v, 'square', 98, t, t + 0.25, lp);
    O(v, 'square', 103.5, t, t + 0.25, lp);
    const g = a.gain;
    g.setValueAtTime(0, t); g.linearRampToValueAtTime(0.08, t + 0.005);
    g.setValueAtTime(0.08, t + 0.07); g.linearRampToValueAtTime(0, t + 0.085);
    g.setValueAtTime(0, t + 0.12); g.linearRampToValueAtTime(0.08, t + 0.125);
    g.setValueAtTime(0.08, t + 0.2); g.linearRampToValueAtTime(0, t + 0.215);
    return 0.25;
  }
  function sTear(v, t) {
    tear(v, t, 0.13, 0.2, v.out);
    v.E.lastTear = t;
    return 0.2;
  }
  function sPin(v, t) {
    bell(v, t, 1760, 0.05, 0.15, v.out, 2.76, 0.8);
    bell(v, t + 0.06, 2349, 0.04, 0.2, v.out, 2.76, 0.8);
    return 0.3;
  }

  // ---------------------------------------------------------------------------
  // Sound table: group caps, priorities, rate limits, sends.
  //   cap: concurrent voices in the group (oldest/lowest-priority stolen)
  //   gap: minimum seconds between two plays of this sound
  //   bucket: token bucket { cap, rate per second } for high-rate sounds
  //   fast: high-rate sound; thinned and attenuated at 2x/3x game speed
  // ---------------------------------------------------------------------------
  const SOUND_DEFS = {
    'reveal':      { fn: sReveal, group: 'reveal', prio: function (o) { return 5 + o.r; }, cap: 4, gap: 0.02, g: 1,
                     rev: function (o) { return 0.16 + 0.05 * o.r; }, dly: function (o) { return o.r >= 2 ? 0.08 + 0.04 * o.r : 0; } },
    'merge':       { fn: sMerge, group: 'merge', prio: 6, cap: 3, gap: 0.04, g: 1, rev: 0.2, dly: 0.08 },
    'craft':       { fn: sCraft, group: 'craft', prio: 11, cap: 2, gap: 0.1, g: 1, rev: 0.35, dly: 0.2 },
    'sell':        { fn: sSell, group: 'ui', prio: 5, cap: 3, gap: 0.05, g: 1, rev: 0.12 },
    'shot':        { fn: sShot, group: 'shot', prio: 1, cap: 4, gap: 0.03, g: 1, rev: 0.04, fast: true, bucket: { cap: 6, rate: 18 } },
    'hit':         { fn: sHit, group: 'hit', prio: 1, cap: 3, gap: 0.04, g: 1, fast: true, bucket: { cap: 5, rate: 12 } },
    'kill':        { fn: sKill, group: 'kill', prio: 2, cap: 3, gap: 0.045, g: 1, rev: 0.06, fast: true, bucket: { cap: 5, rate: 12 } },
    'bossSpawn':   { fn: sBossSpawn, group: 'boss', prio: 12, cap: 1, gap: 1, g: 1, rev: 0.3 },
    'bossKilled':  { fn: sBossKilled, group: 'boss', prio: 12, cap: 1, gap: 1, g: 1, rev: 0.4, dly: 0.15 },
    'beacon':      { fn: sBeacon, group: 'beacon', prio: 4, cap: 1, gap: 0.5, g: 1, rev: 0.45 },
    'waveStart':   { fn: sWaveStart, group: 'wave', prio: 6, cap: 1, gap: 0.3, g: 1, rev: 0.15 },
    'rankUp':      { fn: sRankUp, group: 'rank', prio: 3, cap: 2, gap: 0.08, g: 1, rev: 0.1, fast: true, bucket: { cap: 3, rate: 5 } },
    'upgrade':     { fn: sUpgrade, group: 'ui', prio: 6, cap: 3, gap: 0.08, g: 1, rev: 0.2, dly: 0.08 },
    'gameOver':    { fn: sGameOver, group: 'end', prio: 13, cap: 1, gap: 1, g: 1, rev: 0.4 },
    'victory':     { fn: sVictory, group: 'end', prio: 13, cap: 1, gap: 1, g: 1, rev: 0.4, dly: 0.15 },
    'ui.click':    { fn: sClick, group: 'ui', prio: 6, cap: 3, gap: 0.03, g: 1 },
    'ui.hover':    { fn: sHover, group: 'hover', prio: 2, cap: 1, gap: 0.04, g: 1 },
    'ui.deny':     { fn: sDeny, group: 'deny', prio: 6, cap: 1, gap: 0.12, g: 1 },
    'ticket.tear': { fn: sTear, group: 'tear', prio: 7, cap: 2, gap: 0.03, g: 1, rev: 0.06 },
    'pin':         { fn: sPin, group: 'ui', prio: 5, cap: 3, gap: 0.05, g: 1, rev: 0.15 },
  };
  const SOUND_NAMES = Object.keys(SOUND_DEFS);
  const val = function (x, o) { return typeof x === 'function' ? x(o) : (x || 0); };

  // ---------------------------------------------------------------------------
  // Engine: one per AudioContext (the live one, or an OfflineAudioContext for analysis).
  // ---------------------------------------------------------------------------
  function makeNoise(ctx) {
    const n = ctx.sampleRate * 2, b = ctx.createBuffer(1, n, ctx.sampleRate), d = b.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    return b;
  }
  function makeImpulse(ctx, dur, decay) {
    const sr = ctx.sampleRate, n = Math.floor(sr * dur), b = ctx.createBuffer(2, n, sr);
    const pre = Math.floor(sr * 0.012);
    for (let ch = 0; ch < 2; ch++) {
      const d = b.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < n; i++) {
        if (i < pre) { d[i] = 0; continue; }
        const x = (i - pre) / (n - pre);
        const k = 0.85 - 0.7 * x; // darker as the tail decays
        lp += k * ((Math.random() * 2 - 1) - lp);
        d[i] = lp * Math.pow(1 - x, decay);
      }
    }
    return b;
  }
  // Soft clipper after the compressor: transparent below 0.6, hard ceiling about -1.4 dBFS.
  function makeClipCurve() {
    const n = 4096, c = new Float32Array(n), T = 0.6, C = 0.88;
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1, ax = Math.abs(x);
      const y = ax <= T ? ax : T + (C - T) * Math.tanh((ax - T) / (C - T));
      c[i] = x < 0 ? -y : y;
    }
    return c;
  }

  function makeEngine(ctx, settings, offline) {
    const E = {
      ctx: ctx, offline: !!offline, voices: [], dead: [], lastPlay: {}, buckets: {}, dens: {},
      lastTear: -1, speedMul: 1, speedGain: 1,
    };
    E.noise = makeNoise(ctx);

    E.master = ctx.createGain();
    E.comp = ctx.createDynamicsCompressor();
    E.comp.threshold.value = -10;
    E.comp.knee.value = 6;
    E.comp.ratio.value = 12;
    E.comp.attack.value = 0.002;
    E.comp.release.value = 0.18;
    E.clip = ctx.createWaveShaper();
    E.clip.curve = makeClipCurve();
    E.clip.oversample = 'none';
    E.master.connect(E.comp); E.comp.connect(E.clip); E.clip.connect(ctx.destination);

    // Shared reverb.
    E.verb = ctx.createConvolver();
    E.verb.buffer = makeImpulse(ctx, 1.9, 3.2);
    const verbOut = ctx.createGain(); verbOut.gain.value = 0.8;
    E.verb.connect(verbOut); verbOut.connect(E.master);

    // Subtle ping-pong delay (reveal sounds).
    const dIn = ctx.createGain(), dL = ctx.createDelay(1), dR = ctx.createDelay(1);
    dL.delayTime.value = 0.28; dR.delayTime.value = 0.42;
    const fbL = ctx.createGain(), fbR = ctx.createGain(); fbL.gain.value = 0.36; fbR.gain.value = 0.36;
    const dLp = ctx.createBiquadFilter(); dLp.type = 'lowpass'; dLp.frequency.value = 3800;
    const merge = ctx.createChannelMerger(2);
    dIn.connect(dLp); dLp.connect(dL);
    dL.connect(fbL); fbL.connect(dR); dR.connect(fbR); fbR.connect(dL);
    dL.connect(merge, 0, 0); dR.connect(merge, 0, 1);
    const dOut = ctx.createGain(); dOut.gain.value = 0.7;
    merge.connect(dOut); dOut.connect(E.master);
    const dToVerb = ctx.createGain(); dToVerb.gain.value = 0.25; dOut.connect(dToVerb); dToVerb.connect(E.verb);

    // Buses. Each bus has dry + send gains, all scaled by the bus volume.
    function busGain(dest) { const g = ctx.createGain(); g.connect(dest); return g; }
    E.sfx = { dry: busGain(E.master), rev: busGain(E.verb), dly: busGain(dIn) };
    E.mus = { dry: busGain(E.master), rev: busGain(E.verb) };
    E.duck = ctx.createGain();
    E.duck.connect(E.mus.dry);
    const mRev = ctx.createGain(); mRev.gain.value = 0.45; E.duck.connect(mRev); mRev.connect(E.mus.rev);

    E.applyVolumes = function (s, smoothly) {
      const sq = function (x) { return x * x; };
      const set = function (p, x) {
        if (smoothly && !E.offline) { p.cancelScheduledValues(ctx.currentTime); p.setTargetAtTime(x, ctx.currentTime, 0.03); }
        else p.value = x;
      };
      set(E.master.gain, s.muted ? 0 : sq(s.master));
      const sv = sq(s.sfx), mv = sq(s.music);
      set(E.sfx.dry.gain, sv); set(E.sfx.rev.gain, sv); set(E.sfx.dly.gain, sv);
      set(E.mus.dry.gain, mv); set(E.mus.rev.gain, mv);
    };
    E.duckMusic = function (t, level, dur) {
      const g = E.duck.gain;
      g.cancelScheduledValues(t);
      g.setTargetAtTime(level, t, 0.04);
      g.setTargetAtTime(1, t + dur, 0.5);
    };
    E.setSpeed = function (s) {
      E.speedMul = 1 + 0.4 * (s - 1);
      E.speedGain = 1 - 0.08 * (s - 1);
    };

    E.music = makeMusic(E);
    E.applyVolumes(settings, false);
    return E;
  }

  // ---- Voice management -------------------------------------------------------
  function prune(E, t) {
    const keep = [];
    for (let i = 0; i < E.voices.length; i++) {
      const v = E.voices[i];
      if (v.end > t) keep.push(v); else if (!E.offline) E.dead.push(v);
    }
    E.voices = keep;
    if (!E.offline && E.dead.length) {
      const now = E.ctx.currentTime, still = [];
      for (let i = 0; i < E.dead.length; i++) {
        const v = E.dead[i];
        if (v.end + 0.6 < now) {
          v.nodes.forEach(function (n) { try { n.disconnect(); } catch (e) { /* ignore */ } });
        } else still.push(v);
      }
      E.dead = still;
    }
  }
  function pickVictim(list, prio) {
    let best = null;
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      if (v.prio > prio) continue;
      if (!best || v.prio < best.prio || (v.prio === best.prio && v.t < best.t)) best = v;
    }
    return best;
  }
  function steal(E, v, t) {
    try {
      v.out.gain.cancelScheduledValues(t);
      v.out.gain.setTargetAtTime(0, t, 0.01);
    } catch (e) { /* ignore */ }
    for (let i = 0; i < v.src.length; i++) { try { v.src[i].stop(t + 0.08); } catch (e) { /* ignore */ } }
    v.end = t;
    E.voices.splice(E.voices.indexOf(v), 1);
    if (!E.offline) E.dead.push(v);
  }
  function makeVoice(E, name, def, prio, t, g, o) {
    const ctx = E.ctx;
    const out = ctx.createGain(); out.gain.value = g;
    const nodes = [out];
    let tail = out;
    if (o.pan && ctx.createStereoPanner) {
      const p = ctx.createStereoPanner(); p.pan.value = o.pan; out.connect(p); tail = p; nodes.push(p);
    }
    tail.connect(E.sfx.dry);
    const rev = val(def.rev, o), dly = val(def.dly, o);
    if (rev > 0) { const s = ctx.createGain(); s.gain.value = rev; tail.connect(s); s.connect(E.sfx.rev); nodes.push(s); }
    if (dly > 0) { const s = ctx.createGain(); s.gain.value = dly; tail.connect(s); s.connect(E.sfx.dly); nodes.push(s); }
    return { E: E, ctx: ctx, name: name, group: def.group, prio: prio, t: t, end: t, out: out, src: [], nodes: nodes };
  }
  function normOpts(opts) {
    const o = {};
    o.r = rarityIndex(opts.rarity);
    o.dt = damageTypeOf(opts.damageType);
    o.p = num(opts.pitch) && opts.pitch > 0 ? clamp(opts.pitch, 0.25, 4) : 1;
    o.gain = num(opts.gain) ? clamp(opts.gain, 0, 2) : 1;
    let pan = num(opts.pan) ? opts.pan : (num(opts.x) ? (opts.x / 8) * 0.7 : 0);
    o.pan = clamp(pan, -1, 1);
    o.noTear = !!opts.noTear;
    return o;
  }

  function enginePlay(E, name, opts) {
    name = ALIASES[name] || name;
    const def = SOUND_DEFS[name];
    if (!def) return false;
    opts = opts || {};
    const t = E.ctx.currentTime + 0.01 + (num(opts.delay) ? Math.max(0, opts.delay) : 0);
    const o = normOpts(opts);
    const sm = def.fast ? E.speedMul : 1;

    // Rate limiting: minimum gap, then token bucket.
    const last = E.lastPlay[name];
    if (last !== undefined && t - last < def.gap * sm) return false;
    let bucket = null;
    if (def.bucket) {
      bucket = E.buckets[def.group] || (E.buckets[def.group] = { tokens: def.bucket.cap, t: t });
      bucket.tokens = Math.min(def.bucket.cap, bucket.tokens + Math.max(0, t - bucket.t) * def.bucket.rate / sm);
      bucket.t = t;
      if (bucket.tokens < 1) return false;
    }

    // Voice limiting: per-group cap, then the global cap. Steal oldest of the lowest priority.
    prune(E, t);
    const prio = val(def.prio, o);
    const inGroup = E.voices.filter(function (v) { return v.group === def.group; });
    if (inGroup.length >= def.cap) {
      const victim = pickVictim(inGroup, prio);
      if (!victim) return false;
      steal(E, victim, t);
    }
    if (E.voices.length >= MAX_VOICES) {
      const victim = pickVictim(E.voices, prio);
      if (!victim) return false;
      steal(E, victim, t);
    }
    if (bucket) bucket.tokens -= 1;
    E.lastPlay[name] = t;

    // Density: many recent plays of a fast group -> each one quieter.
    let g = def.g * o.gain;
    if (def.fast) {
      const d = E.dens[def.group] || (E.dens[def.group] = { v: 0, t: t });
      d.v = d.v * Math.exp(-Math.max(0, t - d.t) / 0.4) + 1; d.t = t;
      g *= 1 / Math.sqrt(Math.max(1, d.v / 2)) * E.speedGain;
    }
    const v = makeVoice(E, name, def, prio, t, g, o);
    let dur = 0.5;
    try { dur = def.fn(v, t, o) || 0.5; } catch (e) { dur = 0.1; }
    v.end = t + dur;
    E.voices.push(v);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Music: generative, D Dorian. Lookahead scheduler on the audio clock; a timer only wakes it.
  // Layers: pad (always), arp (pressure > 0.5), pulse bass + heartbeat (> 0.85), boss (drone + perc).
  // ---------------------------------------------------------------------------
  const CHORDS = {
    i:   { root: 38, pad: [50, 57, 60, 65], pcs: [2, 5, 9, 0, 4] },
    IV:  { root: 43, pad: [55, 59, 62, 64], pcs: [7, 11, 2, 4] },
    VII: { root: 36, pad: [48, 55, 62, 64], pcs: [0, 4, 7, 2] },
    v:   { root: 45, pad: [52, 57, 60, 64], pcs: [9, 0, 4, 7] },
    III: { root: 41, pad: [53, 57, 60, 64], pcs: [5, 9, 0, 4] },
    ii:  { root: 40, pad: [52, 55, 59, 62], pcs: [4, 7, 11, 2] },
    bVI: { root: 46, pad: [53, 58, 62, 65], pcs: [10, 2, 5] },
  };
  const TRANS = {
    i:   { IV: 0.3, VII: 0.25, III: 0.2, v: 0.15, ii: 0.1 },
    IV:  { i: 0.45, VII: 0.2, v: 0.2, ii: 0.15 },
    VII: { i: 0.35, III: 0.25, IV: 0.2, v: 0.2 },
    v:   { i: 0.3, III: 0.25, IV: 0.25, VII: 0.2 },
    III: { VII: 0.3, IV: 0.3, i: 0.2, ii: 0.2 },
    ii:  { v: 0.35, i: 0.35, IV: 0.3 },
    bVI: { i: 0.5, VII: 0.3, v: 0.2 },
  };

  function makeMusic(E) {
    const ctx = E.ctx;
    const mv = { ctx: ctx, E: E, src: null };
    const M = {
      on: false, pressure: 0, boss: false, step: 0, next: 0, nextChordStep: 0, chord: 'i', first: true,
      pool: [], arpPat: null, arpOct: 0, bossPat: null, drone: null, timer: null, stopAt: 0, layers: {},
    };
    ['pad', 'arp', 'bass', 'boss'].forEach(function (k) {
      const g = ctx.createGain(); g.gain.value = 0; g.connect(E.duck);
      M.layers[k] = { g: g, target: 0, liveUntil: 0 };
    });
    M.padLP = F(mv, 'lowpass', 800, 0.6, M.layers.pad.g);
    const lfoG = G(mv, 280, M.padLP.frequency);
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.045; lfo.connect(lfoG); lfo.start();

    function setL(k, x, t, tc) {
      const L = M.layers[k];
      if (Math.abs(L.target - x) < 0.004) return;
      L.target = x;
      L.g.gain.setTargetAtTime(x, t, tc);
      L.liveUntil = x > 0 ? Infinity : t + tc * 7;
    }
    function live(k, t) { const L = M.layers[k]; return L.target > 0 || t < L.liveUntil; }

    function startDrone(t) {
      const dv = { ctx: ctx, E: E, src: [] };
      const dg = G(dv, 0.0, M.layers.boss.g);
      dg.gain.setTargetAtTime(0.01, t, 1.2);
      const lp = F(dv, 'lowpass', 150, 1.5, dg);
      const lg = G(dv, 60, lp.frequency);
      O(dv, 'sine', 0.08, t, t + 3600, lg);
      O(dv, 'sawtooth', 36.71, t, t + 3600, lp, -4);
      O(dv, 'sawtooth', 36.71, t, t + 3600, lp, 5);
      O(dv, 'sawtooth', 55, t, t + 3600, lp, -3);
      O(dv, 'sine', 73.42, t, t + 3600, G(dv, 0.5, lp));
      return {
        stop: function (t2) {
          dg.gain.setTargetAtTime(0, t2, 0.8);
          dv.src.forEach(function (s) { try { s.stop(t2 + 6); } catch (e) { /* ignore */ } });
        },
      };
    }

    M.updateTargets = function (t) {
      const p = M.pressure, on = M.on;
      setL('pad', on ? (M.boss ? 0.7 : 1) : 0, t, 1.2);
      setL('arp', on ? smooth(0.5, 0.62, p) * (M.boss ? 0.75 : 1) : 0, t, 1.0);
      setL('bass', on ? smooth(0.85, 0.93, p) : 0, t, 0.7);
      setL('boss', on && M.boss ? 1 : 0, t, 1.4);
      if (on && M.boss && !M.drone) M.drone = startDrone(t);
      if ((!on || !M.boss) && M.drone) { M.drone.stop(t); M.drone = null; }
      M.padLP.frequency.setTargetAtTime((M.boss ? 520 : 650) + 650 * p, t, 1.5);
    };

    function pickChord() {
      if (M.first) { M.first = false; return 'i'; }
      let opts = Object.keys(TRANS[M.chord]).map(function (k) {
        let w = TRANS[M.chord][k];
        if (M.boss && (k === 'i' || k === 'bVI')) w *= 2;
        if (!M.boss && k === 'bVI') w = 0;
        return [k, w];
      });
      if (M.boss && M.chord === 'i') opts.push(['bVI', 0.5]);
      let sum = 0; opts.forEach(function (o) { sum += o[1]; });
      let x = Math.random() * sum;
      for (let i = 0; i < opts.length; i++) { x -= opts[i][1]; if (x <= 0) return opts[i][0]; }
      return 'i';
    }
    function makePool(ch) {
      const pool = [];
      for (let m = 62; m <= 86; m++) if (ch.pcs.indexOf(((m % 12) + 12) % 12) >= 0) pool.push(m);
      return pool;
    }
    function makeArp() {
      const shapes = ['up', 'down', 'updown', 'walk', 'pedal'];
      const shape = shapes[(Math.random() * shapes.length) | 0];
      const span = 5 + ((Math.random() * 3) | 0);
      const base = (Math.random() * 3) | 0;
      const pat = [];
      let w = 0;
      for (let k = 0; k < 16; k++) {
        let idx;
        if (shape === 'up') idx = k % span;
        else if (shape === 'down') idx = span - 1 - (k % span);
        else if (shape === 'updown') { const per = span * 2 - 2, q = k % per; idx = q < span ? q : per - q; }
        else if (shape === 'walk') { w = clamp(w + [-2, -1, 1, 1, 2][(Math.random() * 5) | 0], 0, span - 1); idx = w; }
        else idx = (k % 2 === 0) ? 0 : 1 + ((k >> 1) % (span - 1));
        const rest = (k % 4 !== 0) && Math.random() < 0.14;
        pat.push(rest ? null : { i: base + idx, vel: (k === 0 || k === 6 || k === 10 ? 1 : 0.62) * rnd(0.85, 1.15) });
      }
      M.arpOct = (M.pressure > 0.78 && Math.random() < 0.35) ? 12 : 0;
      return pat;
    }
    function makeBossPat() {
      const pat = new Array(16).fill(null);
      pat[0] = 'k';
      if (Math.random() < 0.7) pat[10] = 'k';
      if (Math.random() < 0.35) pat[7] = 'k';
      if (Math.random() < 0.2) pat[13] = 'k';
      [4, 12].forEach(function (s) { if (Math.random() < 0.5) pat[s] = 'm'; });
      for (let s = 1; s < 16; s += 2) if (!pat[s] && Math.random() < 0.12) pat[s] = 'm';
      return pat;
    }

    function padChord(t, len, ch) {
      const dest = M.padLP;
      ch.pad.forEach(function (m) {
        const f = mtof(m);
        const amp = G(mv, 0, dest);
        swell(amp.gain, t, 1.8, 0.01, Math.max(0.2, len - 1.2), 3.0);
        const end = t + len + 4;
        O(mv, 'sawtooth', f, t, end, amp, -7);
        O(mv, 'sawtooth', f, t, end, amp, 7);
        O(mv, 'triangle', f / 2, t, end, G(mv, 0.6, amp));
      });
    }
    function arpNote(t, m, vel) {
      const f = mtof(m);
      const amp = G(mv, 0, M.layers.arp.g);
      const lp = F(mv, 'lowpass', 2600, 1.5, amp);
      lp.frequency.setValueAtTime(Math.min(f * 7, 9000), t);
      lp.frequency.exponentialRampToValueAtTime(Math.max(f * 1.5, 300), t + 0.25);
      O(mv, 'triangle', f, t, t + 0.42, lp);
      O(mv, 'sawtooth', f, t, t + 0.42, G(mv, 0.25, lp));
      perc(amp.gain, t, 0.004, 0.022 * vel, 0.4);
    }
    function bassNote(t, m, accent) {
      const f = mtof(m), len = 2 * SD;
      const amp = G(mv, 0, M.layers.bass.g);
      const lp = F(mv, 'lowpass', 240, 2.5, amp);
      O(mv, 'sawtooth', f, t, t + len, lp);
      O(mv, 'square', f / 2, t, t + len, G(mv, 0.5, lp));
      amp.gain.setValueAtTime(0, t);
      amp.gain.linearRampToValueAtTime(accent ? 0.026 : 0.019, t + 0.16); // sidechain-style pump
      amp.gain.linearRampToValueAtTime(0, t + len - 0.005);
    }
    function heartbeat(t) {
      sub(mv, t, 62, 40, 0.22, 0.05, M.layers.bass.g);
      sub(mv, t + 0.17, 58, 38, 0.2, 0.03, M.layers.bass.g);
    }
    function bossKick(t, g) { sub(mv, t, 110, 42, 0.32, g, M.layers.boss.g); }
    function bossMetal(t, g) {
      const amp = G(mv, 0, M.layers.boss.g);
      const bp = F(mv, 'bandpass', rnd(1500, 2200), 6, amp);
      N(mv, t, t + 0.16, bp);
      O(mv, 'square', rnd(210, 270), t, t + 0.12, G(mv, 0.3, bp));
      perc(amp.gain, t, 0.002, g, 0.14);
    }

    M.schedule = function (until) {
      if (!M.on) return;
      while (M.next < until) {
        const t = M.next, s = M.step;
        if (s >= M.nextChordStep) {
          M.chord = pickChord();
          const ch = CHORDS[M.chord];
          const len = (M.pressure > 0.8 || M.boss) ? 16 : 32;
          padChord(t, len * SD, ch);
          M.pool = makePool(ch);
          M.nextChordStep = s + len;
          M.arpPat = makeArp();
        }
        if (s % 16 === 0) {
          if (!M.arpPat || Math.random() < 0.6) M.arpPat = makeArp();
          M.bossPat = makeBossPat();
        }
        const k = s % 16;
        if (live('arp', t) && M.arpPat && M.pool.length) {
          const e = M.arpPat[k];
          if (e) {
            const m = M.pool[clamp(e.i, 0, M.pool.length - 1)] + M.arpOct;
            const tt = t + rnd(-0.004, 0.004);
            arpNote(tt, m, e.vel);
            arpNote(tt + 3 * SD, m, e.vel * 0.3); // tempo-synced echo
          }
        }
        if (live('bass', t)) {
          if (s % 2 === 0) bassNote(t, CHORDS[M.chord].root, k % 4 === 0);
          if (s % 4 === 0) heartbeat(t);
        }
        if (live('boss', t) && M.bossPat) {
          const b = M.bossPat[k];
          if (b === 'k') bossKick(t, k === 0 ? 0.026 : 0.019);
          else if (b === 'm') bossMetal(t, 0.018);
        }
        M.step++;
        M.next += SD;
      }
    };

    function tick() {
      M.timer = null;
      const now = ctx.currentTime;
      if (!M.on && now > M.stopAt) return;
      const hidden = typeof document !== 'undefined' && document.hidden;
      if (M.on && M.next < now - 0.05) { // woke up late: skip ahead instead of bursting
        const skip = Math.ceil((now + 0.05 - M.next) / SD);
        M.next += skip * SD; M.step += skip;
      }
      M.schedule(now + (hidden ? 1.3 : 0.3));
      M.timer = setTimeout(tick, hidden ? 250 : 60);
    }

    M.start = function () {
      if (M.on) return;
      const t = ctx.currentTime;
      M.on = true; M.first = true; M.step = 0; M.nextChordStep = 0; M.next = t + 0.12; M.chord = 'i';
      M.updateTargets(t);
      if (!E.offline && !M.timer) tick();
    };
    M.stop = function () {
      if (!M.on) return;
      const t = ctx.currentTime;
      M.on = false; M.stopAt = t + 1;
      M.updateTargets(t);
    };
    M.setPressure = function (p) {
      p = clamp(num(p) ? p : 0, 0, 1);
      if (Math.abs(p - M.pressure) < 0.01) return;
      M.pressure = p;
      M.updateTargets(ctx.currentTime);
    };
    M.setBoss = function (b) {
      b = !!b;
      if (b === M.boss) return;
      M.boss = b;
      if (M.on) M.nextChordStep = Math.min(M.nextChordStep, M.step + 1);
      M.updateTargets(ctx.currentTime);
    };
    return M;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------
  const settings = loadSettings();
  let live = null;
  let speed = 1;
  const want = { music: false, pressure: 0, boss: false };

  function unlock() {
    try {
      if (!live) {
        const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!Ctor) return false;
        let ctx;
        try { ctx = new Ctor({ latencyHint: 'interactive' }); } catch (e) { ctx = new Ctor(); }
        live = makeEngine(ctx, settings, false);
        live.setSpeed(speed);
        live.music.pressure = want.pressure;
        live.music.boss = want.boss;
        if (want.music) live.music.start();
      }
      if (live.ctx.state === 'suspended' && live.ctx.resume) {
        const pr = live.ctx.resume();
        if (pr && pr.catch) pr.catch(function () { /* ignore */ });
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function play(name, opts) {
    try {
      if (!live) return false;
      return enginePlay(live, name, opts);
    } catch (e) {
      return false;
    }
  }

  function setVolume(bus, v) {
    try {
      if (bus !== 'master' && bus !== 'music' && bus !== 'sfx') return;
      settings[bus] = clamp(num(+v) ? +v : 0, 0, 1);
      saveSettings(settings);
      if (live) live.applyVolumes(settings, true);
    } catch (e) { /* ignore */ }
  }
  function getVolume(bus) { return num(settings[bus]) ? settings[bus] : 0; }

  function mute(b) {
    try {
      settings.muted = (b === undefined) ? !settings.muted : !!b;
      saveSettings(settings);
      if (live) live.applyVolumes(settings, true);
    } catch (e) { /* ignore */ }
    return settings.muted;
  }

  function setSpeed(s) {
    try {
      speed = clamp(Math.round(num(+s) ? +s : 1), 1, 3);
      if (live) live.setSpeed(speed);
    } catch (e) { /* ignore */ }
  }

  const music = {
    start: function () { try { want.music = true; if (live) live.music.start(); } catch (e) { /* ignore */ } },
    stop: function () { try { want.music = false; if (live) live.music.stop(); } catch (e) { /* ignore */ } },
    setPressure: function (p) {
      try { want.pressure = clamp(num(+p) ? +p : 0, 0, 1); if (live) live.music.setPressure(want.pressure); } catch (e) { /* ignore */ }
    },
    setBoss: function (b) { try { want.boss = !!b; if (live) live.music.setBoss(want.boss); } catch (e) { /* ignore */ } },
    isPlaying: function () { return !!(live && live.music.on); },
  };

  function handleEvent(ev, payload) {
    const m = EVENT_MAP[ev];
    if (!m) return;
    if (m.music) { try { m.music(music, payload); } catch (e) { /* ignore */ } }
    if (m.sound) {
      const o = optsFromPayload(payload);
      if (m.opts) { try { Object.assign(o, m.opts(payload) || {}); } catch (e) { /* ignore */ } }
      play(m.sound, o);
    }
  }

  let detachPrev = null;
  function attach(game) {
    try {
      if (detachPrev) detachPrev();
      if (!game || typeof game.on !== 'function') return function () {};
      const offs = [];
      Object.keys(EVENT_MAP).forEach(function (ev) {
        const fn = function (payload) { try { handleEvent(ev, payload); } catch (e) { /* ignore */ } };
        let off = null;
        try { off = game.on(ev, fn); } catch (e) { /* ignore */ }
        offs.push(function () {
          try {
            if (typeof off === 'function') off();
            else if (typeof game.off === 'function') game.off(ev, fn);
          } catch (e) { /* ignore */ }
        });
      });
      const detach = function () { offs.forEach(function (f) { f(); }); if (detachPrev === detach) detachPrev = null; };
      detachPrev = detach;
      return detach;
    } catch (e) {
      return function () {};
    }
  }

  // ---- Offline rendering, for the dev bench's level analysis --------------------
  function renderOffline(seconds, setup) {
    const Ctor = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!Ctor) return Promise.reject(new Error('OfflineAudioContext unavailable'));
    const sr = 44100;
    const octx = new Ctor(2, Math.ceil(seconds * sr), sr);
    const E = makeEngine(octx, { master: 1, music: 1, sfx: 1, muted: false }, true);
    const info = setup(E) || {};
    return octx.startRendering().then(function (buffer) { info.buffer = buffer; return info; });
  }
  const debug = {
    SOUND_NAMES: SOUND_NAMES,
    renderSound: function (name, opts, seconds) {
      return renderOffline(seconds || 4.5, function (E) { return { played: enginePlay(E, name, opts || {}) }; });
    },
    // 400 kills + 200 shots in one second, issued per 30 Hz sim frame.
    renderStress: function (gameSpeed, seconds) {
      return renderOffline(seconds || 2.5, function (E) {
        E.setSpeed(gameSpeed || 1);
        const acc = { kill: 0, shot: 0 };
        const types = ['kinetic', 'thermal', 'arc'];
        for (let f = 0; f < 30; f++) {
          const kills = Math.floor(400 * (f + 1) / 30) - Math.floor(400 * f / 30);
          const shots = Math.floor(200 * (f + 1) / 30) - Math.floor(200 * f / 30);
          for (let k = 0; k < shots; k++) {
            if (enginePlay(E, 'shot', { delay: f / 30, x: rnd(-8, 8), damageType: types[k % 3] })) acc.shot++;
          }
          for (let k = 0; k < kills; k++) if (enginePlay(E, 'kill', { delay: f / 30, x: rnd(-8, 8) })) acc.kill++;
        }
        return { accepted: acc, maxVoicesSeen: MAX_VOICES };
      });
    },
    renderMusic: function (pressure, boss, seconds) {
      return renderOffline(seconds || 14, function (E) {
        E.music.pressure = pressure || 0;
        E.music.boss = !!boss;
        E.music.start();
        E.music.schedule(seconds || 14);
        return {};
      });
    },
    voices: function () { return live ? live.voices.map(function (v) { return v.name; }) : []; },
  };

  LO.audio = {
    unlock: unlock,
    play: play,
    setVolume: setVolume,
    getVolume: getVolume,
    mute: mute,
    isMuted: function () { return !!settings.muted; },
    setSpeed: setSpeed,
    attach: attach,
    music: music,
    isUnlocked: function () { return !!live; },
    EVENT_MAP: EVENT_MAP,
    SOUNDS: SOUND_NAMES,
    _debug: debug,
  };
})();


