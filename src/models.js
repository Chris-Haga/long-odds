/* Long Odds - models.js
 * Procedural low-poly geometry kit. three.js r128 core only. No asset files.
 *
 * Every builder returns merged, vertex-coloured, flat-shaded BufferGeometry with two attributes
 * beyond position/normal:
 *   color : vec3, linear vertex colour
 *   fx    : vec4  x = emissive strength (emissive = colour * x)
 *                 y = >0 frosted glass amount, <0 metal amount
 *                 z = 1 if the vertex is multiplied by the per-instance tint (iTint)
 *                 w = pip index (plinth) or facet index (Beacon), 0 otherwise
 * All of them render with LO.models.material(mode) (one shared MeshStandardMaterial per mode),
 * which reads per-instance attributes iTint (vec3) and iFx (vec4: flash, glowMul, pipCount, spare)
 * when drawn as an InstancedMesh. LO.scene.createBatch wires that up for you.
 *
 * Conventions: 1 cell = 1 unit, y up, models face +X (use LO.models.aimAngle(dx, dz) for rotY),
 * unit models stand on a plinth whose top is at y = PLINTH_TOP (baked in).
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};
  const T = THREE;
  const PI = Math.PI, TAU = PI * 2;

  // ------------------------------------------------------------------ style constants
  // Daylight: warm sun, sky-blue fill from above and grass bounce from below. pitchDeg is the camera's
  // tilt from straight down (38: enough to read the cube heights and ramps).
  const STYLE = {
    camera: { fov: 35, pitchDeg: 38, margin: 0.035 },
    key: { color: 0xFFF0D8, intensity: 1.55, dir: [-0.55, 1.0, 0.42] },   // from the camera's side: cliff faces toward the viewer are sunlit
    hemi: { sky: 0xB4D8F5, ground: 0x5E7A3C, intensity: 0.5 },
    rim: { color: 0xDDE8FF, intensity: 0.25, dir: [0.25, 0.42, -1.0] },
    exposure: 0.9,
    envIntensity: 0.35,
    glassRim: 0x8FD8FF,
  };
  const RARITY = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'hidden', 'mythic'];
  const RARITY_COLOR = [0x9AA3B5, 0x5FD38A, 0x4FA3FF, 0xB07CFF, 0xFFB547, 0x7FF5E0, 0xFF6A3D];
  const MYTHIC_COLOR2 = 0xFFD36B;
  const ARMOR_COLOR = { light: null, plated: 0xC27A3E, shielded: 0x5FE3FF };
  const PLINTH_TOP = 0.085;

  const C = {
    brass: 0xC9A063, gun: 0x3B4252, copper: 0x4E8C7A, fGlow: 0xFFDC96, fHot: 0xFFF3D6,
    bark: 0x5A3E2B, moss: 0x6FA05A, bone: 0xE8DCC0, vGlow: 0xB8F26A,
    glass: 0xC8D6F0, mount: 0x2A2F45, lGlowA: 0x7FD8FF, lGlowB: 0xC49BFF,
    hull: 0x1A1C22, hull2: 0x2B2E36, ember: 0xFF5A3C,
    silver: 0xCBD3E1, plinth: 0x1F2535, plinthTop: 0x252C3D, dark: 0x161A24,
  };

  function rarityIndex(r) {
    if (typeof r === 'number') return Math.max(0, Math.min(6, r | 0));
    const i = RARITY.indexOf(String(r).toLowerCase());
    return i < 0 ? 0 : i;
  }
  function lerpHex(a, b, t) {
    const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
    const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
    return (Math.round(ar + (br - ar) * t) << 16) | (Math.round(ag + (bg - ag) * t) << 8) | Math.round(ab + (bb - ab) * t);
  }
  function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function mulberry(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

  // ------------------------------------------------------------------ geometry kit
  const _m = new T.Matrix4(), _m2 = new T.Matrix4(), _q = new T.Quaternion(), _e = new T.Euler();
  const _v = new T.Vector3(), _p = new T.Vector3(), _s = new T.Vector3(), _col = new T.Color();

  /** Accumulates primitives into one non-indexed geometry. */
  class Kit {
    constructor() { this.pos = []; this.col = []; this.fx = []; this.aof = []; this.root = null; this.aoBase = 0; this.ao = true; }
    /** o: { c:hex, p:[x,y,z], r:[rx,ry,rz], s:[sx,sy,sz]|number, g:glow, glass, metal, tint:0|1, pip, noAO } */
    add(geo, o) {
      o = o || {};
      const g = geo.index ? geo.toNonIndexed() : geo;
      const p = o.p || [0, 0, 0], r = o.r || [0, 0, 0];
      const s = o.s === undefined ? [1, 1, 1] : (typeof o.s === 'number' ? [o.s, o.s, o.s] : o.s);
      _e.set(r[0], r[1], r[2], o.order || 'XYZ'); _q.setFromEuler(_e);
      _m.compose(_p.set(p[0], p[1], p[2]), _q, _s.set(s[0], s[1], s[2]));
      if (this.root) _m.premultiply(this.root);
      _col.setHex(o.c === undefined ? 0xffffff : o.c).convertSRGBToLinear();
      const glow = o.g || 0, gm = o.glass ? o.glass : (o.metal ? -o.metal : 0), tint = o.tint ? 1 : 0, pip = o.pip || 0;
      const ao = (o.noAO || glow > 0) ? 0 : 1;
      const pa = g.attributes.position;
      for (let i = 0; i < pa.count; i++) {
        _v.fromBufferAttribute(pa, i).applyMatrix4(_m);
        this.pos.push(_v.x, _v.y, _v.z);
        this.col.push(_col.r, _col.g, _col.b);
        this.fx.push(glow, gm, tint, pip);
        this.aof.push(ao);
      }
      if (g !== geo) g.dispose();
      geo.dispose();
      return this;
    }
    get count() { return this.pos.length / 3; }
    build(opts) {
      opts = opts || {};
      const n = this.pos.length / 3;
      const geo = new T.BufferGeometry();
      const pos = new Float32Array(this.pos), col = new Float32Array(this.col), fx = new Float32Array(this.fx);
      // fake ambient occlusion: darken low vertices, plus subtle per-face value jitter so facets read
      const rnd = mulberry(n * 7919 + 13);
      const aoBase = this.aoBase, aoH = opts.aoHeight || 0.32;
      for (let t = 0; t < n; t += 3) {
        const jit = 1 + (rnd() - 0.5) * 0.07;
        for (let k = 0; k < 3; k++) {
          const i = t + k;
          let f = this.aof[i] ? jit : 1;
          if (this.aof[i] && this.ao) {
            const y = pos[i * 3 + 1] - aoBase;
            const tt = Math.max(0, Math.min(1, y / aoH));
            f *= 0.58 + 0.42 * (tt * tt * (3 - 2 * tt));
          }
          col[i * 3] *= f; col[i * 3 + 1] *= f; col[i * 3 + 2] *= f;
        }
      }
      geo.setAttribute('position', new T.BufferAttribute(pos, 3));
      geo.setAttribute('color', new T.BufferAttribute(col, 3));
      geo.setAttribute('fx', new T.BufferAttribute(fx, 4));
      geo.computeVertexNormals(); // non-indexed => per-face normals => flat shading
      geo.computeBoundingBox(); geo.computeBoundingSphere();
      return geo;
    }
  }

  const G = {
    box: (w, h, d) => new T.BoxGeometry(w, h, d),
    cyl: (rt, rb, h, n) => new T.CylinderGeometry(rt, rb, h, n || 10),
    tube: (rt, rb, h, n) => new T.CylinderGeometry(rt, rb, h, n || 10, 1, true),
    cone: (r, h, n) => new T.ConeGeometry(r, h, n || 8),
    sph: (r, w, h) => new T.SphereGeometry(r, w || 10, h || 7),
    hemi: (r, w, h) => new T.SphereGeometry(r, w || 12, h || 5, 0, TAU, 0, PI / 2),
    ico: (r, d) => new T.IcosahedronGeometry(r, d || 0),
    oct: (r) => new T.OctahedronGeometry(r, 0),
    tet: (r) => new T.TetrahedronGeometry(r, 0),
    dod: (r) => new T.DodecahedronGeometry(r, 0),
    tor: (R, r, rs, ts, arc) => new T.TorusGeometry(R, r, rs || 5, ts || 20, arc || TAU),
    ring: (ri, ro, n) => new T.RingGeometry(ri, ro, n || 32),
    lathe: (pts, n) => new T.LatheGeometry(pts.map((q) => new T.Vector2(q[0], q[1])), n || 12),
    /** flat extrusion of a polygon given as [x,z] pairs, from y=0 up to y=depth */
    ext: (pts, depth, bevel) => {
      const sh = new T.Shape();
      pts.forEach((q, i) => (i ? sh.lineTo(q[0], -q[1]) : sh.moveTo(q[0], -q[1])));
      const g = new T.ExtrudeGeometry(sh, { depth: depth, bevelEnabled: !!bevel, bevelThickness: bevel || 0, bevelSize: bevel || 0, bevelSegments: 1, curveSegments: 3 });
      g.rotateX(-PI / 2);
      return g;
    },
  };
  const regPoly = (n, rx, rz, rot) => { const a = []; for (let i = 0; i < n; i++) { const t = rot + i / n * TAU; a.push([Math.cos(t) * rx, Math.sin(t) * (rz === undefined ? rx : rz)]); } return a; };
  const AX = { x: [0, 0, -PI / 2], z: [PI / 2, 0, 0] }; // rotate a +Y primitive to lie along X or Z
  const HORIZ = [PI / 2, 0, 0]; // torus/ring flat on the ground
  const AROUND_X = [0, PI / 2, 0]; // torus encircling the X axis

  // ------------------------------------------------------------------ materials
  const shared = {
    uAlphaOpaque: { value: 0 },
    uTime: { value: 0 },
    uLevel: { value: 0 },
    uGlassRim: { value: new T.Color(STYLE.glassRim).convertSRGBToLinear() },
  };
  const matCache = {};
  /** mode: 'solid' (default) | 'pips' (plinth: hides pips above iFx.z) | 'facets' (Beacon: lights facets <= LO.models.shared.uLevel) */
  function material(mode) {
    mode = mode || 'solid';
    if (matCache[mode]) return matCache[mode];
    const m = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.12, envMapIntensity: STYLE.envIntensity });
    m.onBeforeCompile = function (sh) {
      sh.uniforms.uAlphaOpaque = shared.uAlphaOpaque;
      sh.uniforms.uLevel = shared.uLevel;
      sh.uniforms.uGlassRim = shared.uGlassRim;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>
attribute vec4 fx;
#ifdef USE_INSTANCING
attribute vec3 iTint;
attribute vec4 iFx;
#endif
uniform float uLevel;
varying float vGlow; varying float vGlass; varying float vFlash;`)
        .replace('#include <color_vertex>', `#include <color_vertex>
vec3 _tint = vec3(1.0); vec4 _ifx = vec4(0.0, 1.0, 7.0, 0.0);
#ifdef USE_INSTANCING
_tint = iTint; _ifx = iFx;
#endif
vColor.rgb *= mix(vec3(1.0), _tint, fx.z);
vGlow = fx.x * _ifx.y; vGlass = fx.y; vFlash = _ifx.x;
${mode === 'facets' ? 'if (fx.w > 0.5) { float _lit = step(fx.w, uLevel + 0.5); vGlow = mix(0.0, vGlow, _lit); vGlass = mix(1.0, 0.35, _lit); }' : ''}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
${mode === 'pips' ? 'if (fx.w > 0.5 && fx.w > _ifx.z + 0.5) transformed *= 0.0;' : ''}`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
uniform float uAlphaOpaque; uniform vec3 uGlassRim;
varying float vGlow; varying float vGlass; varying float vFlash;`)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
float _gl = clamp(vGlass, 0.0, 1.0); float _mt = clamp(-vGlass, 0.0, 1.0);
roughnessFactor = mix(roughnessFactor, 0.16, _gl); roughnessFactor = mix(roughnessFactor, 0.36, _mt);
diffuseColor.rgb *= mix(1.0, 0.42, _gl);`)
        .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
metalnessFactor = mix(metalnessFactor, 0.0, _gl); metalnessFactor = mix(metalnessFactor, 0.72, _mt);`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
totalEmissiveRadiance += vColor.rgb * vGlow;
float _fr = 1.0 - abs(dot(normal, normalize(vViewPosition)));
totalEmissiveRadiance += _gl * mix(vColor.rgb, ${mode === 'facets' ? 'vColor.rgb' : 'uGlassRim'}, 0.6) * (0.05 + 1.05 * _fr * _fr * _fr);
totalEmissiveRadiance += vec3(1.0, 0.96, 0.9) * vFlash * 1.8;`)
        .replace('#include <tonemapping_fragment>', `gl_FragColor.a = uAlphaOpaque > 0.5 ? 1.0 : clamp(vGlow * 0.75 + vFlash + _gl * 0.1, 0.0, 1.0);
#include <tonemapping_fragment>`);
    };
    m.customProgramCacheKey = () => 'lo-kit-' + mode;
    matCache[mode] = m;
    return m;
  }

  /**
   * One-draw-call version of a model with spinners: the spinner geometries are merged into the main
   * geometry (attribute `spin` = 1..4 marks spinner vertices) and rotated in the vertex shader.
   * Returns { geometry, material, depthMaterial }; cached on the model. Per-instance phase = iFx.w.
   * Uses LO.models.shared.uTime (the scene advances it).
   */
  function spinVersion(model) {
    if (model._spin) return model._spin;
    const sp = model.spinners || [];
    if (!sp.length) { model._spin = { geometry: model.geometry, material: material('solid'), depthMaterial: null }; return model._spin; }
    const parts = [model.geometry].concat(sp.map((s) => s.geometry));
    let n = 0; parts.forEach((g) => (n += g.attributes.position.count));
    const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3), fx = new Float32Array(n * 4), spin = new Float32Array(n);
    let o = 0;
    parts.forEach((g, gi) => {
      const c = g.attributes.position.count, off = gi ? sp[gi - 1].offset : [0, 0, 0];
      for (let i = 0; i < c; i++) {
        pos[(o + i) * 3] = g.attributes.position.getX(i) + off[0]; pos[(o + i) * 3 + 1] = g.attributes.position.getY(i) + off[1]; pos[(o + i) * 3 + 2] = g.attributes.position.getZ(i) + off[2];
        spin[o + i] = gi;
      }
      nor.set(g.attributes.normal.array, o * 3); col.set(g.attributes.color.array, o * 3); fx.set(g.attributes.fx.array, o * 4);
      o += c;
    });
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.BufferAttribute(pos, 3)); geo.setAttribute('normal', new T.BufferAttribute(nor, 3));
    geo.setAttribute('color', new T.BufferAttribute(col, 3)); geo.setAttribute('fx', new T.BufferAttribute(fx, 4)); geo.setAttribute('spin', new T.BufferAttribute(spin, 1));
    geo.computeBoundingSphere();
    const P = [], A = [];
    for (let i = 0; i < 4; i++) { const s = sp[i]; P.push(s ? new T.Vector3().fromArray(s.offset) : new T.Vector3()); A.push(s ? new T.Vector4(s.axis[0], s.axis[1], s.axis[2], s.speed) : new T.Vector4(0, 1, 0, 0)); }
    const m = material('solid').clone();
    m.onBeforeCompile = function (sh) {
      matCache.solid.onBeforeCompile.call(this, sh);
      sh.uniforms.uSpP = { value: P }; sh.uniforms.uSpA = { value: A }; sh.uniforms.uTime = shared.uTime;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>
attribute float spin; uniform vec3 uSpP[4]; uniform vec4 uSpA[4]; uniform float uTime;
vec3 lo_rot(vec3 v, vec3 a, float g){ float c = cos(g), s = sin(g); return v * c + cross(a, v) * s + a * dot(a, v) * (1.0 - c); }`)
        .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>
vec4 _SA = vec4(0.0); vec3 _SP = vec3(0.0);
if (spin > 0.5) {
  if (spin < 1.5) { _SA = uSpA[0]; _SP = uSpP[0]; } else if (spin < 2.5) { _SA = uSpA[1]; _SP = uSpP[1]; } else if (spin < 3.5) { _SA = uSpA[2]; _SP = uSpP[2]; } else { _SA = uSpA[3]; _SP = uSpP[3]; }
}
float _sph = 0.0;
#ifdef USE_INSTANCING
_sph = iFx.w;
#endif
float _sang = uTime * _SA.w + _sph * 6.2831853;
if (spin > 0.5) objectNormal = lo_rot(objectNormal, _SA.xyz, _sang);`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
if (spin > 0.5) transformed = lo_rot(transformed - _SP, _SA.xyz, _sang) + _SP;`);
    };
    m.customProgramCacheKey = () => 'lo-kit-spin';
    model._spin = { geometry: geo, material: m, depthMaterial: spinDepthMaterial() };
    return model._spin;
  }
  let spinDepth = null;
  function spinDepthMaterial() {
    if (spinDepth) return spinDepth;
    spinDepth = new T.MeshDepthMaterial({ depthPacking: T.RGBADepthPacking });
    spinDepth.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute float spin;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nif (spin > 0.5) transformed = vec3(0.0);');
    };
    spinDepth.customProgramCacheKey = () => 'lo-depth-spin';
    return spinDepth;
  }

  /** Additive, unlit material for kit geometry (projectiles, rims, shells). iFx.x = alpha. */
  const addCache = {};
  function additiveMaterial(opts) {
    opts = opts || {};
    const key = (opts.fresnel ? 'f' : 'n') + (opts.intensity || 1);
    if (addCache[key]) return addCache[key];
    const m = new T.ShaderMaterial({
      uniforms: { uIntensity: { value: opts.intensity || 1 } },
      vertexColors: true,
      vertexShader: `
        #ifdef USE_INSTANCING
        attribute vec3 iTint; attribute vec4 iFx;
        #endif
        varying vec3 vC; varying float vA; varying float vF;
        void main(){
          vec3 tint = vec3(1.0); vec4 ifx = vec4(1.0, 1.0, 0.0, 0.0);
          #ifdef USE_INSTANCING
          tint = iTint; ifx = iFx;
          #endif
          vC = color * tint; vA = ifx.x;
          vec4 mv = vec4(position, 1.0);
          vec3 n = normal;
          #ifdef USE_INSTANCING
          mv = instanceMatrix * mv; n = mat3(instanceMatrix) * n;
          #endif
          mv = modelViewMatrix * mv;
          vec3 vn = normalize(normalMatrix * n);
          vF = 1.0 - abs(dot(vn, normalize(-mv.xyz)));
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform float uIntensity; varying vec3 vC; varying float vA; varying float vF;
        void main(){
          float f = ${opts.fresnel ? '0.12 + 1.4 * vF * vF' : '1.0'};
          gl_FragColor = vec4(vC * uIntensity * f * vA, clamp(vA * f, 0.0, 1.0));
        }`,
      transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide,
    });
    addCache[key] = m;
    return m;
  }

  // GLSL used by the scene composite and the icon renderer: ACES filmic (same fit as three r128) + sRGB.
  const toneMapGLSL = `
    vec3 lo_RRTAndODTFit(vec3 v){ vec3 a = v*(v+0.0245786)-0.000090537; vec3 b = v*(0.983729*v+0.4329510)+0.238081; return a/b; }
    vec3 lo_aces(vec3 c, float exposure){
      const mat3 I = mat3(vec3(0.59719,0.07600,0.02840), vec3(0.35458,0.90834,0.13383), vec3(0.04823,0.01566,0.83777));
      const mat3 O = mat3(vec3(1.60475,-0.10208,-0.00327), vec3(-0.53108,1.10813,-0.07276), vec3(-0.07367,-0.00605,1.07602));
      c *= exposure / 0.6; c = I * c; c = lo_RRTAndODTFit(c); c = O * c; return clamp(c, 0.0, 1.0);
    }
    vec3 lo_srgb(vec3 c){ return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0/2.4)) - 0.055, step(vec3(0.0031308), c)); }
  `;

  // ------------------------------------------------------------------ unit build context
  const FACTION_OF = (id) => id.split('.')[0];
  function makeCtx(arch, look, ri, hero) {
    const v = Math.max(0, Math.min(2, (look.variant | 0)));
    const faction = FACTION_OF(arch);
    const rr = Math.min(ri, 4);
    const scale = hero ? (ri === 6 ? 1.22 : 1.16) : [0.98, 1.03, 1.09, 1.15, 1.2][rr];
    const sy = hero ? 1 : (ri === 4 ? 1.14 : 1);
    const k = new Kit();
    k.root = new T.Matrix4().compose(new T.Vector3(0, PLINTH_TOP, 0), new T.Quaternion(), new T.Vector3(scale, scale * sy, scale));
    k.aoBase = PLINTH_TOP;
    const glow = hero ? (ri === 6 ? 2.0 : 1.75) : [0.75, 0.95, 1.15, 1.35, 1.6][rr];
    const pal = {};
    if (faction === 'foundry') Object.assign(pal, { main: C.brass, dark: C.gun, sec: C.copper, glow: lerpHex(C.fGlow, C.fHot, rr / 4) });
    if (faction === 'verdant') Object.assign(pal, { main: C.bark, sec: C.moss, bone: C.bone, glow: C.vGlow });
    if (faction === 'lumen') Object.assign(pal, { main: lerpHex(C.glass, C.lGlowA, 0.22), dark: C.mount, sec: 0xD9D0F7, glow: lerpHex(C.lGlowA, C.lGlowB, hero ? 0.55 : rr / 4.5) });
    if (look.tint !== undefined && look.tint !== null) pal.sec = faction === 'lumen' ? lerpHex(C.glass, look.tint, 0.55) : look.tint;
    const ctx = {
      k, v, r: rr, ri, hero, faction, pal, glow, scale, sy,
      rng: mulberry(hashStr(arch + '|' + v)),
      spinners: [], muzzle: [0.3, 0.3, 0], movers: hero || ri >= 2,
      V: (a, b, c) => (v === 0 ? a : v === 1 ? b : c),
      rarityColor: RARITY_COLOR[ri],
      /** trim colour: rarity-coloured emissive at Epic+, plain otherwise */
      trim: (base) => (rr >= 3 || hero ? { c: RARITY_COLOR[ri], g: 1.1 } : { c: base, g: 0 }),
      /** the archetype's moving part: a spinner at Rare+ (and heroes), baked static below Rare */
      mover(pivot, axis, speed, fn, force) {
        if (ctx.movers || force) {
          const sk = new Kit();
          sk.root = new T.Matrix4().makeScale(scale, scale * sy, scale);
          sk.aoBase = -10; sk.ao = false;
          fn(sk);
          if (!sk.count) return;
          const off = new T.Vector3(pivot[0], pivot[1], pivot[2]).applyMatrix4(k.root);
          const ax = new T.Vector3(axis[0], axis[1], axis[2]).normalize();
          ctx.spinners.push({ geometry: sk.build(), axis: [ax.x, ax.y, ax.z], speed, offset: [off.x, off.y, off.z] });
        } else {
          const saved = k.root;
          k.root = saved.clone().multiply(_m2.makeTranslation(pivot[0], pivot[1], pivot[2]));
          fn(k);
          k.root = saved;
        }
      },
    };
    return ctx;
  }

  // rivets along a line
  function rivets(ctx, a, b, n, y, c) {
    for (let i = 0; i < n; i++) {
      const t = n === 1 ? 0.5 : i / (n - 1);
      ctx.k.add(G.cyl(0.018, 0.018, 0.02, 6), { c: c || C.brass, p: [a[0] + (b[0] - a[0]) * t, y, a[1] + (b[1] - a[1]) * t], metal: 1 });
    }
  }
  // a tread block running along X at side z
  function tread(ctx, len, z, h, w) {
    const k = ctx.k; w = w || 0.13; h = h || 0.12;
    k.add(G.box(len, h, w), { c: C.gun, p: [0, h / 2, z] });
    k.add(G.cyl(h / 2, h / 2, w * 1.02, 8), { c: 0x2A303D, p: [len / 2, h / 2, z], r: AX.z });
    k.add(G.cyl(h / 2, h / 2, w * 1.02, 8), { c: 0x2A303D, p: [-len / 2, h / 2, z], r: AX.z });
    const n = Math.round(len / 0.07);
    for (let i = 0; i < n; i++) k.add(G.box(0.025, 0.02, w * 1.06), { c: 0x232833, p: [-len / 2 + (i + 0.5) * len / n, h + 0.005, z] });
  }
  function barrel(ctx, x0, len, y, z, r, opts) {
    opts = opts || {};
    const k = ctx.k;
    k.add(G.cyl(r * 0.92, r, len, 8), { c: opts.c || C.gun, p: [x0 + len / 2, y, z], r: AX.x, metal: 0.6 });
    k.add(G.cyl(r * 1.35, r * 1.35, len * 0.12, 8), { c: ctx.pal.main, p: [x0 + len * 0.94, y, z], r: AX.x, metal: 1 });
    if (opts.muzzle !== false) k.add(G.cyl(r * 0.7, r * 0.7, 0.012, 8), { c: ctx.pal.glow, g: ctx.glow, p: [x0 + len + 0.004, y, z], r: AX.x });
  }

  // ------------------------------------------------------------------ archetypes
  const ARCH = {};
  const CATALOG = [];
  function arch(id, meta, fn) { ARCH[id] = fn; CATALOG.push(Object.assign({ id, faction: FACTION_OF(id) }, meta)); }

  // orientation helpers
  const _qa = new T.Quaternion(), _d = new T.Vector3(), _eo = new T.Euler();
  const Y_UP = new T.Vector3(0, 1, 0), Z_AX = new T.Vector3(0, 0, 1);
  function eulerFromTo(from, dir) { _d.set(dir[0], dir[1], dir[2]).normalize(); _qa.setFromUnitVectors(from, _d); _eo.setFromQuaternion(_qa, 'XYZ'); return [_eo.x, _eo.y, _eo.z]; }
  /** cylinder strut between points a and b */
  function strut(k, a, b, th, o) {
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const len = Math.hypot(dx, dy, dz);
    k.add(o && o.box ? G.box(th * 2, len, th * 2) : G.cyl(th, th * 1.1, len, 6), Object.assign({ p: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], r: eulerFromTo(Y_UP, [dx, dy, dz]) }, o));
  }
  /** Euler that turns a torus (axis Z) so its axis points along n */
  const ringNormal = (n) => eulerFromTo(Z_AX, n);
  const dirA = (a, d) => [Math.cos(a) * d, -Math.sin(a) * d]; // [x,z] at angle a (rotY convention)
  function mound(ctx, r, h, c) { ctx.k.add(G.hemi(r, 10, 4), { c: c || ctx.pal.main, s: [1, h / r, 1] }); }
  function lumenMount(ctx, r, n, h) {
    const k = ctx.k;
    k.add(G.cyl(r * 0.82, r, h || 0.07, n || 6), { c: ctx.pal.dark, p: [0, (h || 0.07) / 2, 0], metal: 0.5 });
    k.add(G.tor(r * 0.8, 0.012, 3, (n || 6) * 2), Object.assign({ p: [0, (h || 0.07) + 0.002, 0], r: HORIZ }, ctx.r >= 3 || ctx.hero ? ctx.trim(0) : { c: ctx.pal.glow, g: ctx.glow * 0.5 }));
  }

  // =========================== FOUNDRY: brass, gunmetal, copper; boxes, barrels, treads, rivets
  arch('foundry.plinker', { rarity: 0, band: ['common', 'uncommon'], name: 'Rivet Pup', desc: 'Small tread tank, one short barrel: a square with a single stick.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    const L = V(0.46, 0.5, 0.4), W = V(0.19, 0.19, 0.23);
    tread(ctx, L, W, 0.11); tread(ctx, L, -W, 0.11);
    k.add(G.box(L * 0.88, 0.11, W * 1.55), { c: pal.main, p: [0, 0.155, 0], metal: 1 });
    k.add(G.box(L * 0.62, 0.02, W * 1.1), { c: pal.dark, p: [-0.03, 0.218, 0] });
    for (const s of [-1, 1]) k.add(G.box(L * 0.66, 0.022, 0.018), Object.assign({ p: [-0.03, 0.222, s * W * 0.6] }, ctx.trim(pal.dark)));
    rivets(ctx, [-L * 0.4, W * 0.7], [L * 0.4, W * 0.7], 4, 0.215);
    rivets(ctx, [-L * 0.4, -W * 0.7], [L * 0.4, -W * 0.7], 4, 0.215);
    const ty = 0.27, bl = V(0.32, 0.42, 0.24);
    k.add(G.cyl(0.12, 0.14, 0.09, V(8, 6, 10)), { c: pal.dark, p: [0.02, ty, 0], metal: 0.4 });
    k.add(G.cyl(0.075, 0.1, 0.05, 8), { c: pal.main, p: [0.0, ty + 0.065, 0], metal: 1 });
    barrel(ctx, 0.1, bl, ty, 0, V(0.034, 0.03, 0.046));
    if (ctx.v === 1) k.add(G.box(0.1, 0.045, 0.045), { c: pal.sec, p: [0.05, ty + 0.085, 0.06] });
    if (ctx.v === 2) k.add(G.cyl(0.006, 0.006, 0.22, 4), { c: pal.dark, p: [-0.15, 0.32, -0.12] });
    if (r >= 1) k.add(G.cyl(0.055, 0.055, 0.08, 10), { c: pal.sec, p: [-0.12, ty + 0.01, V(0.13, -0.13, 0.15)], r: AX.z, metal: 0.4 });
    ctx.mover([-0.13, ty + 0.05, 0], [0, 1, 0], 2.4, (s) => {
      s.add(G.cyl(0.012, 0.012, 0.07, 5), { c: pal.dark, p: [0, 0.035, 0] });
      s.add(G.cyl(0.075, 0.02, 0.025, 8), { c: pal.main, p: [0, 0.085, 0], r: [0, 0, 0.9], metal: 1 });
      s.add(G.sph(0.016, 6, 4), { c: pal.glow, g: ctx.glow, p: [0.03, 0.105, 0] });
    });
    ctx.muzzle = [0.1 + bl, ty, 0];
  });

  arch('foundry.twin', { rarity: 1, band: ['uncommon', 'rare'], name: 'Coil Hound', desc: 'Round turret with two parallel coil-wrapped barrels: a disc with twin lines.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    const n = V(10, 8, 12);
    k.add(G.cyl(0.32, 0.35, 0.08, n), { c: pal.dark, p: [0, 0.04, 0], metal: 0.3 });
    k.add(G.cyl(0.27, 0.3, 0.09, n), { c: pal.main, p: [0, 0.125, 0], metal: 1 });
    k.add(G.tor(0.31, 0.014, 3, n * 2), Object.assign({ p: [0, 0.085, 0], r: HORIZ }, ctx.trim(pal.sec)));
    for (let i = 0; i < 6; i++) { const a = i / 6 * TAU, d = dirA(a, 0.24); k.add(G.cyl(0.018, 0.018, 0.02, 6), { c: pal.dark, p: [d[0], 0.175, d[1]] }); }
    const ty = 0.25, sep = V(0.075, 0.09, 0.065), len = V(0.42, 0.36, 0.5);
    k.add(G.box(0.27, 0.11, 0.27), { c: pal.dark, p: [0, ty - 0.02, 0], metal: 0.3 });
    k.add(G.box(0.2, 0.035, 0.22), { c: pal.main, p: [-0.02, ty + 0.05, 0], metal: 1 });
    for (const z of [-sep, sep]) {
      barrel(ctx, 0.12, len, ty, z, 0.03);
      const nc = r >= 2 ? 3 : 2;
      for (let i = 0; i < nc; i++) k.add(G.tor(0.046, 0.013, 4, 10), i === 0 ? { c: pal.glow, g: ctx.glow * 0.7, p: [0.19 + i * 0.075, ty, z], r: AROUND_X } : { c: pal.sec, p: [0.19 + i * 0.075, ty, z], r: AROUND_X, metal: 0.5 });
    }
    if (r >= 1) k.add(G.box(0.12, 0.08, V(0.2, 0.16, 0.24)), { c: pal.sec, p: [-0.2, ty, 0], metal: 0.5 });
    ctx.mover([-0.2, ty + 0.05, 0], [0, 1, 0], 6, (s) => {
      s.add(G.cyl(0.025, 0.025, 0.03, 6), { c: pal.main, metal: 1 });
      for (let i = 0; i < 3; i++) { const a = i / 3 * TAU, d = dirA(a, 0.065); s.add(G.box(0.12, 0.012, 0.035), { c: pal.main, p: [d[0], 0, d[1]], r: [0, a, 0], metal: 1 }); }
    });
    ctx.muzzle = [0.12 + len, ty, 0];
  });

  arch('foundry.mortar', { rarity: 2, band: ['rare', 'epic'], name: 'Mortar', desc: 'Squat wide-bore mortar on a hex hull with four corner pads: an open circle inside an X.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    for (let i = 0; i < 4; i++) {
      const a = PI / 4 + i * PI / 2, d = dirA(a, 0.31), d2 = dirA(a, 0.36);
      k.add(G.box(0.17, 0.07, 0.13), { c: pal.dark, p: [d[0], 0.035, d[1]], r: [0, a, 0], metal: 0.3 });
      k.add(G.cyl(0.025, 0.025, 0.02, 6), { c: pal.main, p: [d2[0], 0.075, d2[1]], metal: 1 });
    }
    k.add(G.cyl(0.26, 0.3, 0.14, V(6, 8, 6)), { c: pal.main, p: [0, 0.1, 0], metal: 1 });
    k.add(G.tor(0.27, 0.016, 3, 12), Object.assign({ p: [0, 0.17, 0], r: HORIZ }, ctx.trim(pal.dark)));
    const t = V(0.32, 0.22, 0.42), tl = V(0.34, 0.3, 0.3), tr = V(0.16, 0.18, 0.13);
    const ax = [Math.sin(t), Math.cos(t)], base = 0.17;
    k.add(G.cyl(tr, tr * 1.1, tl, 12), { c: pal.dark, p: [ax[0] * tl / 2, base + ax[1] * tl / 2, 0], r: [0, 0, -t], metal: 0.5 });
    for (const f of [0.35, 0.8]) k.add(G.tor(tr * 1.08, 0.02, 4, 12), { c: pal.main, p: [ax[0] * tl * f, base + ax[1] * tl * f, 0], r: [PI / 2, 0, -t], order: 'ZYX', metal: 1 });
    k.add(G.tor(tr * 0.95, 0.018, 4, 14), { c: pal.glow, g: ctx.glow, p: [ax[0] * tl, base + ax[1] * tl, 0], r: [PI / 2, 0, -t], order: 'ZYX' });
    k.add(G.cyl(tr * 0.85, tr * 0.85, 0.01, 12), { c: 0x120C08, p: [ax[0] * (tl - 0.02), base + ax[1] * (tl - 0.02), 0], r: [0, 0, -t] });
    k.add(G.box(0.08, 0.16, 0.12), { c: pal.sec, p: [-0.16, 0.24, 0], metal: 0.4 });
    if (r >= 1) for (let i = 0; i < 3; i++) {
      const z = (i - 1) * 0.07;
      k.add(G.cyl(0.025, 0.025, 0.12, 6), { c: pal.main, p: [-0.27, 0.23, z], metal: 1 });
      k.add(G.cone(0.025, 0.04, 6), { c: pal.glow, g: ctx.glow * 0.5, p: [-0.27, 0.31, z] });
    }
    ctx.mover([0, 0.2, 0], [0, 1, 0], 0.9, (s) => {
      s.add(G.tor(0.33, 0.016, 3, 20), { c: pal.dark, r: HORIZ, metal: 0.4 });
      for (let i = 0; i < 6; i++) { const d = dirA(i / 6 * TAU, 0.33); s.add(G.cyl(0.028, 0.028, 0.06, 6), { c: pal.main, p: [d[0], 0.02, d[1]], metal: 1 }); s.add(G.sph(0.016, 5, 3), { c: pal.glow, g: ctx.glow * 0.6, p: [d[0], 0.055, d[1]] }); }
    });
    ctx.muzzle = [ax[0] * tl, base + ax[1] * tl, 0];
  });

  arch('foundry.gatling', { rarity: 2, band: ['rare', 'epic'], name: 'Rotary', desc: 'Long chassis with a six-barrel rotary drum and an offset ammo box: a long bar with a side block.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    const side = V(1, 1, -1);
    tread(ctx, 0.54, 0.17, 0.1, 0.11); tread(ctx, 0.54, -0.17, 0.1, 0.11);
    k.add(G.box(0.56, 0.08, 0.26), { c: pal.dark, p: [0, 0.13, 0], metal: 0.3 });
    k.add(G.box(0.3, 0.1, 0.22), { c: pal.main, p: [-0.06, 0.22, 0], metal: 1 });
    k.add(G.box(0.24, 0.02, 0.16), { c: pal.dark, p: [-0.07, 0.276, 0] });
    for (const s of [-1, 1]) k.add(G.box(0.26, 0.022, 0.016), Object.assign({ p: [-0.07, 0.28, s * 0.095] }, ctx.trim(pal.sec)));
    k.add(G.box(0.16, 0.14, 0.12), { c: pal.sec, p: [-0.1, 0.25, -0.2 * side], metal: 0.5 });
    for (let i = 0; i < 4; i++) k.add(G.box(0.03, 0.02, 0.05), { c: pal.main, p: [-0.04 + i * 0.045, 0.31 - i * 0.012, -0.12 * side + i * 0.02 * side], metal: 1 });
    if (r >= 1) for (const z of [-0.06, 0.06]) { k.add(G.cyl(0.025, 0.03, 0.14, 6), { c: pal.dark, p: [-0.24, 0.3, z] }); k.add(G.cyl(0.02, 0.02, 0.01, 6), { c: pal.glow, g: ctx.glow * 0.6, p: [-0.24, 0.375, z] }); }
    const bl = V(0.42, 0.5, 0.36);
    k.add(G.cyl(0.085, 0.085, 0.07, 8), { c: pal.dark, p: [0.12, 0.24, 0], r: AX.x });
    ctx.mover([0.12, 0.24, 0], [1, 0, 0], 12, (s) => {
      for (let i = 0; i < 6; i++) { const a = i / 6 * TAU; s.add(G.cyl(0.022, 0.022, bl, 6), { c: pal.dark, p: [bl / 2 + 0.04, Math.cos(a) * 0.058, Math.sin(a) * 0.058], r: AX.x, metal: 0.6 }); }
      s.add(G.cyl(0.085, 0.085, 0.03, 8), { c: pal.main, p: [bl * 0.55, 0, 0], r: AX.x, metal: 1 });
      s.add(G.cyl(0.08, 0.08, 0.025, 8), { c: pal.main, p: [bl + 0.02, 0, 0], r: AX.x, metal: 1 });
      s.add(G.tor(0.058, 0.012, 3, 12), { c: pal.glow, g: ctx.glow, p: [bl + 0.035, 0, 0], r: AROUND_X });
    });
    ctx.muzzle = [0.16 + bl, 0.24, 0];
  });

  arch('foundry.anvil', { rarity: 3, band: ['epic', 'legendary'], name: 'Anvil', desc: 'Support forge: an anvil on a column with four vent arms. Plus-shaped (v1 X-shaped) outline, made for aura units.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    const rot = V(0, PI / 4, 0), armL = V(0.36, 0.36, 0.42);
    for (let i = 0; i < 4; i++) {
      const a = rot + i * PI / 2, d = dirA(a, armL / 2 + 0.03), e = dirA(a, armL + 0.02);
      k.add(G.box(armL, 0.07, 0.11), { c: pal.dark, p: [d[0], 0.05, d[1]], r: [0, a, 0], metal: 0.3 });
      k.add(G.cyl(0.06, 0.075, 0.11, 6), { c: pal.main, p: [e[0], 0.08, e[1]], metal: 1 });
      k.add(G.box(0.07, 0.015, 0.045), { c: pal.glow, g: ctx.glow, p: [e[0], 0.14, e[1]], r: [0, a, 0] });
      if (ctx.v === 2) { const f = dirA(a + 0.35, armL * 0.9), g2 = dirA(a - 0.35, armL * 0.9); k.add(G.cyl(0.03, 0.03, 0.06, 5), { c: pal.sec, p: [f[0], 0.06, f[1]] }); k.add(G.cyl(0.03, 0.03, 0.06, 5), { c: pal.sec, p: [g2[0], 0.06, g2[1]] }); }
    }
    k.add(G.box(0.22, 0.22, 0.2), { c: pal.dark, p: [0, 0.17, 0], metal: 0.3 });
    k.add(G.box(0.25, 0.02, 0.23), Object.assign({ p: [0, 0.075, 0] }, ctx.trim(pal.sec)));
    k.add(G.box(0.44, 0.08, 0.2), { c: pal.main, p: [0, 0.32, 0], metal: 1 });
    k.add(G.box(0.3, 0.04, 0.16), { c: pal.main, p: [0, 0.27, 0], metal: 1 });
    k.add(G.cone(0.075, 0.18, 6), { c: pal.main, p: [0.3, 0.32, 0], r: AX.x, metal: 1 });
    k.add(G.box(0.3, 0.012, 0.14), { c: pal.glow, g: ctx.glow * 0.8, p: [-0.02, 0.362, 0] });
    if (r >= 1) {
      k.add(G.cyl(0.03, 0.03, 0.2, 6), { c: pal.sec, p: [-0.16, 0.42, 0], metal: 0.5 });
      k.add(G.box(0.16, 0.08, 0.09), { c: pal.dark, p: [-0.1, 0.52, 0] });
      k.add(G.box(0.012, 0.06, 0.07), { c: pal.glow, g: ctx.glow, p: [-0.017, 0.52, 0] });
    }
    ctx.mover([0, 0.2, 0], [0, 1, 0], 1.1, (s) => {
      s.add(G.tor(0.17, 0.02, 4, 16), { c: pal.main, r: HORIZ, metal: 1 });
      for (let i = 0; i < 10; i++) { const a = i / 10 * TAU, d = dirA(a, 0.195); s.add(G.box(0.04, 0.03, 0.03), { c: pal.main, p: [d[0], 0, d[1]], r: [0, a, 0], metal: 1 }); }
    });
    ctx.muzzle = [0.3, 0.4, 0];
  });

  arch('foundry.rail', { rarity: 4, band: ['legendary', 'epic'], name: 'Railwright', desc: 'Long twin-rail accelerator with copper coil rings and a glowing channel: a long double line with bands.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    k.add(G.cyl(0.29, 0.33, 0.08, 8), { c: pal.dark, p: [0, 0.04, 0], metal: 0.3 });
    k.add(G.cyl(0.22, 0.25, 0.06, 8), { c: pal.main, p: [0, 0.11, 0], metal: 1 });
    k.add(G.tor(0.3, 0.014, 3, 16), Object.assign({ p: [0, 0.082, 0], r: HORIZ }, ctx.trim(pal.sec)));
    k.add(G.box(0.26, 0.12, 0.24), { c: pal.dark, p: [-0.06, 0.2, 0], metal: 0.3 });
    const L = V(0.8, 0.9, 0.7), z = V(0.075, 0.09, 0.065), x0 = -0.28, y = 0.3;
    for (const s of [-1, 1]) k.add(G.box(L, 0.05, 0.045), { c: pal.main, p: [x0 + L / 2, y, z * s], metal: 1 });
    k.add(G.box(L * 0.8, 0.012, z * 1.1), { c: pal.glow, g: ctx.glow * 0.9, p: [x0 + L * 0.55, y - 0.005, 0] });
    k.add(G.box(L * 0.85, 0.02, z * 2.2), { c: pal.dark, p: [x0 + L * 0.5, y - 0.03, 0] });
    const nc = V(3, 4, 3);
    for (let i = 0; i < nc; i++) k.add(G.tor(z + 0.06, 0.022, 4, 12), Object.assign({ p: [x0 + 0.25 + i * (L - 0.32) / nc, y, 0], r: AROUND_X, metal: 0.6 }, r >= 3 && i === nc - 1 ? ctx.trim(0) : { c: pal.sec }));
    k.add(G.cyl(0.065, 0.065, 0.16, 8), { c: pal.glow, g: ctx.glow * 0.7, p: [-0.24, 0.27, 0] });
    k.add(G.cyl(0.075, 0.075, 0.03, 8), { c: pal.main, p: [-0.24, 0.36, 0], metal: 1 });
    if (r >= 1) for (const s of [-1, 1]) k.add(G.box(0.14, 0.1, 0.05), { c: pal.sec, p: [-0.06, 0.24, 0.15 * s], metal: 0.5 });
    ctx.mover([-0.24, 0.39, 0], [0, 1, 0], 3, (s) => {
      for (let i = 0; i < 3; i++) { const a = i / 3 * TAU, d = dirA(a, 0.07); s.add(G.box(0.1, 0.02, 0.02), { c: pal.main, p: [d[0], 0.01, d[1]], r: [0, a, 0], metal: 1 }); s.add(G.sph(0.014, 5, 3), { c: pal.glow, g: ctx.glow, p: [d[0] * 1.8, 0.02, d[1] * 1.8] }); }
    });
    ctx.muzzle = [x0 + L, y, 0];
  });

  arch('foundry.hammer', { rarity: 1, band: ['uncommon', 'rare'], name: 'Flak Fan', desc: 'Wedge mantlet firing a spread of short barrels: a fan or trapezoid outline.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    tread(ctx, 0.42, 0.22, 0.1, 0.11); tread(ctx, 0.42, -0.22, 0.1, 0.11);
    k.add(G.ext([[-0.16, -0.17], [0.12, -0.25], [0.12, 0.25], [-0.16, 0.17]], 0.12), { c: pal.main, p: [0, 0.1, 0], metal: 1 });
    k.add(G.ext([[-0.12, -0.12], [0.06, -0.17], [0.06, 0.17], [-0.12, 0.12]], 0.03), { c: pal.dark, p: [0, 0.22, 0] });
    k.add(G.box(0.02, 0.022, 0.36), Object.assign({ p: [0.065, 0.24, 0] }, ctx.trim(pal.main)));
    const n = V(3, 4, 5), spread = V(0.75, 0.85, 1.0), bl = V(0.24, 0.22, 0.2), by = 0.19;
    for (let i = 0; i < n; i++) {
      const a = (i / (n - 1) - 0.5) * spread, dx = Math.cos(a), dz = -Math.sin(a);
      const px = 0.1 + dx * bl / 2, pz = dz * bl / 2 + dz * 0.12;
      k.add(G.cyl(0.026, 0.03, bl, 7), { c: pal.dark, p: [px, by, pz], r: [0, a, -PI / 2], order: 'YXZ', metal: 0.5 });
      k.add(G.cyl(0.018, 0.018, 0.01, 7), { c: pal.glow, g: ctx.glow, p: [0.1 + dx * (bl + 0.005), by, dz * (bl + 0.005) + dz * 0.12], r: [0, a, -PI / 2], order: 'YXZ' });
    }
    k.add(G.box(0.12, 0.1, 0.16), { c: pal.sec, p: [-0.2, 0.2, 0], metal: 0.4 });
    if (r >= 1) k.add(G.box(0.05, 0.12, 0.05), { c: pal.dark, p: [-0.22, 0.3, 0.1] });
    ctx.mover([-0.06, 0.28, 0], [0, 1, 0], 1.6, (s) => {
      s.add(G.cyl(0.03, 0.04, 0.05, 6), { c: pal.dark });
      s.add(G.box(0.05, 0.05, 0.16), { c: pal.main, p: [0, 0.045, 0], metal: 1 });
      for (const z of [-0.07, 0.07]) s.add(G.cyl(0.018, 0.018, 0.01, 8), { c: pal.glow, g: ctx.glow, p: [0.03, 0.045, z], r: AX.x });
    });
    ctx.muzzle = [0.1 + bl, by, 0];
  });

  arch('foundry.drill', { rarity: 0, band: ['common', 'uncommon'], name: 'Bore Hog', desc: 'Stubby hull pushing a spiral cone drill-lance: a blunt wedge with a long point.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    k.add(G.ext([[-0.24, -0.18], [0.1, -0.2], [0.18, -0.1], [0.18, 0.1], [0.1, 0.2], [-0.24, 0.18]], V(0.14, 0.16, 0.12), 0.015), { c: pal.main, p: [0, 0.03, 0], metal: 1 });
    k.add(G.box(0.3, 0.05, 0.26), { c: pal.dark, p: [-0.06, V(0.2, 0.22, 0.18), 0] });
    for (const s of [-1, 1]) k.add(G.box(0.31, 0.018, 0.016), Object.assign({ p: [-0.06, V(0.2, 0.22, 0.18) + 0.025, s * 0.125] }, ctx.trim(pal.main)));
    for (const s of [-1, 1]) k.add(G.cyl(0.05, 0.05, 0.06, 8), { c: pal.dark, p: [-0.16, 0.05, 0.2 * s], r: AX.z });
    k.add(G.cyl(0.03, 0.035, 0.16, 6), { c: pal.dark, p: [-0.18, 0.28, V(-0.08, 0.08, 0)] });
    k.add(G.cyl(0.032, 0.032, 0.012, 6), { c: pal.glow, g: ctx.glow * 0.7, p: [-0.18, 0.365, V(-0.08, 0.08, 0)] });
    if (r >= 1) k.add(G.box(0.1, 0.07, 0.07), { c: pal.sec, p: [-0.08, 0.27, 0.07], metal: 0.4 });
    const dl = V(0.3, 0.36, 0.26);
    k.add(G.cyl(0.08, 0.08, 0.06, 8), { c: pal.dark, p: [0.2, 0.12, 0], r: AX.x });
    ctx.mover([0.23, 0.12, 0], [1, 0, 0], 7, (s) => {
      s.add(G.cone(0.075, dl, 7), { c: pal.sec, p: [dl / 2, 0, 0], r: AX.x, metal: 0.6 });
      for (let i = 0; i < 3; i++) s.add(G.tor(0.06 - i * 0.017, 0.01, 3, 8), { c: pal.main, p: [0.05 + i * dl * 0.25, 0, 0], r: AROUND_X, metal: 1 });
      s.add(G.sph(0.016, 5, 3), { c: pal.glow, g: ctx.glow, p: [dl + 0.005, 0, 0] });
    });
    ctx.muzzle = [0.23 + dl, 0.12, 0];
  });

  // =========================== VERDANT: bark, moss, bone; cones, spheres, stalks, petals, pods
  function leaf(k, a, dist, y, len, wid, tilt, c, o) {
    const d = dirA(a, dist);
    k.add(G.sph(0.1, 7, 4), Object.assign({ c, p: [d[0], y, d[1]], s: [len * 10, 1.3, wid * 10], r: [0, a, tilt], order: 'YXZ' }, o));
  }
  arch('verdant.sprout', { rarity: 0, band: ['common', 'uncommon'], name: 'Sporeling', desc: 'A bone bulb on a stalk with a trefoil of leaves and a glowing spore tip.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    mound(ctx, 0.24, 0.07);
    const nl = V(3, 4, 3), off = V(0, PI / 4, PI / 6);
    for (let i = 0; i < nl; i++) leaf(k, off + i / nl * TAU, 0.2, 0.08, V(0.17, 0.15, 0.19), V(0.07, 0.065, 0.06), 0.28, i % 2 ? pal.sec : lerpHex(pal.sec, 0x9BC46F, 0.3));
    const sh = V(0.2, 0.17, 0.25);
    k.add(G.cyl(0.035, 0.055, sh, 6), { c: pal.sec, p: [0, 0.05 + sh / 2, 0] });
    k.add(G.sph(0.12, 9, 7), { c: pal.bone, p: [0, 0.07 + sh + 0.06, 0], s: [1, V(1.15, 1, 1.3), 1] });
    k.add(G.hemi(0.125, 9, 3), Object.assign({ p: [0, 0.1 + sh + 0.06, 0], s: [1, 0.6, 1] }, ctx.trim(pal.sec)));
    k.add(G.sph(0.04, 6, 4), { c: pal.glow, g: ctx.glow, p: [0, 0.07 + sh + 0.18, 0] });
    for (let i = 0; i < 4; i++) { const d = dirA(i * 1.57 + 0.4, 0.105); k.add(G.sph(0.018, 5, 3), { c: pal.glow, g: ctx.glow * 0.6, p: [d[0], 0.07 + sh + 0.08, d[1]] }); }
    if (r >= 1) { k.add(G.cyl(0.02, 0.03, 0.12, 5), { c: pal.sec, p: [-0.12, 0.1, 0.1], r: [0.3, 0, 0.3] }); k.add(G.sph(0.06, 7, 5), { c: pal.bone, p: [-0.14, 0.18, 0.13] }); k.add(G.sph(0.02, 5, 3), { c: pal.glow, g: ctx.glow * 0.7, p: [-0.14, 0.24, 0.13] }); }
    ctx.mover([0, 0.32, 0], [0, 1, 0], 1.4, (s) => { for (let i = 0; i < 3; i++) { const d = dirA(i / 3 * TAU, 0.22); s.add(G.sph(0.025, 6, 4), { c: pal.glow, g: ctx.glow, p: [d[0], i * 0.03, d[1]] }); } });
    ctx.muzzle = [0, 0.07 + sh + 0.18, 0];
  });

  arch('verdant.bloom', { rarity: 1, band: ['uncommon', 'rare'], name: 'Tar Bloom', desc: 'Wide flower of broad petals around a glowing pod: a rosette.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    mound(ctx, 0.26, 0.06);
    const n = V(6, 5, 8);
    for (let i = 0; i < n; i++) leaf(k, i / n * TAU, V(0.21, 0.22, 0.2), 0.1, V(0.19, 0.21, 0.16), V(0.09, 0.11, 0.065), 0.32, ctx.v === 2 && i % 2 ? pal.sec : pal.bone);
    if (r >= 1) for (let i = 0; i < n; i++) { const d = dirA(i / n * TAU, 0.36); k.add(G.sph(0.035, 6, 4), { c: 0x2B1D16, p: [d[0], 0.12, d[1]], glass: 0.3 }); }
    k.add(G.sph(0.11, 9, 6), Object.assign({ p: [0, 0.18, 0], s: [1, 0.8, 1] }, ctx.r >= 3 ? ctx.trim(0) : { c: pal.sec }));
    for (let i = 0; i < 5; i++) { const d = dirA(i / 5 * TAU, 0.05); k.add(G.cyl(0.008, 0.008, 0.1, 4), { c: pal.bone, p: [d[0], 0.27, d[1]] }); k.add(G.sph(0.02, 5, 3), { c: pal.glow, g: ctx.glow, p: [d[0], 0.32, d[1]] }); }
    ctx.mover([0, 0.17, 0], [0, 1, 0], 0.5, (s) => { for (let i = 0; i < 5; i++) leaf(s, i / 5 * TAU + 0.3, 0.1, 0.03, 0.11, 0.05, 0.85, pal.sec); });
    ctx.muzzle = [0, 0.32, 0];
  });

  arch('verdant.thorn', { rarity: 0, band: ['common', 'uncommon'], name: 'Thornspit', desc: 'Three leaning thorn stalks with ground spikes radiating out: a spiky star.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    mound(ctx, 0.22, 0.07);
    const hs = V([0.52, 0.4, 0.32], [0.44, 0.44, 0.36], [0.6, 0.3, 0.3]), lean = 0.2;
    let top = [0, 0.5, 0];
    for (let i = 0; i < 3; i++) {
      const a = i / 3 * TAU + 0.5, h = hs[i], d = dirA(a, 0.07), ax = [Math.cos(a) * Math.sin(lean), Math.cos(lean), -Math.sin(a) * Math.sin(lean)];
      k.add(G.cone(0.075, h, 6), { c: pal.main, p: [d[0] + ax[0] * h / 2, 0.04 + ax[1] * h / 2, d[1] + ax[2] * h / 2], r: [0, a, -lean], order: 'YXZ' });
      k.add(G.cone(0.03, 0.08, 5), { c: pal.sec, p: [d[0] + ax[0] * h * 0.3, 0.04 + ax[1] * h * 0.3, d[1] + ax[2] * h * 0.3], r: [0, a, -lean - 0.9], order: 'YXZ' });
      const tp = [d[0] + ax[0] * (h + 0.01), 0.04 + ax[1] * (h + 0.01), d[1] + ax[2] * (h + 0.01)];
      k.add(G.sph(0.025, 5, 3), { c: pal.glow, g: ctx.glow, p: tp });
      if (i === 0) top = tp;
    }
    const ns = V(5, 6, 4);
    for (let i = 0; i < ns; i++) { const a = i / ns * TAU, d = dirA(a, 0.27); k.add(G.cone(0.035, 0.18, 5), { c: pal.bone, p: [d[0], 0.05, d[1]], r: [0, a, -PI / 2 + 0.25], order: 'YXZ' }); }
    if (r >= 1) for (let i = 0; i < 3; i++) { const d = dirA(i / 3 * TAU + 1.5, 0.15); k.add(G.ico(0.05), { c: pal.sec, p: [d[0], 0.05, d[1]] }); }
    ctx.mover([0, 0.22, 0], [0, 1, 0], 1.0, (s) => { for (let i = 0; i < 6; i++) { const a = i / 6 * TAU, d = dirA(a, 0.17); s.add(G.cone(0.02, 0.09, 4), Object.assign({ p: [d[0], 0, d[1]], r: [0, a, -PI / 2], order: 'YXZ' }, ctx.r >= 3 ? ctx.trim(0) : { c: pal.bone })); } });
    ctx.muzzle = top;
  });

  arch('verdant.pitcher', { rarity: 2, band: ['rare', 'epic'], name: 'Pitcher', desc: 'Tall vase plant brimming with glowing nectar, lid leaf and four root tendrils: a circle on a cross.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    for (let i = 0; i < 4; i++) { const a = PI / 4 + i * PI / 2, d = dirA(a, 0.22); k.add(G.cone(0.05, 0.3, 5), { c: pal.main, p: [d[0], 0.03, d[1]], r: [0, a, -PI / 2 + 0.06], order: 'YXZ', s: [1, 1, 0.6] }); }
    const sc = V(1, 0.85, 1.15), w = V(1, 1.2, 0.85);
    const prof = [[0.0, 0.0], [0.15, 0.01], [0.21, 0.12], [0.19, 0.3], [0.12, 0.42], [0.14, 0.5], [0.15, 0.52]].map((q) => [q[0] * w, q[1] * sc]);
    k.add(G.lathe(prof, 10), { c: pal.sec });
    for (let i = 0; i < 5; i++) { const a = i / 5 * TAU, d = dirA(a, 0.205 * w); k.add(G.box(0.025, 0.22 * sc, 0.03), { c: pal.main, p: [d[0], 0.18 * sc, d[1]], r: [0, a, 0] }); }
    k.add(G.cyl(0.125 * w, 0.125 * w, 0.01, 12), { c: pal.glow, g: ctx.glow, p: [0, 0.48 * sc, 0] });
    k.add(G.tor(0.145 * w, 0.014, 3, 14), Object.assign({ p: [0, 0.52 * sc, 0], r: HORIZ }, ctx.trim(pal.bone)));
    k.add(G.sph(0.1, 7, 4), { c: pal.bone, p: [-0.12, 0.6 * sc, 0.02], s: [1.3, 0.14, 1.1], r: [0, 0, 0.5] });
    if (r >= 1) for (const z of [-0.1, 0.12]) { k.add(G.cyl(0.006, 0.006, 0.1, 4), { c: pal.sec, p: [0.17, 0.32 * sc, z] }); k.add(G.sph(0.03, 6, 4), { c: pal.glow, g: ctx.glow * 0.7, p: [0.17, 0.26 * sc, z] }); }
    if (ctx.v === 2) { k.add(G.lathe(prof.map((q) => [q[0] * 0.5, q[1] * 0.5]), 8), { c: pal.sec, p: [-0.2, 0, 0.17] }); k.add(G.cyl(0.06, 0.06, 0.01, 8), { c: pal.glow, g: ctx.glow, p: [-0.2, 0.24, 0.17] }); }
    ctx.mover([0, 0.45 * sc, 0], [0, 1, 0], 1.8, (s) => { for (let i = 0; i < 2; i++) { const d = dirA(i * PI, 0.3); s.add(G.sph(0.024, 5, 4), { c: pal.glow, g: ctx.glow * 1.2, p: [d[0], i * 0.06, d[1]] }); } });
    ctx.muzzle = [0, 0.5 * sc, 0];
  });

  arch('verdant.spore', { rarity: 2, band: ['rare', 'uncommon'], name: 'Spore Mortar', desc: 'Cluster of round pods with glowing pores: a bumpy blob outline.' }, (ctx) => {
    const { k, pal, V, r, rng } = ctx;
    mound(ctx, 0.3, 0.07);
    k.add(G.sph(0.15, 9, 7), { c: pal.main, p: [0, 0.17, 0], s: [1, 1.1, 1] });
    k.add(G.sph(0.04, 6, 4), { c: pal.glow, g: ctx.glow, p: [0, 0.34, 0] });
    const n = V(5, 4, 6);
    for (let i = 0; i < n; i++) {
      const a = i / n * TAU + 0.3, rr = 0.075 + rng() * 0.04, d = dirA(a, 0.19 + rr * 0.3);
      k.add(G.sph(rr, 8, 6), { c: i % 2 ? pal.sec : lerpHex(pal.main, pal.sec, 0.4), p: [d[0], rr * 0.9 + 0.02, d[1]] });
      k.add(G.sph(rr * 0.32, 5, 3), { c: pal.glow, g: ctx.glow * 0.8, p: [d[0], rr * 1.75 + 0.02, d[1]] });
    }
    k.add(G.tor(0.16, 0.012, 3, 14), Object.assign({ p: [0, 0.06, 0], r: HORIZ }, ctx.trim(pal.main)));
    if (r >= 1) for (let i = 0; i < 3; i++) { const d = dirA(i * 2.1 + 0.9, 0.07); k.add(G.cyl(0.008, 0.008, 0.16, 4), { c: pal.bone, p: [d[0], 0.36, d[1]] }); k.add(G.sph(0.022, 5, 3), { c: pal.bone, p: [d[0], 0.45, d[1]] }); }
    ctx.mover([0, 0.32, 0], [0.12, 1, 0], 0.9, (s) => { for (let i = 0; i < 4; i++) { const d = dirA(i / 4 * TAU, 0.33); s.add(G.sph(0.022, 5, 3), { c: pal.glow, g: ctx.glow, p: [d[0], (i % 2) * 0.05, d[1]] }); } });
    ctx.muzzle = [0, 0.34, 0];
  });

  arch('verdant.vine', { rarity: 3, band: ['epic', 'legendary'], name: 'Whipvine', desc: 'A spiral of vine segments rising to a fanged head pod: a C-shaped crescent.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    mound(ctx, 0.18, 0.05);
    // a thick vine coiling from the back round to a fanged head that faces forward (+X): a C / hook outline
    const n = 14, R0 = V(0.27, 0.25, 0.3), a0 = 0.75, a1 = TAU - 0.15, h1 = V(0.3, 0.36, 0.24);
    let hp = null, ha = 0;
    for (let j = 0; j < n; j++) {
      const t = j / (n - 1), a = a0 + (a1 - a0) * t, d = dirA(a, R0), y = 0.08 + Math.sin(t * PI * 0.5) * h1, rr = 0.085 - t * 0.03;
      k.add(G.sph(rr, 8, 6), { c: j % 2 ? pal.sec : lerpHex(pal.sec, pal.main, 0.55), p: [d[0], y, d[1]] });
      if (j % 2 === 0 && j > 1 && j < n - 1) { const e = dirA(a, R0 + rr + 0.02); k.add(G.cone(0.022, 0.09, 4), { c: pal.bone, p: [e[0], y + 0.01, e[1]], r: [0, a, -PI / 2 + 0.2], order: 'YXZ' }); }
      if (j === n - 1) { hp = [d[0], y, d[1]]; ha = a + PI / 2; }
    }
    const hd = dirA(ha, 0.07);
    const hx = hp[0] + hd[0], hz = hp[2] + hd[1];
    k.add(G.sph(0.11, 9, 7), { c: pal.main, p: [hx, hp[1] + 0.03, hz], s: [1.4, 0.95, 1.05], r: [0, ha, 0] });
    const mo = dirA(ha, 0.15);
    k.add(G.tor(0.055, 0.018, 4, 12), { c: pal.glow, g: ctx.glow, p: [hp[0] + mo[0], hp[1] + 0.03, hp[2] + mo[1]], r: [0, ha + PI / 2, 0] });
    k.add(G.sph(0.035, 6, 4), { c: pal.glow, g: ctx.glow * 1.2, p: [hp[0] + mo[0] * 0.9, hp[1] + 0.03, hp[2] + mo[1] * 0.9] });
    for (const s of [-1, 1]) { const f = dirA(ha, 0.17); k.add(G.cone(0.016, 0.07, 4), { c: pal.bone, p: [hp[0] + f[0], hp[1] + 0.03 + s * 0.04, hp[2] + f[1]], r: [0, ha, -PI / 2 - s * 0.45], order: 'YXZ' }); }
    k.add(G.tor(0.13, 0.012, 3, 14), Object.assign({ p: [0, 0.05, 0], r: HORIZ }, ctx.trim(pal.main)));
    if (r >= 1) { leaf(k, 2.2, 0.08, 0.06, 0.12, 0.05, 0.4, pal.sec); leaf(k, 4.0, 0.08, 0.06, 0.11, 0.05, 0.4, pal.sec); }
    ctx.mover([0, 0.12, 0], [0, 1, 0], 0.9, (s) => { for (let i = 0; i < 3; i++) { const d = dirA(i / 3 * TAU, 0.08); s.add(G.sph(0.03, 6, 4), { c: pal.glow, g: ctx.glow, p: [d[0], 0.02 * i, d[1]] }); } });
    ctx.muzzle = [hp[0] + mo[0], hp[1] + 0.03, hp[2] + mo[1]];
  });

  arch('verdant.monarch', { rarity: 4, band: ['legendary', 'epic'], name: 'Rot Cap', desc: 'Wide spotted mushroom cap with a glowing gill rim and drooping tendrils: a big round dome.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    mound(ctx, 0.22, 0.06);
    const cw = V(0.84, 0.9, 0.76), cap = V(0x7A3A2A, 0x5C3B52, 0x7A5230);
    k.add(G.cyl(0.075, 0.11, 0.34, 8), { c: pal.bone, p: [0, 0.18, 0] });
    k.add(G.tor(0.1, 0.02, 3, 10), { c: pal.bone, p: [0, 0.28, 0], r: HORIZ });
    const prof = [[0.0, 0.33], [0.34, 0.345], [0.44, 0.38], [0.42, 0.44], [0.33, 0.53], [0.18, 0.59], [0.0, 0.61]].map((q) => [q[0] * cw, q[1]]);
    k.add(G.lathe(prof, 14), { c: cap });
    k.add(G.tor(0.43 * cw, 0.016, 3, 28), { c: pal.glow, g: ctx.glow * 0.9, p: [0, 0.385, 0], r: HORIZ });
    const spots = [[0, 0, 0.6], [0.2, 0.5, 0.55], [0.22, 2.2, 0.55], [0.21, 4.0, 0.55], [0.33, 1.2, 0.49], [0.33, 3.0, 0.49], [0.34, 5.1, 0.49]];
    spots.forEach((s, i) => { const d = dirA(s[1], s[0] * cw); k.add(G.sph(i ? 0.06 : 0.08, 7, 3), { c: pal.bone, p: [d[0], s[2] + 0.004, d[1]], s: [1, 0.3, 1] }); });
    const nt = V(8, 10, 7);
    for (let i = 0; i < nt; i++) {
      const a = i / nt * TAU + 0.2, d = dirA(a, 0.4 * cw);
      k.add(G.cone(0.022, 0.2, 4), { c: i % 2 ? pal.sec : pal.bone, p: [d[0], 0.27, d[1]], r: [PI, 0, 0] });
      k.add(G.sph(0.016, 4, 3), { c: pal.glow, g: ctx.glow, p: [d[0], 0.16, d[1]] });
    }
    if (r >= 1) for (let i = 0; i < 3; i++) { const d = dirA(i * 2.1, 0.2); k.add(G.cyl(0.02, 0.03, 0.08, 6), { c: pal.bone, p: [d[0], 0.05, d[1]] }); k.add(G.hemi(0.045, 6, 3), { c: cap, p: [d[0], 0.09, d[1]], s: [1, 0.6, 1] }); }
    ctx.mover([0, 0.24, 0], [0, 1, 0], 0.7, (s) => { for (let i = 0; i < 6; i++) { const d = dirA(i / 6 * TAU, 0.24); s.add(G.sph(0.018, 5, 3), Object.assign({ p: [d[0], (i % 2) * 0.03, d[1]] }, ctx.r >= 3 ? ctx.trim(0) : { c: pal.glow, g: ctx.glow })); } });
    ctx.muzzle = [0, 0.61, 0];
  });

  arch('verdant.antler', { rarity: 1, band: ['uncommon', 'common'], name: 'Bonebranch', desc: 'Forked bone antler-coral with glowing buds at its tips: a branching Y outline.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    mound(ctx, 0.22, 0.07, pal.sec);
    const fork = (a, b, th, depth) => {
      strut(k, a, b, th, { c: pal.bone });
      if (depth === 0) { k.add(G.sph(th * 1.6, 5, 4), { c: pal.glow, g: ctx.glow, p: b }); return; }
      const dx = b[0] - a[0], dz = b[2] - a[2], ang = Math.atan2(-dz, dx), len = Math.hypot(dx, b[1] - a[1], dz) * 0.72;
      for (const s of [-1, 1]) { const na = ang + s * V(0.55, 0.7, 0.45), d = dirA(na, len * 0.75); fork(b, [b[0] + d[0], b[1] + len * 0.55, b[2] + d[1]], th * 0.72, depth - 1); }
    };
    const nb = V(2, 3, 2);
    for (let i = 0; i < nb; i++) { const a = i / nb * TAU + (nb === 2 ? 0 : 0.5), d = dirA(a, 0.14); fork([0, 0.05, 0], [d[0], 0.22, d[1]], 0.03, r >= 1 ? 2 : 1); }
    k.add(G.tor(0.15, 0.012, 3, 12), Object.assign({ p: [0, 0.06, 0], r: HORIZ }, ctx.trim(pal.main)));
    ctx.mover([0, 0.12, 0], [0, 1, 0], -1.2, (s) => { for (let i = 0; i < 4; i++) { const d = dirA(i / 4 * TAU, 0.24); s.add(G.ico(0.03), { c: pal.sec, p: [d[0], 0, d[1]] }); } });
    ctx.muzzle = [0, 0.4, 0];
  });

  // =========================== LUMEN: frosted glass, dark mount; octahedra, rings, floating shards
  arch('lumen.mote', { rarity: 0, band: ['common', 'uncommon'], name: 'Spark Mote', desc: 'Floating glass diamond above a three-prong emitter: a triangle with a diamond.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    lumenMount(ctx, 0.15, 6);
    const np = V(3, 4, 3);
    for (let i = 0; i < np; i++) {
      const a = i / np * TAU, d = dirA(a, 0.18), e = dirA(a, 0.3);
      k.add(G.box(0.24, 0.04, 0.05), { c: pal.dark, p: [d[0], 0.03, d[1]], r: [0, a, 0], metal: 0.5 });
      k.add(G.oct(0.035), { c: pal.glow, g: ctx.glow, p: [e[0], 0.07, e[1]] });
    }
    if (ctx.v === 2) for (const s of [-1, 1]) k.add(G.oct(0.04), { c: pal.main, glass: 1, p: [-0.1, 0.18, 0.16 * s] });
    if (r >= 1) k.add(G.tor(0.09, 0.012, 3, 12), { c: pal.main, glass: 1, p: [0, 0.16, 0], r: HORIZ });
    k.add(G.cyl(0.02, 0.04, 0.1, 6), { c: pal.dark, p: [0, 0.11, 0] });
    ctx.mover([0, V(0.32, 0.3, 0.36), 0], [0, 1, 0], 1.6, (s) => {
      s.add(G.oct(0.12), { c: pal.main, glass: 1, s: [1, 1.45, 1] });
      s.add(G.oct(0.124), { c: pal.glow, g: ctx.glow * 0.55, s: [0.25, 1.46, 0.25] });
    });
    ctx.muzzle = [0, 0.32, 0];
  });

  arch('lumen.coil', { rarity: 1, band: ['uncommon', 'rare'], name: 'Ring Stack', desc: 'Stacked glass rings on a rod with a wobbling ring: concentric circles, a target.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    lumenMount(ctx, 0.25, 8);
    k.add(G.cyl(0.025, 0.03, 0.5, 6), { c: pal.dark, p: [0, 0.3, 0] });
    const n = V(3, 4, 3), ts = V(24, 24, 6);
    for (let i = 0; i < n; i++) k.add(G.tor(0.27 - i * 0.055, 0.022, 4, ts), { c: i === n - 1 && r >= 3 ? ctx.rarityColor : pal.main, g: i === n - 1 && r >= 3 ? 1.2 : 0, glass: 1, p: [0, 0.13 + i * 0.11, 0], r: HORIZ });
    k.add(G.sph(0.055, 8, 6), { c: pal.glow, g: ctx.glow, p: [0, 0.58, 0] });
    if (r >= 1) for (let i = 0; i < 3; i++) { const d = dirA(i / 3 * TAU + 0.5, 0.22); k.add(G.cyl(0.03, 0.035, 0.05, 6), { c: pal.dark, p: [d[0], 0.1, d[1]] }); k.add(G.sph(0.018, 5, 3), { c: pal.glow, g: ctx.glow, p: [d[0], 0.135, d[1]] }); }
    ctx.mover([0, 0.34, 0], [0, 1, 0], 2.2, (s) => { s.add(G.tor(0.2, 0.014, 3, 24), { c: pal.glow, g: ctx.glow * 0.7, r: [PI / 2 + 0.5, 0, 0] }); });
    ctx.muzzle = [0, 0.58, 0];
  });

  arch('lumen.prism', { rarity: 2, band: ['rare', 'epic'], name: 'Prism Wisp', desc: 'Tall triangular crystal with lit edges and orbiting shards: a triangle.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    lumenMount(ctx, 0.2, 3);
    const h = V(0.48, 0.56, 0.4), rr = V(0.12, 0.1, 0.15);
    k.add(G.cyl(rr * 0.85, rr, h, 3), { c: pal.main, glass: 1, p: [0, 0.07 + h / 2, 0], r: [0, PI / 2, 0] });
    k.add(G.cone(rr * 0.85, 0.12, 3), { c: pal.main, glass: 1, p: [0, 0.07 + h + 0.06, 0], r: [0, PI / 2, 0] });
    for (let i = 0; i < 3; i++) { const a = i / 3 * TAU, d = dirA(a, rr * 0.92); k.add(G.box(0.012, h * 0.9, 0.012), { c: pal.glow, g: ctx.glow, p: [d[0], 0.07 + h / 2, d[1]] }); }
    k.add(G.oct(0.03), { c: pal.glow, g: ctx.glow * 1.3, p: [0, 0.07 + h + 0.14, 0] });
    const ns = r >= 1 ? 3 : 2;
    for (let i = 0; i < ns; i++) { const a = i / ns * TAU + 1, d = dirA(a, 0.17); k.add(G.cyl(0.03, 0.04, 0.18, 3), { c: pal.sec, glass: 1, p: [d[0], 0.13, d[1]], r: [0.25 * Math.sin(a), 0, 0.25 * Math.cos(a)] }); }
    ctx.mover([0, 0.36, 0], [0, 1, 0], 1.6, (s) => { for (let i = 0; i < 3; i++) { const d = dirA(i / 3 * TAU, 0.27); s.add(G.oct(0.04), { c: pal.main, glass: 1, p: [d[0], (i - 1) * 0.04, d[1]], s: [0.6, 1.6, 0.6] }); s.add(G.oct(0.012), { c: pal.glow, g: ctx.glow, p: [d[0], (i - 1) * 0.04 + 0.075, d[1]] }); } });
    ctx.muzzle = [0, 0.07 + h + 0.14, 0];
  });

  arch('lumen.lens', { rarity: 2, band: ['rare', 'epic'], name: 'Focus Lens', desc: 'Big tilted glass lens on a yoke: an oval with two arms.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    lumenMount(ctx, 0.22, 8);
    const phi = V(1.0, 1.15, 0.8), ly = 0.33, R = V(0.25, 0.22, 0.28);
    for (const s of [-1, 1]) { k.add(G.box(0.05, 0.28, 0.04), { c: pal.dark, p: [0, 0.2, s * (R + 0.04)], metal: 0.5 }); k.add(G.cyl(0.03, 0.03, 0.04, 8), { c: pal.dark, p: [0, ly, s * (R + 0.04)], r: AX.z }); }
    k.add(G.cyl(R, R, 0.045, 16), { c: pal.main, glass: 1, p: [0, ly, 0], r: [0, 0, -phi] });
    k.add(G.tor(R, 0.022, 4, 20), Object.assign({ p: [0, ly, 0], r: [PI / 2, 0, -phi], order: 'ZYX' }, r >= 3 ? ctx.trim(0) : { c: pal.dark, metal: 0.5 }));
    k.add(G.cyl(0.055, 0.055, 0.05, 12), { c: pal.glow, g: ctx.glow, p: [0, ly, 0], r: [0, 0, -phi] });
    if (r >= 1) { k.add(G.box(0.1, 0.12, 0.14), { c: pal.dark, p: [-0.18, 0.13, 0] }); k.add(G.box(0.012, 0.08, 0.1), { c: pal.glow, g: ctx.glow * 0.6, p: [-0.235, 0.13, 0] }); }
    const n = [Math.sin(phi), Math.cos(phi), 0], e2 = [Math.cos(phi), -Math.sin(phi), 0];
    ctx.mover([0, ly, 0], n, 2.0, (s) => { for (const sg of [-1, 1]) { s.add(G.oct(0.03), { c: pal.glow, g: ctx.glow, p: [0, 0, sg * (R + 0.09)] }); s.add(G.oct(0.02), { c: pal.main, glass: 1, p: [e2[0] * sg * 0.33, e2[1] * sg * 0.33, 0] }); } });
    ctx.muzzle = [Math.sin(phi) * 0.05, ly, 0];
  });

  arch('lumen.lattice', { rarity: 3, band: ['epic', 'legendary'], name: 'Lattice', desc: 'Four glass pillars at diamond points around a floating core: a diamond outline.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    const D = V(0.27, 0.3, 0.25), rot = V(0, 0, PI / 4);
    k.add(G.box(D * 1.75, 0.06, D * 1.75), { c: pal.dark, p: [0, 0.03, 0], r: [0, PI / 4 + rot, 0], metal: 0.5 });
    k.add(G.box(D * 1.2, 0.012, D * 1.2), Object.assign({ p: [0, 0.066, 0], r: [0, PI / 4 + rot, 0] }, ctx.trim(pal.dark)));
    for (let i = 0; i < 4; i++) {
      const a = i * PI / 2 + rot, d = dirA(a, D), hh = V(0.5, 0.42, 0.56) * (i % 2 ? 0.85 : 1);
      k.add(G.oct(0.1), { c: pal.main, glass: 1, p: [d[0], 0.06 + hh / 2, d[1]], s: [0.55, hh / 0.2, 0.55] });
      k.add(G.oct(0.022), { c: pal.glow, g: ctx.glow, p: [d[0], 0.08 + hh, d[1]] });
      if (r >= 1) strut(k, [d[0] * 0.9, 0.06 + hh * 0.85, d[1] * 0.9], [0, 0.36, 0], 0.006, { c: pal.glow, g: ctx.glow * 0.6 });
    }
    ctx.mover([0, 0.36, 0], [0, 1, 0], 1.1, (s) => { s.add(G.oct(0.11), { c: pal.main, glass: 1, s: [1, 1.2, 1] }); s.add(G.oct(0.112), { c: pal.glow, g: ctx.glow * 0.8, s: [0.3, 1.21, 1.0] }); });
    ctx.muzzle = [0, 0.36, 0];
  });

  arch('lumen.halo', { rarity: 4, band: ['legendary', 'epic'], name: 'Halo Choir', desc: 'Big glass ring on three struts with hanging shards and a central crystal: a large ring.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    lumenMount(ctx, 0.18, 6);
    const R = V(0.31, 0.33, 0.28), ry = V(0.47, 0.42, 0.52);
    for (let i = 0; i < 3; i++) { const a = i / 3 * TAU + 0.5, d0 = dirA(a, 0.1), d1 = dirA(a, R); strut(k, [d0[0], 0.06, d0[1]], [d1[0], ry, d1[1]], 0.016, { c: pal.dark, metal: 0.5 }); }
    k.add(G.tor(R, 0.035, 5, V(28, 9, 28)), { c: pal.main, glass: 1, p: [0, ry, 0], r: HORIZ });
    k.add(G.tor(R - 0.04, 0.009, 3, 28), Object.assign({ p: [0, ry + 0.01, 0], r: HORIZ }, r >= 3 ? ctx.trim(0) : { c: pal.glow, g: ctx.glow }));
    k.add(G.oct(0.1), { c: pal.main, glass: 1, p: [0, 0.3, 0], s: [0.7, 1.9, 0.7] });
    k.add(G.oct(0.1), { c: pal.glow, g: ctx.glow * 0.7, p: [0, 0.3, 0], s: [0.25, 1.92, 0.25] });
    if (r >= 1) for (let i = 0; i < 3; i++) { const d = dirA(i / 3 * TAU + 1.55, 0.13); k.add(G.oct(0.035), { c: pal.sec, glass: 1, p: [d[0], 0.1, d[1]], s: [0.7, 1.5, 0.7] }); }
    ctx.mover([0, ry - 0.08, 0], [0, 1, 0], 0.7, (s) => { for (let i = 0; i < 6; i++) { const d = dirA(i / 6 * TAU, R - 0.06); s.add(G.oct(0.04), { c: pal.main, glass: 1, p: [d[0], 0, d[1]], s: [0.5, 1.8, 0.5] }); s.add(G.oct(0.014), { c: pal.glow, g: ctx.glow, p: [d[0], -0.07, d[1]] }); } });
    ctx.muzzle = [0, 0.32, 0];
  });

  arch('lumen.shardfan', { rarity: 1, band: ['uncommon', 'rare'], name: 'Shard Fan', desc: 'An arc of tall glass blades facing forward: a crescent of blades.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    const n = V(5, 4, 6), arcW = V(1.7, 1.4, 2.0), cx = -0.1, R = 0.26;
    for (let i = 0; i < n; i++) {
      const a = (i / (n - 1) - 0.5) * arcW, d = dirA(a, R), h = 0.48 - Math.abs(i / (n - 1) - 0.5) * 0.36;
      k.add(G.cyl(0.05, 0.06, 0.06, 6), { c: pal.dark, p: [cx + d[0], 0.03, d[1]], metal: 0.5 });
      k.add(G.oct(0.1), { c: i % 2 && ctx.v !== 1 ? pal.sec : pal.main, glass: 1, p: [cx + d[0], 0.06 + h / 2, d[1]], s: [0.25, h / 0.2, 0.75], r: [0, a + PI / 2, 0] });
      k.add(G.oct(0.02), { c: pal.glow, g: ctx.glow, p: [cx + d[0], 0.07 + h, d[1]] });
    }
    k.add(G.tor(R, 0.016, 3, 16, arcW + 0.3), Object.assign({ p: [cx, 0.03, 0], r: [PI / 2, 0, -(arcW + 0.3) / 2] , order: 'ZYX' }, ctx.trim(pal.dark)));
    k.add(G.cyl(0.06, 0.08, 0.08, 6), { c: pal.dark, p: [cx - 0.04, 0.04, 0] });
    if (r >= 1) k.add(G.tor(0.05, 0.012, 3, 10), { c: pal.glow, g: ctx.glow, p: [cx - 0.04, 0.09, 0], r: HORIZ });
    ctx.mover([0.06, 0.24, 0], [0, 1, 0], 2.4, (s) => { s.add(G.sph(0.04, 7, 5), { c: pal.glow, g: ctx.glow * 1.2, p: [0.16, 0, 0] }); s.add(G.sph(0.022, 5, 4), { c: pal.glow, g: ctx.glow * 0.7, p: [0.1, 0, 0.11] }); });
    ctx.muzzle = [0.22, 0.24, 0];
  });

  arch('lumen.needle', { rarity: 0, band: ['common', 'uncommon'], name: 'Glass Needle', desc: 'A single long horizontal glass needle on a pivot post: a thin line with a dot.' }, (ctx) => {
    const { k, pal, V, r } = ctx;
    lumenMount(ctx, 0.14, 4);
    k.add(G.cyl(0.03, 0.04, 0.2, 6), { c: pal.dark, p: [0, 0.16, 0] });
    k.add(G.sph(0.05, 8, 6), { c: pal.dark, p: [0, 0.27, 0], metal: 0.6 });
    const L = V(0.62, 0.7, 0.5);
    k.add(G.oct(0.06), { c: pal.main, glass: 1, p: [L * 0.2, 0.28, 0], s: [L / 0.12, 0.6, 0.6] });
    k.add(G.oct(0.02), { c: pal.glow, g: ctx.glow, p: [L * 0.2 + L / 2 + 0.01, 0.28, 0] });
    k.add(G.tor(0.045, 0.01, 3, 10), { c: pal.glow, g: ctx.glow * 0.7, p: [0.02, 0.28, 0], r: AROUND_X });
    if (ctx.v === 2) k.add(G.oct(0.045), { c: pal.sec, glass: 1, p: [-0.18, 0.28, 0], s: [2, 0.7, 0.7] });
    if (r >= 1) for (const s of [-1, 1]) k.add(G.oct(0.04), { c: pal.sec, glass: 1, p: [-0.06, 0.12, 0.13 * s], s: [0.6, 1.6, 0.6] });
    ctx.mover([0.02, 0.28, 0], [1, 0, 0], 3, (s) => { for (let i = 0; i < 3; i++) { const a = i / 3 * TAU; s.add(G.oct(0.022), Object.assign({ p: [0, Math.cos(a) * 0.08, Math.sin(a) * 0.08] }, ctx.r >= 3 ? ctx.trim(0) : { c: pal.glow, g: ctx.glow })); } });
    ctx.muzzle = [L * 0.2 + L / 2, 0.28, 0];
  });

  // =========================== HEROES (Hidden / Mythic): bespoke, more parts, strongest glow
  arch('foundry.hero1', { rarity: 6, band: ['mythic'], hero: true, name: 'The Long Shot', desc: 'Mythic precision cannon: an absurdly long barrel (reaches ~1.8 cells forward) on splayed stabiliser legs.' }, (ctx) => {
    const { k, pal } = ctx;
    for (let i = 0; i < 4; i++) {
      const a = PI / 4 + i * PI / 2, d0 = dirA(a, 0.12), d1 = dirA(a, 0.44);
      strut(k, [d0[0], 0.14, d0[1]], [d1[0], 0.03, d1[1]], 0.028, { c: pal.dark, box: true, metal: 0.4 });
      k.add(G.cyl(0.06, 0.075, 0.035, 8), { c: pal.main, p: [d1[0], 0.018, d1[1]], metal: 1 });
    }
    k.add(G.cyl(0.24, 0.28, 0.08, 8), { c: pal.main, p: [0, 0.1, 0], metal: 1 });
    k.add(G.tor(0.27, 0.016, 3, 24), Object.assign({ p: [0, 0.145, 0], r: HORIZ }, ctx.trim(0)));
    k.add(G.box(0.5, 0.2, 0.32), { c: pal.dark, p: [-0.05, 0.25, 0], metal: 0.3 });
    k.add(G.box(0.42, 0.04, 0.27), { c: pal.main, p: [-0.06, 0.37, 0], metal: 1 });
    for (const s of [-1, 1]) { k.add(G.box(0.36, 0.13, 0.02), { c: pal.sec, p: [-0.05, 0.25, s * 0.17], metal: 0.5 }); rivets(ctx, [-0.2, s * 0.181], [0.1, s * 0.181], 5, 0.3); }
    k.add(G.box(0.2, 0.2, 0.36), { c: pal.dark, p: [-0.38, 0.24, 0], metal: 0.3 });
    for (let i = 0; i < 3; i++) k.add(G.box(0.012, 0.13, 0.08), { c: pal.glow, g: ctx.glow, p: [-0.485, 0.24, (i - 1) * 0.1] });
    const y = 0.3, x0 = 0.18, x1 = 1.62;
    k.add(G.cyl(0.085, 0.085, 0.2, 10), { c: pal.main, p: [x0 + 0.1, y, 0], r: AX.x, metal: 1 });
    k.add(G.cyl(0.04, 0.052, x1 - x0 - 0.2, 10), { c: pal.dark, p: [(x0 + 0.2 + x1) / 2, y, 0], r: AX.x, metal: 0.7 });
    for (const x of [0.62, 0.95, 1.28]) k.add(G.cyl(0.064, 0.064, 0.05, 10), { c: pal.main, p: [x, y, 0], r: AX.x, metal: 1 });
    for (let i = 0; i < 4; i++) k.add(G.tor(0.06, 0.012, 4, 12), { c: pal.glow, g: ctx.glow * 0.8, p: [0.42 + i * 0.045, y, 0], r: AROUND_X });
    k.add(G.box(0.12, 0.07, 0.13), { c: pal.dark, p: [x1, y, 0], metal: 0.5 });
    for (let i = 0; i < 3; i++) k.add(G.box(0.014, 0.075, 0.135), { c: pal.glow, g: ctx.glow * 0.8, p: [x1 - 0.04 + i * 0.035, y, 0] });
    k.add(G.cyl(0.035, 0.035, 0.012, 10), { c: pal.glow, g: ctx.glow * 1.2, p: [x1 + 0.066, y, 0], r: AX.x });
    k.add(G.cyl(0.028, 0.028, 0.5, 8), { c: pal.dark, p: [0.32, y + 0.14, 0.0], r: AX.x });
    for (const x of [0.16, 0.44]) k.add(G.box(0.03, 0.08, 0.03), { c: pal.dark, p: [x, y + 0.09, 0] });
    k.add(G.cyl(0.024, 0.024, 0.01, 8), { c: 0x9FE8FF, g: 2.0, p: [0.575, y + 0.14, 0], r: AX.x });
    ctx.mover([-0.05, 0.4, 0], [0, 1, 0], 0.9, (s) => {
      s.add(G.tor(0.2, 0.014, 3, 24), { c: pal.main, r: HORIZ, metal: 1 });
      for (const sg of [-1, 1]) { s.add(G.box(0.06, 0.05, 0.05), { c: pal.dark, p: [0, 0.01, sg * 0.2] }); s.add(G.sph(0.016, 5, 3), { c: pal.glow, g: ctx.glow, p: [0.03, 0.02, sg * 0.2] }); }
    });
    ctx.mover([x1 - 0.12, y, 0], [1, 0, 0], 5, (s) => { for (let i = 0; i < 3; i++) { const a = i / 3 * TAU; s.add(G.box(0.03, 0.12, 0.012), { c: pal.main, p: [0, Math.cos(a) * 0.09, Math.sin(a) * 0.09], r: [a, 0, 0], metal: 1 }); } });
    ctx.muzzle = [x1 + 0.08, y, 0];
  });

  arch('foundry.hero2', { rarity: 5, band: ['hidden'], hero: true, name: 'Bastion Engine', desc: 'Hidden walking fortress: hex hull on six jointed legs, twin side cannons and a glowing chimney.' }, (ctx) => {
    const { k, pal } = ctx;
    k.add(G.ext(regPoly(6, 0.3, 0.3, 0), 0.14, 0.015), { c: pal.dark, p: [0, 0.14, 0], metal: 0.3 });
    k.add(G.ext(regPoly(6, 0.22, 0.22, 0), 0.06, 0.01), { c: pal.main, p: [0, 0.3, 0], metal: 1 });
    k.add(G.tor(0.31, 0.014, 3, 6), Object.assign({ p: [0, 0.215, 0], r: [PI / 2, 0, 0] }, ctx.trim(0)));
    for (let i = 0; i < 6; i++) {
      const a = i / 6 * TAU + PI / 6, h = dirA(a, 0.24), kn = dirA(a, 0.38), f = dirA(a, 0.45);
      strut(k, [h[0], 0.2, h[1]], [kn[0], 0.3, kn[1]], 0.024, { c: pal.dark, box: true });
      k.add(G.sph(0.035, 6, 4), { c: pal.main, p: [kn[0], 0.3, kn[1]], metal: 1 });
      strut(k, [kn[0], 0.3, kn[1]], [f[0], 0.02, f[1]], 0.02, { c: pal.sec, box: true, metal: 0.4 });
      k.add(G.cyl(0.035, 0.045, 0.025, 6), { c: pal.dark, p: [f[0], 0.012, f[1]] });
    }
    for (const s of [-1, 1]) {
      k.add(G.box(0.18, 0.12, 0.1), { c: pal.main, p: [0.06, 0.32, s * 0.3], metal: 1 });
      barrel(ctx, 0.12, 0.42, 0.33, s * 0.3, 0.042);
      k.add(G.tor(0.055, 0.012, 3, 10), { c: pal.glow, g: ctx.glow * 0.6, p: [0.3, 0.33, s * 0.3], r: AROUND_X });
    }
    k.add(G.box(0.03, 0.03, 0.2), { c: pal.glow, g: ctx.glow, p: [0.27, 0.27, 0] });
    k.add(G.cyl(0.07, 0.09, 0.24, 8), { c: pal.main, p: [-0.12, 0.45, 0], metal: 1 });
    k.add(G.cyl(0.06, 0.06, 0.01, 8), { c: pal.glow, g: ctx.glow * 1.2, p: [-0.12, 0.575, 0] });
    ctx.mover([-0.12, 0.52, 0], [0, 1, 0], 2.2, (s) => { for (let i = 0; i < 6; i++) { const a = i / 6 * TAU, d = dirA(a, 0.11); s.add(G.box(0.07, 0.05, 0.015), { c: pal.dark, p: [d[0], 0, d[1]], r: [0, a + 0.5, 0] }); } });
    ctx.mover([0.08, 0.38, 0], [0, 1, 0], -1.4, (s) => { s.add(G.cyl(0.05, 0.06, 0.04, 8), { c: pal.dark }); s.add(G.box(0.08, 0.03, 0.03), { c: pal.main, p: [0.05, 0.03, 0], metal: 1 }); s.add(G.sph(0.016, 5, 3), { c: 0x9FE8FF, g: 2, p: [0.095, 0.03, 0] }); });
    ctx.muzzle = [0.56, 0.33, 0.3];
  });

  arch('foundry.hero3', { rarity: 5, band: ['hidden'], hero: true, name: 'Crucible', desc: 'Hidden molten forge: a brass crucible brimming with glowing metal on a tripod, ringed by a turning gear.' }, (ctx) => {
    const { k, pal } = ctx;
    for (let i = 0; i < 3; i++) { const a = i / 3 * TAU + PI / 3, d = dirA(a, 0.27); k.add(G.cyl(0.045, 0.06, 0.3, 6), { c: pal.dark, p: [d[0], 0.15, d[1]], metal: 0.4 }); k.add(G.box(0.1, 0.04, 0.1), { c: pal.main, p: [d[0], 0.31, d[1]], r: [0, a, 0], metal: 1 }); }
    k.add(G.lathe([[0.0, 0.16], [0.17, 0.17], [0.29, 0.26], [0.33, 0.4], [0.31, 0.47], [0.28, 0.47]], 14), { c: pal.main, metal: 1 });
    k.add(G.tor(0.31, 0.022, 4, 20), Object.assign({ p: [0, 0.44, 0], r: HORIZ }, ctx.trim(0)));
    k.add(G.cyl(0.285, 0.285, 0.012, 16), { c: 0xFF9A30, g: ctx.glow * 0.6, p: [0, 0.445, 0] });
    for (let i = 0; i < 5; i++) { const d = dirA(i * 1.3 + 0.2, 0.08 + (i % 3) * 0.06); k.add(G.box(0.05 + (i % 2) * 0.03, 0.012, 0.04), { c: 0x3A2418, p: [d[0], 0.453, d[1]], r: [0, i, 0] }); }
    k.add(G.box(0.16, 0.04, 0.09), { c: pal.main, p: [0.36, 0.44, 0], r: [0, 0, -0.25], metal: 1 });
    k.add(G.cyl(0.018, 0.024, 0.28, 6), { c: 0xFF9A30, g: ctx.glow * 0.7, p: [0.45, 0.28, 0] });
    k.add(G.cyl(0.07, 0.07, 0.01, 10), { c: 0xFF8A3A, g: ctx.glow * 0.8, p: [0.45, 0.13, 0] });
    for (const s of [-1, 1]) k.add(G.tor(0.12, 0.022, 4, 10, PI), { c: pal.sec, p: [-0.24, 0.26, s * 0.18], r: [0, s * 0.6, PI / 2], metal: 0.4 });
    ctx.mover([0, 0.08, 0], [0, 1, 0], 0.55, (s) => {
      s.add(G.tor(0.42, 0.03, 4, 32), { c: pal.main, r: HORIZ, metal: 1 });
      for (let i = 0; i < 14; i++) { const a = i / 14 * TAU, d = dirA(a, 0.46); s.add(G.box(0.07, 0.045, 0.05), { c: pal.main, p: [d[0], 0, d[1]], r: [0, a, 0], metal: 1 }); }
      for (let i = 0; i < 4; i++) { const d = dirA(i / 4 * TAU, 0.42); s.add(G.sph(0.022, 5, 3), { c: pal.glow, g: ctx.glow, p: [d[0], 0.03, d[1]] }); }
    });
    ctx.muzzle = [0.45, 0.42, 0];
  });

  arch('foundry.hero4', { rarity: 5, band: ['hidden'], hero: true, name: 'Gyre Lancer', desc: 'Hidden spinning quad-lance cradled in two gyroscope rings on a round track.' }, (ctx) => {
    const { k, pal } = ctx;
    k.add(G.tor(0.31, 0.05, 4, 20), { c: pal.dark, p: [0, 0.05, 0], r: HORIZ, metal: 0.3 });
    k.add(G.cyl(0.25, 0.27, 0.06, 16), { c: pal.main, p: [0, 0.05, 0], metal: 1 });
    k.add(G.tor(0.25, 0.012, 3, 24), Object.assign({ p: [0, 0.085, 0], r: HORIZ }, ctx.trim(0)));
    for (let i = 0; i < 8; i++) { const d = dirA(i / 8 * TAU, 0.31); k.add(G.box(0.05, 0.025, 0.11), { c: 0x232833, p: [d[0], 0.1, d[1]], r: [0, i / 8 * TAU, 0] }); }
    k.add(G.cyl(0.07, 0.12, 0.22, 8), { c: pal.dark, p: [0, 0.19, 0], metal: 0.4 });
    for (const s of [-1, 1]) k.add(G.box(0.06, 0.2, 0.04), { c: pal.main, p: [0, 0.3, s * 0.27], metal: 1 });
    k.add(G.box(0.2, 0.12, 0.14), { c: pal.dark, p: [-0.12, 0.36, 0] });
    k.add(G.box(0.012, 0.08, 0.1), { c: pal.glow, g: ctx.glow, p: [-0.225, 0.36, 0] });
    ctx.mover([0, 0.36, 0], [1, 0, 0], 9, (s) => {
      for (let i = 0; i < 4; i++) { const a = i / 4 * TAU; s.add(G.cyl(0.024, 0.028, 0.7, 7), { c: pal.dark, p: [0.27, Math.cos(a) * 0.055, Math.sin(a) * 0.055], r: AX.x, metal: 0.6 }); }
      s.add(G.cyl(0.03, 0.03, 0.72, 6), { c: pal.glow, g: ctx.glow * 0.7, p: [0.28, 0, 0], r: AX.x });
      for (const x of [0.1, 0.4, 0.6]) s.add(G.cyl(0.085, 0.085, 0.03, 8), { c: pal.main, p: [x, 0, 0], r: AX.x, metal: 1 });
    });
    ctx.mover([0, 0.36, 0], [0, 0, 1], 1.4, (s) => { s.add(G.tor(0.25, 0.016, 3, 28), { c: pal.main, r: [0, 0, 0], metal: 1 }); s.add(G.sph(0.02, 5, 3), { c: pal.glow, g: ctx.glow, p: [0.25, 0, 0] }); });
    ctx.mover([0, 0.36, 0], [0, 1, 0], -0.8, (s) => { s.add(G.tor(0.29, 0.014, 3, 28), { c: pal.sec, r: [PI / 2 + 0.3, 0, 0], metal: 0.5 }); });
    ctx.muzzle = [0.64, 0.36, 0];
  });

  arch('verdant.hero1', { rarity: 6, band: ['mythic'], hero: true, name: 'Elder Canopy', desc: 'Mythic world-tree: twisted trunk, layered moss canopies, hanging glow fruit and wide roots.' }, (ctx) => {
    const { k, pal } = ctx;
    mound(ctx, 0.3, 0.07);
    for (let i = 0; i < 6; i++) { const a = i / 6 * TAU + 0.2, d = dirA(a, 0.27); k.add(G.cone(0.06, 0.34, 5), { c: pal.main, p: [d[0], 0.035, d[1]], r: [0, a, -PI / 2 + 0.1], order: 'YXZ', s: [1, 1, 0.7] }); }
    k.add(G.cyl(0.1, 0.15, 0.22, 7), { c: pal.main, p: [0, 0.11, 0], r: [0, 0.3, 0] });
    k.add(G.cyl(0.08, 0.1, 0.2, 7), { c: pal.main, p: [0.01, 0.31, 0], r: [0.08, 0.8, 0] });
    k.add(G.cyl(0.06, 0.08, 0.16, 7), { c: pal.main, p: [0.02, 0.48, 0], r: [-0.06, 1.3, 0] });
    k.add(G.tor(0.12, 0.016, 3, 14), Object.assign({ p: [0, 0.22, 0], r: HORIZ }, ctx.trim(0)));
    const pads = [[0, 0, 0.62, 0.27], [0.2, 0.6, 0.5, 0.18], [0.21, 2.6, 0.48, 0.17], [0.2, 4.4, 0.52, 0.18]];
    pads.forEach((p, i) => { const d = dirA(p[1], p[0]); if (i) strut(k, [0, 0.44, 0], [d[0], p[2] - 0.02, d[1]], 0.022, { c: pal.main }); k.add(G.ico(p[3], 1), { c: [0x6FA05A, 0x5E8F4E, 0x7DB066, 0x679A55][i], p: [d[0], p[2], d[1]], s: [1.25, 0.42, 1.25] }); });
    for (let i = 0; i < 8; i++) { const a = i / 8 * TAU + 0.3, d = dirA(a, 0.33 + (i % 2) * 0.05); k.add(G.cyl(0.004, 0.004, 0.08, 3), { c: pal.bone, p: [d[0], 0.43, d[1]] }); k.add(G.sph(0.035, 6, 4), { c: pal.glow, g: ctx.glow, p: [d[0], 0.38, d[1]] }); }
    for (let i = 0; i < 5; i++) { const d = dirA(i * 1.25, 0.12); k.add(G.sph(0.03, 5, 3), { c: pal.bone, p: [d[0], 0.74, d[1]] }); }
    ctx.mover([0, 0.3, 0], [0, 1, 0], 0.45, (s) => { for (let i = 0; i < 8; i++) { const d = dirA(i / 8 * TAU, 0.47); s.add(G.sph(0.022, 5, 3), { c: 0xFFE9A0, g: ctx.glow, p: [d[0], (i % 3) * 0.05, d[1]] }); } });
    ctx.mover([0, 0.8, 0], [0, 1, 0], -0.3, (s) => { for (let i = 0; i < 5; i++) leaf(s, i / 5 * TAU, 0.07, 0, 0.1, 0.04, 0.7, pal.bone); s.add(G.sph(0.035, 6, 4), { c: pal.glow, g: ctx.glow * 1.2, p: [0, 0.03, 0] }); });
    ctx.muzzle = [0, 0.75, 0];
  });

  arch('verdant.hero2', { rarity: 5, band: ['hidden'], hero: true, name: 'Bramble Matriarch', desc: 'Hidden brood pod with three curling thorn vines: a triskelion outline.' }, (ctx) => {
    const { k, pal } = ctx;
    mound(ctx, 0.24, 0.06);
    k.add(G.sph(0.17, 10, 8), { c: pal.main, p: [0, 0.24, 0], s: [1, 1.2, 1] });
    for (const y of [0.18, 0.3]) k.add(G.tor(0.16 - (y - 0.18) * 0.3, 0.02, 3, 14), { c: pal.sec, p: [0, y, 0], r: HORIZ });
    for (let i = 0; i < 3; i++) { const d = dirA(i / 3 * TAU, 0.11); k.add(G.sph(0.03, 6, 4), { c: pal.glow, g: ctx.glow, p: [d[0], 0.38, d[1]] }); }
    k.add(G.tor(0.2, 0.012, 3, 18), Object.assign({ p: [0, 0.07, 0], r: HORIZ }, ctx.trim(0)));
    for (let i = 0; i < 3; i++) {
      const a0 = i / 3 * TAU;
      for (let j = 0; j < 8; j++) {
        const t = j / 7, a = a0 + t * 1.8, d = dirA(a, 0.14 + t * 0.3), y = 0.1 + Math.sin(t * PI) * 0.14, rr = 0.065 * (1 - t * 0.55);
        k.add(G.sph(rr, 7, 5), { c: j % 2 ? pal.sec : pal.main, p: [d[0], y, d[1]] });
        if (j % 2 === 1) { const e = dirA(a + 0.3, 0.14 + t * 0.3 + rr); k.add(G.cone(0.018, 0.08, 4), { c: pal.bone, p: [e[0], y + 0.02, e[1]], r: [0, a - 0.9, -PI / 2], order: 'YXZ' }); }
        if (j === 7) k.add(G.sph(0.04, 6, 4), { c: pal.glow, g: ctx.glow * 1.2, p: [d[0], y + 0.04, d[1]] });
      }
    }
    ctx.mover([0, 0.43, 0], [0, 1, 0], -0.8, (s) => { for (let i = 0; i < 9; i++) { const a = i / 9 * TAU, d = dirA(a, 0.12); s.add(G.cone(0.016, 0.09, 4), { c: pal.bone, p: [d[0], 0, d[1]], r: [0, a, -0.9], order: 'YXZ' }); } });
    ctx.muzzle = [0, 0.42, 0];
  });

  arch('verdant.hero3', { rarity: 5, band: ['hidden'], hero: true, name: 'Lantern Moth', desc: 'Hidden great moth hovering over a stump, glowing eyespots on four broad wings.' }, (ctx) => {
    const { k, pal } = ctx;
    k.add(G.cyl(0.09, 0.13, 0.14, 7), { c: pal.main, p: [0, 0.07, 0] });
    k.add(G.hemi(0.1, 7, 3), { c: pal.sec, p: [0, 0.14, 0], s: [1, 0.4, 1] });
    const y = 0.36;
    k.add(G.sph(0.07, 8, 6), { c: pal.main, p: [0.02, y, 0], s: [1.4, 1, 1] });
    k.add(G.sph(0.06, 8, 6), { c: pal.bone, p: [-0.15, y - 0.01, 0], s: [2.2, 0.9, 0.9] });
    for (let i = 0; i < 3; i++) k.add(G.tor(0.052 - i * 0.006, 0.01, 3, 10), { c: pal.main, p: [-0.1 - i * 0.07, y - 0.01, 0], r: AROUND_X });
    k.add(G.sph(0.045, 7, 5), { c: pal.main, p: [0.12, y + 0.01, 0] });
    for (const s of [-1, 1]) {
      k.add(G.sph(0.012, 4, 3), { c: pal.glow, g: ctx.glow, p: [0.155, y + 0.03, s * 0.025] });
      strut(k, [0.13, y + 0.04, s * 0.02], [0.26, y + 0.14, s * 0.1], 0.006, { c: pal.bone });
      k.add(G.sph(0.05, 5, 3), { c: pal.bone, p: [0.26, y + 0.14, s * 0.1], s: [0.5, 0.15, 1], r: [0, -s * 0.5, 0] });
      k.add(G.sph(0.2, 10, 5), { c: 0xC7B28A, p: [0.02, y + 0.02, s * 0.24], s: [0.8, 0.07, 1.4], r: [s * 0.12, s * 0.6, 0] });
      k.add(G.cyl(0.055, 0.055, 0.012, 14), { c: pal.glow, g: ctx.glow, p: [0.06, y + 0.045, s * 0.3] });
      k.add(G.tor(0.068, 0.014, 3, 14), { c: pal.main, p: [0.06, y + 0.045, s * 0.3], r: HORIZ });
      k.add(G.tor(0.21, 0.01, 3, 20, PI * 0.9), Object.assign({ p: [0.04, y + 0.025, s * 0.24], r: [PI / 2, 0, s > 0 ? PI * 1.05 : -0.05], s: [1.05, 1.35, 1] }, ctx.trim(0)));
      k.add(G.sph(0.14, 8, 4), { c: pal.sec, p: [-0.15, y, s * 0.17], s: [1.0, 0.07, 1.1], r: [s * 0.1, -s * 0.6, 0] });
      k.add(G.sph(0.03, 5, 3), { c: pal.glow, g: ctx.glow * 0.8, p: [-0.2, y + 0.015, s * 0.22], s: [1, 0.3, 1] });
    }
    ctx.mover([0, 0.3, 0], [0, 1, 0], 0.9, (s) => { for (let i = 0; i < 6; i++) { const d = dirA(i / 6 * TAU, 0.42); s.add(G.sph(0.018, 5, 3), { c: 0xF2FFB0, g: ctx.glow, p: [d[0], (i % 3) * 0.06 - 0.06, d[1]] }); } });
    ctx.muzzle = [0.16, y, 0];
  });

  arch('verdant.hero4', { rarity: 5, band: ['hidden'], hero: true, name: 'Hydra Bulb', desc: 'Hidden root mound raising three long necks with glowing-mouthed bulb heads fanned forward.' }, (ctx) => {
    const { k, pal } = ctx;
    mound(ctx, 0.33, 0.09);
    k.add(G.tor(0.28, 0.012, 3, 20), Object.assign({ p: [0, 0.05, 0], r: HORIZ }, ctx.trim(0)));
    const heads = [[-0.62, 0.42], [0, 0.56], [0.62, 0.42]];
    heads.forEach((hd) => {
      const a = hd[0];
      let last = null;
      for (let j = 0; j < 7; j++) {
        const t = j / 6, d = dirA(a, -0.1 + t * 0.36), y = 0.08 + Math.sin(t * PI * 0.5) * hd[1];
        k.add(G.sph(0.062 - t * 0.016, 7, 5), { c: j % 2 ? pal.sec : pal.main, p: [d[0], y, d[1]] });
        last = [d[0], y, d[1]];
      }
      const hd2 = dirA(a, 0.08);
      k.add(G.sph(0.085, 8, 6), { c: pal.sec, p: [last[0] + hd2[0], last[1] + 0.03, last[2] + hd2[1]], s: [1.35, 0.9, 1], r: [0, a, 0] });
      const m = dirA(a, 0.19);
      k.add(G.sph(0.04, 6, 4), { c: pal.glow, g: ctx.glow * 1.2, p: [last[0] + m[0], last[1] + 0.03, last[2] + m[1]] });
      for (const s of [-1, 1]) { const f = dirA(a + s * 0.5, 0.17); k.add(G.cone(0.014, 0.06, 4), { c: pal.bone, p: [last[0] + f[0], last[1] + 0.0, last[2] + f[1]], r: [0, a, -PI / 2 - 0.3], order: 'YXZ' }); }
      const ey = dirA(a + PI / 2, 0.04);
      for (const s of [-1, 1]) k.add(G.sph(0.012, 4, 3), { c: pal.glow, g: ctx.glow, p: [last[0] + hd2[0] + ey[0] * s, last[1] + 0.08, last[2] + hd2[1] + ey[1] * s] });
    });
    ctx.mover([0, 0.12, 0], [0, 1, 0], 0.3, (s) => { for (let i = 0; i < 6; i++) leaf(s, i / 6 * TAU, 0.26, 0, 0.13, 0.05, 0.35, i % 2 ? pal.bone : pal.sec); });
    ctx.muzzle = [0.3, 0.64, 0];
  });

  arch('lumen.hero1', { rarity: 6, band: ['mythic'], hero: true, name: 'Aurora Engine', desc: 'Mythic radiant core inside three crossing glass rings and an orbit of shards, on a heavy octagonal mount.' }, (ctx) => {
    const { k, pal } = ctx;
    k.add(G.ext(regPoly(8, 0.36, 0.36, PI / 8), 0.08, 0.015), { c: pal.dark, metal: 0.5 });
    k.add(G.tor(0.33, 0.014, 3, 8), Object.assign({ p: [0, 0.1, 0], r: [PI / 2, 0, PI / 8] }, ctx.trim(0)));
    for (let i = 0; i < 4; i++) { const a = PI / 4 + i * PI / 2, d = dirA(a, 0.3); k.add(G.cyl(0.025, 0.06, 0.3, 4), { c: pal.dark, p: [d[0], 0.24, d[1]], metal: 0.5 }); k.add(G.oct(0.03), { c: pal.glow, g: ctx.glow, p: [d[0], 0.41, d[1]] }); }
    k.add(G.cyl(0.06, 0.12, 0.2, 8), { c: pal.dark, p: [0, 0.18, 0], metal: 0.5 });
    k.add(G.oct(0.16), { c: 0xE9F6FF, g: ctx.glow * 1.1, p: [0, 0.46, 0], s: [1, 1.45, 1] });
    ctx.mover([0, 0.46, 0], [0, 1, 0], 0.8, (s) => { s.add(G.tor(0.3, 0.02, 4, 32), { c: pal.main, glass: 1, r: HORIZ }); for (let i = 0; i < 4; i++) { const d = dirA(i / 4 * TAU, 0.3); s.add(G.oct(0.026), { c: pal.glow, g: ctx.glow, p: [d[0], 0, d[1]] }); } });
    ctx.mover([0, 0.46, 0], [0, 1, 0], -0.6, (s) => { s.add(G.tor(0.37, 0.016, 4, 32), { c: pal.sec, glass: 1 }); s.add(G.oct(0.03), { c: lerpHex(pal.glow, 0xFFFFFF, 0.3), g: ctx.glow, p: [0, 0.37, 0] }); });
    ctx.mover([0, 0.46, 0], [0.35, 1, 0.2], 1.3, (s) => { s.add(G.tor(0.44, 0.012, 3, 36), { c: pal.glow, g: ctx.glow * 0.6, r: ringNormal([0.35, 1, 0.2]) }); });
    ctx.mover([0, 0.3, 0], [0, 1, 0], 0.4, (s) => { for (let i = 0; i < 8; i++) { const d = dirA(i / 8 * TAU, 0.52); s.add(G.oct(0.04), { c: pal.main, glass: 1, p: [d[0], (i % 2) * 0.08, d[1]], s: [0.6, 1.6, 0.6] }); s.add(G.oct(0.013), { c: pal.glow, g: ctx.glow, p: [d[0], (i % 2) * 0.08 + 0.075, d[1]] }); } });
    ctx.muzzle = [0, 0.46, 0];
  });

  arch('lumen.hero2', { rarity: 5, band: ['hidden'], hero: true, name: 'Null Cantor', desc: 'Hidden hovering glass choir-bell with a glowing mouth, ringing tone ripples and a rotating target bracket that marks enemies.' }, (ctx) => {
    const { k, pal } = ctx;
    k.add(G.tor(0.3, 0.04, 4, 24), { c: pal.dark, p: [0, 0.04, 0], r: HORIZ, metal: 0.5 });
    for (let i = 0; i < 3; i++) { const d = dirA(i / 3 * TAU + PI / 2, 0.3); k.add(G.cyl(0.035, 0.05, 0.09, 6), { c: pal.dark, p: [d[0], 0.07, d[1]] }); k.add(G.oct(0.025), { c: pal.glow, g: ctx.glow, p: [d[0], 0.14, d[1]] }); }
    k.add(G.cyl(0.22, 0.22, 0.008, 24), { c: pal.glow, g: ctx.glow * 0.25, p: [0, 0.012, 0] });
    for (const R of [0.12, 0.18]) k.add(G.tor(R, 0.006, 3, 24), { c: pal.glow, g: ctx.glow * 0.8, p: [0, 0.02, 0], r: HORIZ });
    const prof = [[0.29, 0.3], [0.275, 0.33], [0.21, 0.42], [0.175, 0.54], [0.165, 0.66], [0.13, 0.75], [0.06, 0.8], [0.0, 0.81]];
    k.add(G.lathe(prof, 16), { c: pal.main, glass: 1 });
    k.add(G.tor(0.28, 0.016, 4, 32), Object.assign({ p: [0, 0.305, 0], r: HORIZ }, ctx.trim(0)));
    k.add(G.tor(0.2, 0.008, 3, 28), { c: pal.glow, g: ctx.glow, p: [0, 0.445, 0], r: HORIZ });
    k.add(G.tor(0.168, 0.008, 3, 28), { c: pal.glow, g: ctx.glow * 0.8, p: [0, 0.6, 0], r: HORIZ });
    k.add(G.tor(0.05, 0.016, 4, 12), { c: pal.main, glass: 1, p: [0, 0.85, 0] });
    k.add(G.sph(0.065, 8, 6), { c: 0xEAF7FF, g: ctx.glow * 1.3, p: [0, 0.25, 0] });
    ctx.mover([0, 0.55, 0], [0, 1, 0], 1.1, (s) => { for (let i = 0; i < 4; i++) { const d = dirA(i / 4 * TAU, 0.38); s.add(G.oct(0.04), { c: pal.main, glass: 1, p: [d[0], ((i % 2) - 0.5) * 0.12, d[1]], s: [0.7, 1.5, 0.7] }); s.add(G.oct(0.016), { c: pal.glow, g: ctx.glow, p: [d[0], ((i % 2) - 0.5) * 0.12, d[1]] }); } });
    ctx.mover([0, 0.09, 0], [0, 1, 0], -0.7, (s) => { for (let i = 0; i < 4; i++) { const a = i / 4 * TAU + PI / 4; const d = dirA(a, 0.42); s.add(G.box(0.1, 0.014, 0.022), { c: 0xC49BFF, g: ctx.glow * 0.9, p: [d[0], 0, d[1]], r: [0, a + PI / 2, 0] }); const e = dirA(a - 0.13, 0.39); s.add(G.box(0.022, 0.014, 0.07), { c: 0xC49BFF, g: ctx.glow * 0.9, p: [e[0], 0, e[1]], r: [0, a + PI / 2, 0] }); } });
    ctx.muzzle = [0, 0.3, 0];
  });

  arch('lumen.hero3', { rarity: 5, band: ['hidden'], hero: true, name: 'Glass Orrery', desc: 'Hidden orrery: a small sun on a tripod with three tilted glass orbits carrying crystal planets.' }, (ctx) => {
    const { k, pal } = ctx;
    for (let i = 0; i < 3; i++) { const a = i / 3 * TAU + 0.3, d = dirA(a, 0.32); strut(k, [d[0], 0.0, d[1]], [0, 0.2, 0], 0.02, { c: pal.dark, metal: 0.5 }); k.add(G.cyl(0.04, 0.05, 0.02, 6), { c: pal.dark, p: [d[0], 0.01, d[1]] }); }
    k.add(G.sph(0.05, 8, 6), { c: pal.dark, p: [0, 0.2, 0], metal: 0.5 });
    k.add(G.tor(0.3, 0.01, 3, 24), Object.assign({ p: [0, 0.03, 0], r: HORIZ }, ctx.trim(0)));
    k.add(G.cyl(0.012, 0.012, 0.22, 5), { c: pal.dark, p: [0, 0.31, 0] });
    k.add(G.ico(0.09, 1), { c: 0xFFF1E0, g: ctx.glow * 1.1, p: [0, 0.44, 0] });
    const orbits = [[0.22, [0, 1, 0], 1.3, 0.05], [0.31, [0.45, 1, 0], -0.9, 0.06], [0.4, [0, 1, 0.6], 0.6, 0.045]];
    orbits.forEach((o, i) => {
      ctx.mover([0, 0.44, 0], o[1], o[2], (s) => {
        s.add(G.tor(o[0], 0.01, 3, 32), { c: pal.main, glass: 1, r: ringNormal(o[1]) });
        const n = new T.Vector3().fromArray(o[1]).normalize(), u = new T.Vector3(1, 0, 0).cross(n).normalize().multiplyScalar(o[0]);
        if (u.lengthSq() < 1e-6) u.set(0, 0, o[0]);
        s.add(G.oct(o[3]), { c: i === 1 ? pal.sec : pal.main, glass: 1, p: [u.x, u.y, u.z] });
        s.add(G.oct(o[3] * 0.4), { c: [0x7FD8FF, 0xC49BFF, 0xFFD36B][i], g: ctx.glow, p: [u.x * 1.0, u.y + o[3] * 1.2, u.z] });
      });
    });
    ctx.muzzle = [0, 0.44, 0];
  });

  // ------------------------------------------------------------------ unit builder
  const unitCache = new Map();
  /**
   * buildUnit(look, rarity) -> model
   * model = { id, rarity, geometry, spinners:[{geometry, axis:[x,y,z], speed, offset:[x,y,z]}],
   *           height, radius, muzzle:[x,y,z], plinth:true,
   *           halo:{y, r}|null, glow:{color, r, i}|null, aura:{kind, rate, color}|null, light:bool }
   */
  function buildUnit(look, rarity) {
    look = typeof look === 'string' ? { archetype: look } : (look || {});
    const id = ARCH[look.archetype] ? look.archetype : 'foundry.plinker';
    const ri = rarityIndex(rarity === undefined ? (CATALOG.find((c) => c.id === id) || {}).rarity || 0 : rarity);
    const key = id + '|' + (look.variant | 0) + '|' + ri + '|' + (look.tint === undefined ? '' : look.tint);
    if (unitCache.has(key)) return unitCache.get(key);
    const hero = /\.hero\d/.test(id);
    const ctx = makeCtx(id, look, ri, hero);
    ARCH[id](ctx);
    const geometry = ctx.k.build();
    let top = geometry.boundingBox.max.y, rad = 0;
    const bb = geometry.boundingBox;
    rad = Math.max(Math.abs(bb.min.x), bb.max.x, Math.abs(bb.min.z), bb.max.z);
    ctx.spinners.forEach((s) => { s.geometry.computeBoundingBox(); top = Math.max(top, s.offset[1] + s.geometry.boundingBox.max.y); });
    const mz = new T.Vector3().fromArray(ctx.muzzle).applyMatrix4(ctx.k.root);
    const rc = RARITY_COLOR[ri];
    const model = {
      id, rarity: ri, rarityName: RARITY[ri], geometry, spinners: ctx.spinners,
      height: top, radius: rad, muzzle: [mz.x, mz.y, mz.z], plinth: true,
      halo: ri === 4 ? { y: top + 0.08, r: 0.3 } : (ri >= 5 ? { y: top + 0.1, r: 0.34 } : null),
      glow: ri === 3 ? { color: rc, r: 0.62, i: 0.45 } : ri === 4 ? { color: rc, r: 0.72, i: 0.6 } : ri === 5 ? { color: rc, r: 0.85, i: 0.75 } : ri === 6 ? { color: rc, r: 1.35, i: 1.15 } : null,
      aura: ri === 4 ? { kind: 'spark', rate: 2.2, color: rc } : ri === 5 ? { kind: 'mote', rate: 3.5, color: rc } : ri === 6 ? { kind: 'ember', rate: 7, color: MYTHIC_COLOR2 } : null,
      light: ri === 6,
    };
    unitCache.set(key, model);
    return model;
  }

  /** rotY that makes a model (facing +X) face direction (dx, dz). */
  function aimAngle(dx, dz) { return Math.atan2(-dz, dx); }
  /** world-space muzzle position of a model placed at (x,y,z) with rotY and uniform scale. */
  function muzzleWorld(model, x, y, z, rotY, scale, out) {
    const m = model.muzzle, s = scale || 1, c = Math.cos(rotY), sn = Math.sin(rotY);
    out.x = x + (m[0] * c + m[2] * sn) * s; out.y = y + m[1] * s; out.z = z + (-m[0] * sn + m[2] * c) * s;
    return out;
  }

  // ------------------------------------------------------------------ enemies ("Drift")
  const ENEMY_KINDS = ['drone', 'skitter', 'hulk', 'swarmling', 'mender', 'warded', 'boss'];
  const enemyCache = new Map();
  /**
   * buildEnemy(kind) -> { kind, geometry, spinners, rim:{r, y}, shell:geometry|null, height, radius }
   * Faces +X (direction of travel). Base at y = 0 (the track floor). Armor rim: draw the shared
   * fxGeometry('rim') scaled by rim.r with per-instance colour ARMOR_COLOR[armor].
   * shell (Warded only) is drawn with additiveMaterial({fresnel:true}), iFx.x = opacity (flicker on hit).
   */
  function buildEnemy(kind) {
    if (enemyCache.has(kind)) return enemyCache.get(kind);
    const k = new Kit(); k.aoBase = 0;
    const spinners = [];
    const E = C.ember, H = C.hull, H2 = C.hull2;
    const eye = (p, s, r) => k.add(G.box(s[0], s[1], s[2]), { c: E, g: 1.05, p, r });
    let rim = { r: 0.3, y: 0.015 }, shell = null;
    const spin = (pivot, axis, speed, fn) => { const sk = new Kit(); sk.ao = false; fn(sk); spinners.push({ geometry: sk.build(), axis, speed, offset: pivot }); };
    switch (kind) {
      case 'skitter':
        k.add(G.ext([[0.3, 0], [-0.18, -0.18], [-0.1, 0], [-0.18, 0.18]], 0.06, 0.01), { c: H2, p: [0, 0.07, 0] });
        k.add(G.ext([[0.2, 0], [-0.1, -0.09], [-0.06, 0], [-0.1, 0.09]], 0.04), { c: H, p: [0, 0.14, 0] });
        for (const s of [-1, 1]) {
          strut(k, [0.06, 0.1, s * 0.07], [0.16, 0.0, s * 0.24], 0.012, { c: H });
          strut(k, [-0.08, 0.1, s * 0.08], [-0.04, 0.0, s * 0.26], 0.012, { c: H });
          eye([0.17, 0.155, s * 0.035], [0.07, 0.018, 0.022], [0, s * 0.45, 0]);
        }
        rim = { r: 0.27, y: 0.012 };
        break;
      case 'hulk':
        k.add(G.box(0.5, 0.2, 0.42), { c: H2, p: [0, 0.16, 0] });
        k.add(G.box(0.38, 0.08, 0.32), { c: H, p: [-0.02, 0.3, 0] });
        k.add(G.box(0.1, 0.06, 0.34), { c: H2, p: [0.2, 0.27, 0], r: [0, 0, -0.6] });
        for (const s of [-1, 1]) {
          k.add(G.box(0.42, 0.17, 0.05), { c: H, p: [-0.01, 0.16, s * 0.235] });
          for (let i = 0; i < 3; i++) k.add(G.box(0.1, 0.02, 0.055), { c: 0x34373F, p: [-0.14 + i * 0.13, 0.25, s * 0.235] });
          for (const x of [-0.16, 0.16]) k.add(G.cyl(0.055, 0.07, 0.08, 6), { c: H, p: [x, 0.04, s * 0.17] });
          k.add(G.box(0.03, 0.03, 0.08), { c: E, g: 0.9, p: [-0.255, 0.2, s * 0.1] });
        }
        eye([0.255, 0.21, 0], [0.025, 0.035, 0.28]);
        rim = { r: 0.4, y: 0.012 };
        break;
      case 'swarmling':
        k.add(G.cyl(0.13, 0.1, 0.05, 3), { c: H2, p: [0, 0.08, 0], r: [0, PI / 2, 0] });
        k.add(G.cyl(0.06, 0.08, 0.03, 3), { c: H, p: [-0.01, 0.12, 0], r: [0, PI / 2, 0] });
        k.add(G.sph(0.028, 5, 4), { c: E, g: 1.05, p: [0.05, 0.13, 0] });
        rim = { r: 0.15, y: 0.01 };
        break;
      case 'mender':
        k.add(G.cyl(0.24, 0.19, 0.09, 10), { c: H2, p: [0, 0.12, 0] });
        k.add(G.hemi(0.15, 10, 4), { c: H, p: [0, 0.165, 0], s: [1, 0.55, 1] });
        k.add(G.tor(0.3, 0.022, 4, 28), { c: 0xBFF5CC, g: 1.15, p: [0, 0.13, 0], r: HORIZ });
        for (let i = 0; i < 3; i++) { const d = dirA(i / 3 * TAU + PI / 3, 0.3); k.add(G.box(0.07, 0.06, 0.07), { c: H2, p: [d[0], 0.13, d[1]], r: [0, i, 0] }); k.add(G.sph(0.018, 4, 3), { c: 0x7CFF9A, g: 1.4, p: [d[0], 0.17, d[1]] }); }
        eye([0.2, 0.17, 0], [0.04, 0.025, 0.1]);
        rim = { r: 0.32, y: 0.012 };
        break;
      case 'warded':
        k.add(G.cyl(0.22, 0.18, 0.08, 6), { c: H2, p: [0, 0.12, 0], r: [0, PI / 6, 0] });
        k.add(G.cyl(0.14, 0.2, 0.05, 6), { c: H, p: [0, 0.185, 0], r: [0, PI / 6, 0] });
        for (const s of [-1, 1]) eye([0.17, 0.18, s * 0.05], [0.05, 0.02, 0.03], [0, s * 0.3, 0]);
        {
          const sk = new Kit(); sk.ao = false;
          sk.add(G.cyl(0.33, 0.37, 0.3, 6), { c: 0x7FD8FF, p: [0, 0.16, 0], r: [0, PI / 6, 0] });
          shell = sk.build();
        }
        rim = { r: 0.3, y: 0.012 };
        break;
      case 'boss':
        k.add(G.cyl(0.55, 0.5, 0.12, 14), { c: H2, p: [0, 0.08, 0] });
        k.add(G.cyl(0.42, 0.52, 0.18, 14), { c: H, p: [0, 0.22, 0] });
        k.add(G.hemi(0.37, 14, 5), { c: H2, p: [0, 0.31, 0], s: [1, 0.62, 1] });
        for (let i = 0; i < 6; i++) {
          const a = i / 6 * TAU + PI / 6, d = dirA(a, 0.27), lean = 0.35;
          k.add(G.cone(0.065, 0.3, 5), { c: H, p: [d[0] * 1.15, 0.5, d[1] * 1.15], r: [0, a, -lean], order: 'YXZ' });
          const t = dirA(a, 0.27 + Math.sin(lean) * 0.16);
          k.add(G.sph(0.022, 4, 3), { c: E, g: 1.4, p: [t[0] * 1.15, 0.5 + Math.cos(lean) * 0.15, t[1] * 1.15] });
        }
        eye([0.37, 0.36, 0], [0.04, 0.05, 0.09]);
        for (const s of [-1, 1]) eye([0.33, 0.3, s * 0.16], [0.04, 0.04, 0.08], [0, s * 0.4, 0]);
        for (let i = 0; i < 8; i++) { const d = dirA(i / 8 * TAU, 0.5); k.add(G.box(0.08, 0.03, 0.05), { c: 0x34373F, p: [d[0], 0.15, d[1]], r: [0, i / 8 * TAU, 0] }); }
        spin([0, 0.16, 0], [0, 1, 0], 0.35, (s) => {
          s.add(G.tor(0.74, 0.04, 4, 40), { c: H2, r: HORIZ });
          for (let i = 0; i < 8; i++) { const a = i / 8 * TAU, d = dirA(a, 0.74); s.add(G.box(0.16, 0.06, 0.11), { c: H, p: [d[0], 0, d[1]], r: [0, a + PI / 2, 0] }); s.add(G.box(0.05, 0.015, 0.02), { c: E, g: 1.3, p: [d[0], 0.035, d[1]], r: [0, a + PI / 2, 0] }); }
        });
        rim = { r: 0.6, y: 0.012 };
        break;
      default: // drone
        k.add(G.cyl(0.26, 0.2, 0.08, 12), { c: H2, p: [0, 0.12, 0] });
        k.add(G.cyl(0.17, 0.25, 0.04, 12), { c: H, p: [0, 0.18, 0] });
        k.add(G.hemi(0.13, 10, 4), { c: H2, p: [0, 0.2, 0], s: [1, 0.55, 1] });
        for (const s of [-1, 1]) k.add(G.box(0.12, 0.02, 0.08), { c: H, p: [-0.05, 0.12, s * 0.27] });
        eye([0.2, 0.185, 0], [0.05, 0.03, 0.12]);
        kind = ENEMY_KINDS.indexOf(kind) < 0 ? 'drone' : kind;
    }
    const geometry = k.build({ aoHeight: 0.25 });
    let top = geometry.boundingBox.max.y;
    spinners.forEach((s) => { s.geometry.computeBoundingBox(); top = Math.max(top, s.offset[1] + s.geometry.boundingBox.max.y); });
    const bb = geometry.boundingBox;
    const model = { kind, geometry, spinners, rim, shell, height: top, radius: Math.max(bb.max.x, -bb.min.x, bb.max.z, -bb.min.z, kind === 'boss' ? 0.78 : 0) };
    enemyCache.set(kind, model);
    return model;
  }

  // ------------------------------------------------------------------ plinth, capsule, beacon, gate
  let plinthModel = null;
  /** buildPlinth() -> { geometry, top } draw with material('pips'); per-instance iTint = rarity colour, iFx.z = pip count (1..7) */
  function buildPlinth() {
    if (plinthModel) return plinthModel;
    const k = new Kit(); k.ao = false;
    k.add(G.cyl(0.42, 0.45, 0.05, 28), { c: C.plinth, p: [0, 0.025, 0], metal: 0.15 });
    k.add(G.cyl(0.385, 0.405, 0.03, 28), { c: C.plinthTop, p: [0, 0.065, 0] });
    k.add(G.tor(0.42, 0.011, 4, 40), { c: 0xFFFFFF, tint: 1, g: 0.55, p: [0, 0.05, 0], r: HORIZ });
    k.add(G.tube(0.452, 0.452, 0.014, 28), { c: 0xFFFFFF, tint: 1, g: 0.3, p: [0, 0.028, 0] });
    const order = [0, 1, -1, 2, -2, 3, -3];
    for (let i = 0; i < 7; i++) {
      const th = order[i] * 0.2, R = 0.355;
      k.add(G.box(0.032, 0.02, 0.045), { c: 0xFFFFFF, tint: 1, g: 1.1, p: [Math.sin(th) * R, 0.084, Math.cos(th) * R], r: [0, th, 0], pip: i + 1 });
    }
    plinthModel = { geometry: k.build(), top: PLINTH_TOP };
    return plinthModel;
  }

  let capsuleModel = null;
  /** buildCapsule() -> { top, bottom, radius } two hemispheres pivoting at the capsule centre; seam bands are tinted (iTint) and glow. */
  function buildCapsule() {
    if (capsuleModel) return capsuleModel;
    const R = 0.33;
    const kt = new Kit(); kt.ao = false;
    kt.add(new T.SphereGeometry(R, 18, 6, 0, TAU, 0, PI / 2), { c: C.silver, metal: 1, p: [0, 0.012, 0] });
    kt.add(G.cyl(R * 1.01, R * 1.01, 0.022, 24), { c: 0xFFFFFF, tint: 1, g: 1.4, p: [0, 0.011, 0] });
    kt.add(G.cyl(0.07, 0.09, 0.04, 10), { c: C.brass, metal: 1, p: [0, R + 0.02, 0] });
    kt.add(G.tor(0.17, 0.012, 3, 24), { c: C.brass, metal: 1, p: [0, R * 0.78, 0], r: HORIZ });
    const kb = new Kit(); kb.ao = false;
    kb.add(new T.SphereGeometry(R, 18, 6, 0, TAU, PI / 2, PI / 2), { c: C.silver, metal: 1, p: [0, -0.012, 0] });
    kb.add(G.cyl(R * 1.01, R * 1.01, 0.022, 24), { c: 0xFFFFFF, tint: 1, g: 1.4, p: [0, -0.011, 0] });
    kb.add(G.cyl(0.1, 0.08, 0.03, 10), { c: C.gun, metal: 0.6, p: [0, -R - 0.005, 0] });
    capsuleModel = { top: kt.build(), bottom: kb.build(), radius: R };
    return capsuleModel;
  }

  let beaconModel = null;
  /**
   * buildBeacon() -> { base, facets, core:{geometry, offset, axis, speed}, crown:{...}, facetCount, height }
   * base: material('solid'); facets: material('facets') (lit while index <= LO.models.shared.uLevel.value).
   * Footprint 2 x 1 cells centred on the origin.
   */
  function buildBeacon() {
    if (beaconModel) return beaconModel;
    const k = new Kit(); k.aoBase = 0;
    k.add(G.ext(regPoly(8, 0.98, 0.48, PI / 8), 0.08, 0.025), { c: C.gun, metal: 0.4 });
    k.add(G.ext(regPoly(8, 0.76, 0.36, PI / 8), 0.07, 0.015), { c: C.brass, metal: 1, p: [0, 0.1, 0] });
    k.add(G.tor(1, 0.012, 3, 48), { c: C.fGlow, g: 1.0, p: [0, 0.105, 0], r: HORIZ, s: [0.9, 0.44, 1] });
    for (let i = 0; i < 4; i++) {
      const sx = i < 2 ? -1 : 1, sz = i % 2 ? -1 : 1;
      k.add(G.cyl(0.035, 0.07, 0.34, 4), { c: C.gun, p: [sx * 0.86, 0.17, sz * 0.3], r: [0, PI / 4, 0], metal: 0.4 });
      k.add(G.oct(0.03), { c: C.fGlow, g: 1.4, p: [sx * 0.86, 0.36, sz * 0.3] });
    }
    for (let i = 0; i < 6; i++) k.add(G.box(0.02, 0.012, 0.18), { c: C.dark, p: [-0.5 + i * 0.2, 0.175, 0] });
    k.add(G.cyl(0.2, 0.26, 0.14, 8), { c: C.gun, p: [0, 0.24, 0], metal: 0.5 });
    const base = k.build();

    const kf = new Kit(); kf.ao = false;
    const ord = [0, 6, 3, 9, 1, 7, 4, 10, 2, 8, 5, 11], rank = []; ord.forEach((v, i) => (rank[v] = i + 1));
    for (let i = 0; i < 12; i++) {
      const a = i / 12 * TAU, px = Math.cos(a) * 0.5, pz = Math.sin(a) * 0.24;
      const h = 0.8 + 0.25 * Math.abs(Math.cos(a)), lean = 0.2 + 0.1 * Math.abs(Math.cos(a));
      const inward = Math.atan2(pz, -px); // direction toward centre, as rotY
      const ax = [Math.cos(inward) * Math.sin(lean), Math.cos(lean), -Math.sin(inward) * Math.sin(lean)];
      kf.add(G.cyl(0.012, 0.075, h, 4), { c: 0xF6E2B8, g: 1.5, glass: 1, pip: rank[i], p: [px + ax[0] * h / 2, 0.17 + ax[1] * h / 2, pz + ax[2] * h / 2], r: [0, inward, -lean], order: 'YXZ' });
    }
    const facets = kf.build();

    const kc = new Kit(); kc.ao = false;
    kc.add(G.oct(0.16), { c: 0xFFE9C0, g: 2.4, s: [1, 3.4, 1] });
    for (const y of [-0.28, 0.28]) kc.add(G.tor(0.1, 0.012, 3, 14), { c: C.fGlow, g: 1.6, p: [0, y, 0], r: HORIZ });
    const kr = new Kit(); kr.ao = false;
    kr.add(G.tor(0.3, 0.02, 4, 28), { c: C.brass, metal: 1, r: HORIZ });
    for (let i = 0; i < 6; i++) { const d = dirA(i / 6 * TAU, 0.3); kr.add(G.oct(0.03), { c: C.fGlow, g: 1.6, p: [d[0], 0, d[1]] }); kr.add(G.cone(0.02, 0.1, 4), { c: C.brass, metal: 1, p: [d[0] * 1.15, 0.03, d[1] * 1.15], r: [0, i / 6 * TAU, -1.0], order: 'YXZ' }); }
    beaconModel = {
      base, facets, facetCount: 12, height: 1.5,
      core: { geometry: kc.build(), offset: [0, 0.78, 0], axis: [0, 1, 0], speed: 0.9 },
      crown: { geometry: kr.build(), offset: [0, 1.36, 0], axis: [0, 1, 0], speed: -0.45 },
    };
    return beaconModel;
  }

  let gateModel = null;
  /** buildGate() -> { geometry, span, height } arch spanning local Z (across the track); rotate so local X follows the track tangent. */
  function buildGate() {
    if (gateModel) return gateModel;
    const k = new Kit(); k.aoBase = 0;
    const hz = 0.8, ph = 0.78;
    for (const s of [-1, 1]) {
      k.add(G.box(0.3, 0.06, 0.32), { c: C.gun, p: [0, 0.03, s * hz] });
      k.add(G.box(0.2, ph, 0.22), { c: C.gun, p: [0, ph / 2, s * hz], metal: 0.3 });
      k.add(G.box(0.24, 0.05, 0.26), { c: C.brass, p: [0, ph + 0.02, s * hz], metal: 1 });
      for (const x of [-0.105, 0.105]) for (let i = 0; i < 3; i++) k.add(G.box(0.01, 0.07, 0.12), { c: C.ember, g: 1.5, p: [x, 0.16 + i * 0.2, s * hz] });
    }
    k.add(G.tor(hz, 0.075, 4, 18, PI), { c: C.gun, p: [0, ph, 0], r: [0, PI / 2, 0], metal: 0.4 });
    k.add(G.tor(hz, 0.03, 4, 18, PI), { c: C.brass, p: [0.08, ph, 0], r: [0, PI / 2, 0], metal: 1 });
    k.add(G.tor(hz, 0.03, 4, 18, PI), { c: C.brass, p: [-0.08, ph, 0], r: [0, PI / 2, 0], metal: 1 });
    k.add(G.tor(hz - 0.075, 0.016, 3, 18, PI), { c: C.ember, g: 1.6, p: [0, ph, 0], r: [0, PI / 2, 0] });
    k.add(G.box(0.16, 0.12, 0.16), { c: C.brass, p: [0, ph + hz + 0.02, 0], metal: 1 });
    k.add(G.oct(0.05), { c: C.ember, g: 2, p: [0, ph + hz + 0.13, 0] });
    gateModel = { geometry: k.build(), span: hz * 2, height: ph + hz + 0.15 };
    return gateModel;
  }

  // ------------------------------------------------------------------ projectiles and effect geometry
  const projCache = {};
  /** buildProjectile('kinetic'|'thermal'|'arc') -> geometry (faces +X). Draw additive (additiveMaterial) or solid. */
  function buildProjectile(type) {
    if (projCache[type]) return projCache[type];
    const k = new Kit(); k.ao = false;
    if (type === 'thermal') {
      k.add(G.ico(0.085, 0), { c: 0xFF6A2A, g: 3 });
      k.add(G.ico(0.055, 0), { c: 0xFFD08A, g: 3.5, p: [0.03, 0.01, 0] });
      k.add(G.cone(0.06, 0.22, 5), { c: 0xFF4A1C, g: 2.4, p: [-0.12, 0, 0], r: [0, 0, PI / 2] });
    } else if (type === 'arc') {
      k.add(G.oct(0.07), { c: 0x9FE8FF, g: 3.2 });
      k.add(G.tor(0.09, 0.012, 3, 10), { c: 0xC49BFF, g: 3, r: [0.6, 0, 0] });
      k.add(G.tor(0.09, 0.012, 3, 10), { c: 0xC49BFF, g: 3, r: [-0.6, 0.9, 0] });
    } else {
      k.add(G.oct(0.045), { c: 0xFFF3D0, g: 3.5, s: [6, 0.55, 0.55], p: [-0.12, 0, 0] });
      k.add(G.oct(0.03), { c: 0xFFFFFF, g: 4, s: [1.6, 1, 1] });
    }
    projCache[type] = k.build();
    return projCache[type];
  }

  const fxCache = {};
  /**
   * fxGeometry(name) -> geometry. Names:
   *  'ring'   flat unit ring (radius 1) for splash rings     'stun'   tick ring (radius 0.32)
   *  'mark'   four corner target brackets (half size 0.34)  'aura'   flat unit square (soft-edged in the scene shader)
   *  'column' open cylinder r 1, h 1, base at y 0, with uv   'shard'  dark tumbling death shard
   *  'halo'   thin horizontal ring radius 1 (rotating rarity halo)  'rim'  enemy armor rim ring radius 1
   *  'disc'   flat unit disc with uv (ground glow, blob shadow)
   * Kit geometries carry color (white) so iTint sets their colour.
   */
  function fxGeometry(name) {
    if (fxCache[name]) return fxCache[name];
    const k = new Kit(); k.ao = false;
    let g = null;
    switch (name) {
      case 'ring': k.add(G.ring(0.9, 1, 48), { c: 0xFFFFFF, tint: 1, g: 1, r: [-PI / 2, 0, 0] }); break;
      case 'stun':
        k.add(G.ring(0.27, 0.3, 32), { c: 0xFFFFFF, tint: 1, g: 1, r: [-PI / 2, 0, 0] });
        for (let i = 0; i < 8; i++) { const a = i / 8 * TAU, d = dirA(a, 0.33); k.add(G.box(0.07, 0.01, 0.022), { c: 0xFFFFFF, tint: 1, g: 1, p: [d[0], 0, d[1]], r: [0, a, 0] }); }
        break;
      case 'mark':
        for (let i = 0; i < 4; i++) {
          const a = i * PI / 2 + PI / 4, d = dirA(a, 0.34 * Math.SQRT2), sx = Math.sign(d[0]) || 1, sz = Math.sign(d[1]) || 1;
          k.add(G.box(0.1, 0.01, 0.016), { c: 0xFFFFFF, tint: 1, g: 1, p: [d[0] - sx * 0.042, 0, d[1]] });
          k.add(G.box(0.016, 0.01, 0.1), { c: 0xFFFFFF, tint: 1, g: 1, p: [d[0], 0, d[1] - sz * 0.042] });
        }
        k.add(G.ring(0.05, 0.07, 16), { c: 0xFFFFFF, tint: 1, g: 1, r: [-PI / 2, 0, 0] });
        break;
      case 'aura': g = new T.PlaneGeometry(1, 1); g.rotateX(-PI / 2); break;
      case 'disc': g = new T.CircleGeometry(1, 32); g.rotateX(-PI / 2); break;
      case 'column': g = new T.CylinderGeometry(1, 1, 1, 24, 1, true); g.translate(0, 0.5, 0); break;
      case 'shard': k.add(G.tet(0.07), { c: C.hull2, s: [1, 0.55, 1.6] }); k.add(G.box(0.02, 0.012, 0.05), { c: C.ember, g: 1.0, p: [0, 0.02, 0] }); break;
      case 'halo': k.add(G.tor(1, 0.018, 3, 48), { c: 0xFFFFFF, tint: 1, g: 0.85, r: HORIZ }); for (let i = 0; i < 4; i++) { const d = dirA(i / 4 * TAU, 1); k.add(G.oct(0.05), { c: 0xFFFFFF, tint: 1, g: 1.2, p: [d[0], 0, d[1]] }); } break;
      case 'rim': k.add(G.ring(0.84, 1, 32), { c: 0xFFFFFF, tint: 1, g: 0.9, r: [-PI / 2, 0, 0] }); break;
      default: k.add(G.oct(0.05), { c: 0xFFFFFF, g: 1 });
    }
    fxCache[name] = g || k.build();
    return fxCache[name];
  }

  // ------------------------------------------------------------------ environment map (shared)
  let envTex = null;
  function getEnvironment(renderer) {
    if (envTex) return envTex;
    const s = new T.Scene();
    const kd = new T.Vector3().fromArray(STYLE.key.dir).normalize();
    const rd = new T.Vector3().fromArray(STYLE.rim.dir).normalize();
    const mat = new T.ShaderMaterial({
      side: T.BackSide, depthWrite: false,
      uniforms: { uKey: { value: kd }, uRim: { value: rd } },
      vertexShader: 'varying vec3 vD; void main(){ vD = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: `varying vec3 vD; uniform vec3 uKey; uniform vec3 uRim;
        void main(){
          vec3 d = normalize(vD);
          float up = d.y;
          // day sky: grass-green ground, pale horizon, blue zenith, a warm sun
          vec3 c = mix(vec3(0.10,0.13,0.07), vec3(0.55,0.66,0.75), smoothstep(-0.3, 0.05, up));
          c = mix(c, vec3(0.22,0.42,0.78), smoothstep(0.15, 1.0, up));
          float k = max(dot(d, uKey), 0.0);
          c += vec3(1.0,0.9,0.75) * (pow(k, 24.0) * 9.0 + pow(k, 3.0) * 0.45);
          float r = max(dot(d, uRim), 0.0);
          c += vec3(0.55,0.65,0.85) * pow(r, 10.0) * 0.6;
          gl_FragColor = vec4(c, 1.0);
          #include <encodings_fragment>
        }`,
    });
    mat.depthTest = false;
    s.add(new T.Mesh(new T.SphereGeometry(10, 48, 24), mat));
    const pm = new T.PMREMGenerator(renderer);
    const prevAuto = renderer.autoClear, prevRT = renderer.getRenderTarget();
    renderer.autoClear = true; // PMREM relies on autoClear when rendering the cube faces
    const rt = pm.fromScene(s, 0.02);
    renderer.autoClear = prevAuto; renderer.setRenderTarget(prevRT);
    envTex = rt.texture;
    pm.dispose();
    return envTex;
  }

  function addLights(target, castShadow) {
    const key = new T.DirectionalLight(STYLE.key.color, STYLE.key.intensity);
    key.position.fromArray(STYLE.key.dir).multiplyScalar(20);
    const hemi = new T.HemisphereLight(STYLE.hemi.sky, STYLE.hemi.ground, STYLE.hemi.intensity);
    const rim = new T.DirectionalLight(STYLE.rim.color, STYLE.rim.intensity);
    rim.position.fromArray(STYLE.rim.dir).multiplyScalar(20);
    key.castShadow = !!castShadow;
    target.add(key, key.target, hemi, rim);
    return { key, hemi, rim };
  }

  // ------------------------------------------------------------------ icons
  let iconRig = null;
  const iconCache = new Map();
  function getIconRig(renderer) {
    if (iconRig) return iconRig;
    const scene = new T.Scene();
    scene.environment = getEnvironment(renderer);
    addLights(scene, false);
    const camera = new T.PerspectiveCamera(STYLE.camera.fov, 1, 0.05, 50);
    const isGL2 = renderer.capabilities.isWebGL2;
    const type = isGL2 || renderer.extensions.get('OES_texture_half_float') ? T.HalfFloatType : T.UnsignedByteType;
    const hdr = new T.WebGLRenderTarget(256, 256, { type, depthBuffer: true });
    const ldr = new T.WebGLRenderTarget(256, 256, { type: T.UnsignedByteType, depthBuffer: false });
    const comp = new T.ShaderMaterial({
      uniforms: { tSrc: { value: null }, uExposure: { value: STYLE.exposure } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: toneMapGLSL + `uniform sampler2D tSrc; uniform float uExposure; varying vec2 vUv;
        void main(){ vec4 c = texture2D(tSrc, vUv); vec3 o = lo_srgb(lo_aces(c.rgb, uExposure)); gl_FragColor = vec4(o, c.a); }`,
      depthTest: false, depthWrite: false,
    });
    const tri = new T.BufferGeometry();
    tri.setAttribute('position', new T.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    const quad = new T.Mesh(tri, comp); quad.frustumCulled = false;
    const quadScene = new T.Scene(); quadScene.add(quad);
    const quadCam = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const holder = new T.Group(); scene.add(holder);
    const plinth = buildPlinth();
    const pg = plinth.geometry.clone();
    pg.setAttribute('iTint', new T.InstancedBufferAttribute(new Float32Array(3), 3));
    pg.setAttribute('iFx', new T.InstancedBufferAttribute(new Float32Array(4), 4));
    const pMesh = new T.InstancedMesh(pg, material('pips'), 1);
    pMesh.setMatrixAt(0, new T.Matrix4()); pMesh.frustumCulled = false;
    scene.add(pMesh);
    iconRig = { scene, camera, hdr, ldr, comp, quadScene, quadCam, holder, pMesh, buf: null, canvas: document.createElement('canvas') };
    return iconRig;
  }

  /**
   * renderIcon(renderer, look, rarity, size=96, opts) -> PNG dataURL (transparent background).
   * opts: { plinth:true, pitchDeg: STYLE.camera.pitchDeg + 20, zoom:1 }. Results are cached.
   */
  function renderIcon(renderer, look, rarity, size, opts) {
    size = size || 96; opts = opts || {};
    look = typeof look === 'string' ? { archetype: look } : look;
    const ri = rarityIndex(rarity);
    const pitch = opts.pitchDeg === undefined ? STYLE.camera.pitchDeg + 20 : opts.pitchDeg;
    const withPlinth = opts.plinth !== false;
    const key = [look.archetype, look.variant | 0, look.tint, ri, size, pitch, withPlinth, opts.kind || 'unit'].join('|');
    if (iconCache.has(key)) return iconCache.get(key);
    const rig = getIconRig(renderer);
    const model = opts.kind === 'enemy' ? buildEnemy(look.archetype) : buildUnit(look, ri);
    // assemble
    while (rig.holder.children.length) rig.holder.remove(rig.holder.children[0]);
    const mat = material('solid');
    rig.holder.add(new T.Mesh(model.geometry, mat));
    (model.spinners || []).forEach((sp, i) => {
      const m = new T.Mesh(sp.geometry, mat);
      m.position.fromArray(sp.offset);
      m.quaternion.setFromAxisAngle(_v.fromArray(sp.axis), 0.6 + i);
      rig.holder.add(m);
    });
    rig.holder.rotation.y = opts.rotY === undefined ? -0.5 : opts.rotY;
    rig.pMesh.visible = withPlinth && opts.kind !== 'enemy';
    if (rig.pMesh.visible) {
      const t = rig.pMesh.geometry.attributes.iTint, f = rig.pMesh.geometry.attributes.iFx;
      _col.setHex(RARITY_COLOR[ri]).convertSRGBToLinear();
      t.setXYZ(0, _col.r, _col.g, _col.b); f.setXYZW(0, 0, 1, ri + 1, 0);
      t.needsUpdate = f.needsUpdate = true;
    }
    // frame: model bounds (rotated by the holder) plus plinth, centred
    const bb = model.geometry.boundingBox, ry = rig.holder.rotation.y, cR = Math.cos(ry), sR = Math.sin(ry);
    let x0 = withPlinth ? -0.45 : 1e9, x1 = withPlinth ? 0.45 : -1e9, z0 = x0, z1 = x1;
    for (const X of [bb.min.x, bb.max.x]) for (const Z of [bb.min.z, bb.max.z]) {
      const wx = X * cR + Z * sR, wz = -X * sR + Z * cR;
      x0 = Math.min(x0, wx); x1 = Math.max(x1, wx); z0 = Math.min(z0, wz); z1 = Math.max(z1, wz);
    }
    const ccx = (x0 + x1) / 2, ccz = (z0 + z1) / 2;
    const cy = Math.max(0.15, (model.height || 0.6) * 0.4);
    const r = Math.max(0.48, Math.hypot((x1 - x0) / 2, (z1 - z0) / 2) * 0.86, (model.height || 0.6) * 0.6) * 1.04 / (opts.zoom || 1);
    const p = pitch * PI / 180, fov = STYLE.camera.fov * PI / 180;
    const dist = r / Math.sin(fov / 2);
    rig.camera.position.set(ccx, cy + Math.cos(p) * dist, ccz + Math.sin(p) * dist);
    rig.camera.lookAt(ccx, cy, ccz);
    rig.camera.near = Math.max(0.05, dist - 3); rig.camera.far = dist + 3;
    rig.camera.updateProjectionMatrix();
    // render at 2x, composite, read back, downsample
    const S = size * 2;
    rig.hdr.setSize(S, S); rig.ldr.setSize(S, S);
    const prevRT = renderer.getRenderTarget();
    const prevCol = new T.Color(); renderer.getClearColor(prevCol); const prevA = renderer.getClearAlpha();
    const prevTM = renderer.toneMapping, prevAuto = renderer.autoClear, prevShadow = renderer.shadowMap.autoUpdate;
    renderer.toneMapping = T.NoToneMapping; renderer.autoClear = true;
    shared.uAlphaOpaque.value = 1;
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(rig.hdr); renderer.clear(); renderer.render(rig.scene, rig.camera);
    shared.uAlphaOpaque.value = 0;
    rig.comp.uniforms.tSrc.value = rig.hdr.texture;
    renderer.setRenderTarget(rig.ldr); renderer.clear(); renderer.render(rig.quadScene, rig.quadCam);
    if (!rig.buf || rig.buf.length !== S * S * 4) rig.buf = new Uint8Array(S * S * 4);
    renderer.readRenderTargetPixels(rig.ldr, 0, 0, S, S, rig.buf);
    renderer.setRenderTarget(prevRT); renderer.setClearColor(prevCol, prevA);
    renderer.toneMapping = prevTM; renderer.autoClear = prevAuto; renderer.shadowMap.autoUpdate = prevShadow;
    const big = document.createElement('canvas'); big.width = big.height = S;
    const bctx = big.getContext('2d');
    const img = bctx.createImageData(S, S);
    for (let y = 0; y < S; y++) {
      const src = (S - 1 - y) * S * 4, dst = y * S * 4;
      for (let x = 0; x < S * 4; x += 4) {
        const a = rig.buf[src + x + 3];
        img.data[dst + x] = rig.buf[src + x]; img.data[dst + x + 1] = rig.buf[src + x + 1]; img.data[dst + x + 2] = rig.buf[src + x + 2];
        img.data[dst + x + 3] = a;
      }
    }
    bctx.putImageData(img, 0, 0);
    const out = rig.canvas; out.width = out.height = size;
    const octx = out.getContext('2d'); octx.clearRect(0, 0, size, size);
    octx.imageSmoothingEnabled = true; octx.imageSmoothingQuality = 'high';
    octx.drawImage(big, 0, 0, size, size);
    const url = out.toDataURL('image/png');
    iconCache.set(key, url);
    return url;
  }

  function catalog() { return CATALOG.map((c) => Object.assign({}, c)); }

  LO.models = {
    STYLE, RARITY, RARITY_COLOR, MYTHIC_COLOR2, ARMOR_COLOR, PLINTH_TOP, COLORS: C,
    rarityIndex, lerpHex, Kit, G, shared, material, additiveMaterial, spinVersion, toneMapGLSL,
    buildUnit, buildEnemy, buildPlinth, buildCapsule, buildBeacon, buildGate, buildProjectile, fxGeometry,
    enemyKinds: () => ENEMY_KINDS.slice(),
    aimAngle, muzzleWorld, getEnvironment, addLights, renderIcon, catalog,
    clearIconCache: () => iconCache.clear(),
  };
})();


