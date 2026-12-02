/* Long Odds - world.js
 * The island the game is played on, rebuilt for every map: cube-and-ramp terrain, the lane with its
 * entry and exit portals and docks, water, trees and other set dressing, outlying islets, and the
 * daylight atmosphere (cloud shadows drifting over land and sea). Purely visual: nothing here feeds
 * the sim, and decoration draws from its own seeded stream, never the game's.
 * three.js r128 core only. Depends on LO.models (Kit, G, material) and LO.CELL / LO.RAMP.
 *
 *   const W = LO.world.create(scene, { reducedMotion })
 *   W.setMap(geom)            rebuild for a map (geom: the adapter render.js builds from game.geo)
 *   W.update(dt, time)        animate water, foliage, lane flow, portals, cloud shadows
 *   W.setPressure(p)          0..1 overrun pressure: lane flow colour and speed, portal heat
 *   W.portalFlash('entry'|'exit')  an enemy went through
 *   W.groundAt(x, z)          world y of the ground (water level off the island)
 *   W.bounds                  { minX, maxX, minZ, maxZ, maxY } of the island (camera and shadow fit)
 *   W.setQuality('high'|'medium'|'low')   low drops cloud shadows, sway, caustics and half the grass
 *   W.setReducedMotion(bool)  stills the foliage and slows the water
 *   W.materials               materials to recompile when shadows are toggled
 *   W.WATER_Y                 water surface height
 *
 * Where to change things: PAL (colours), PROPS (what grows where), the islet and dock builders.
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};
  const T = THREE;
  const PI = Math.PI, TAU = PI * 2;

  // ------------------------------------------------------------------ palette (sRGB hex)
  const PAL = {
    grass: [0x4E8F32, 0x569A36, 0x62A63C, 0x6FB143, 0x7DBA4A, 0x8AC252],   // top colour by level
    dry: 0x8E9A45,          // non-buildable ground is a little drier than build land
    verge: 0x7F9A48,        // grass under the lane's cobbles
    lip: 0x467F2B,          // grass overhang at the top of every cliff
    sand: 0xE4D19A, sandWall: 0xC7AE7A,
    soilA: 0x95693F, soilB: 0x84593A, deep: 0x72695E, wet: 0x515B55,
    rockTop: 0xA29C90, rockA: 0x8C867C, rockB: 0x7C766D,
    beacon: 0xDCCFB4, pond: 0x4E9E8E,
    deepWater: 0x1E6F9A, shallow: 0x3FC2C6, foam: 0xF4FBFA, skyHi: 0x8CC4EE, skyLo: 0xD6EDF6,
  };
  const PRESSURE = [0x4FA8E0, 0xF2B45A, 0xFF4A2C];
  const MARGIN = 8;          // extended grid (cells) around the lattice: islets and the shore map
  const BOTTOM = -1.6;       // cliff bottoms under the water

  function lin(hex, out) { return (out || new T.Color()).setHex(hex).convertSRGBToLinear(); }
  function hash2(a, b) { let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; }
  const KEEP_ALPHA = { blending: T.CustomBlending, blendSrc: T.SrcAlphaFactor, blendDst: T.OneMinusSrcAlphaFactor, blendSrcAlpha: T.ZeroFactor, blendDstAlpha: T.OneFactor };

  // shared GLSL: value noise, fbm and the drifting cloud-shadow mask
  const NOISE = `
    float lo_h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float lo_vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(lo_h21(i), lo_h21(i + vec2(1.0, 0.0)), f.x), mix(lo_h21(i + vec2(0.0, 1.0)), lo_h21(i + vec2(1.0, 1.0)), f.x), f.y); }
    float lo_fbm(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 4; i++){ s += lo_vn(p) * a; p = p * 2.03 + 17.1; a *= 0.5; } return s; }
    float lo_cloud(vec2 p, float t){ return smoothstep(0.5, 0.74, lo_fbm(p * 0.075 + vec2(t * 0.011, t * 0.005))); }
  `;

  // Patch a MeshStandardMaterial: world position varying, cloud shadows, bloom mask (alpha 0),
  // optional per-instance tint + wind sway (foliage) and surface noise (terrain).
  function patch(mat, U, key, o) {
    mat.onBeforeCompile = function (sh) {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>
uniform float uTime; uniform float uWind; varying vec3 vWp; varying float vUp;
${o.foliage ? 'attribute vec4 fx;\n#ifdef USE_INSTANCING\nattribute vec3 iTint;\n#endif' : ''}`)
        .replace('#include <color_vertex>', `#include <color_vertex>
${o.foliage ? '#ifdef USE_INSTANCING\nvColor.rgb *= mix(vec3(1.0), iTint, fx.z);\n#endif' : ''}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
vec3 _ip = vec3(0.0);
#ifdef USE_INSTANCING
_ip = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
#endif
${o.foliage ? `float _h = max(transformed.y, 0.0); float _ph = _ip.x * 1.7 + _ip.z * 1.3;
transformed.x += sin(uTime * 1.6 + _ph) * 0.035 * _h * _h * uWind;
transformed.z += cos(uTime * 1.2 + _ph * 0.7) * 0.025 * _h * _h * uWind;` : ''}
vec4 _wp = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
_wp = instanceMatrix * _wp;
#endif
vWp = (modelMatrix * _wp).xyz; vUp = normal.y;`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
uniform float uTime; uniform float uCloud; varying vec3 vWp; varying float vUp;
${NOISE}`)
        .replace('#include <color_fragment>', `#include <color_fragment>
${o.terrain ? `if (vUp > 0.5) { float _n = lo_vn(vWp.xz * 4.0) * 0.6 + lo_vn(vWp.xz * 11.0) * 0.4; diffuseColor.rgb *= 0.9 + 0.17 * _n; }
else { diffuseColor.rgb *= 0.88 + 0.16 * lo_vn(vec2((vWp.x + vWp.z) * 2.5, vWp.y * 26.0)); }` : ''}`)
        .replace('#include <tonemapping_fragment>', `gl_FragColor.rgb *= 1.0 - lo_cloud(vWp.xz, uTime) * 0.22 * uCloud;
gl_FragColor.a = 0.0;
#include <tonemapping_fragment>`);
    };
    mat.customProgramCacheKey = () => 'lo-world-' + key;
    return mat;
  }

  // ------------------------------------------------------------------ prop models (kit geometry, cached)
  let propGeo = null;
  function props() {
    if (propGeo) return propGeo;
    const Mo = LO.models, K = Mo.Kit, G = Mo.G;
    const W = 0xFFFFFF, BARK = 0x6B4A30;
    const mk = (fn, ao) => { const k = new K(); fn(k); return k.build({ aoHeight: ao || 0.32 }); };
    propGeo = {
      treeRound: mk((k) => {
        k.add(G.cyl(0.045, 0.07, 0.42, 6), { c: BARK, p: [0, 0.21, 0] });
        k.add(G.ico(0.3, 1), { c: W, tint: 1, p: [0, 0.6, 0] });
        k.add(G.ico(0.21, 1), { c: W, tint: 1, p: [0.13, 0.76, 0.06] });
        k.add(G.ico(0.17, 1), { c: W, tint: 1, p: [-0.12, 0.72, -0.08] });
      }, 0.5),
      treePine: mk((k) => {
        k.add(G.cyl(0.035, 0.05, 0.26, 6), { c: BARK, p: [0, 0.13, 0] });
        k.add(G.cone(0.3, 0.42, 7), { c: W, tint: 1, p: [0, 0.42, 0] });
        k.add(G.cone(0.23, 0.36, 7), { c: W, tint: 1, p: [0, 0.64, 0] });
        k.add(G.cone(0.15, 0.3, 7), { c: W, tint: 1, p: [0, 0.84, 0] });
      }, 0.45),
      treePoplar: mk((k) => {
        k.add(G.cyl(0.028, 0.04, 0.5, 6), { c: 0xE6DFCF, p: [0, 0.25, 0] });
        k.add(G.ico(0.2, 1), { c: W, tint: 1, p: [0, 0.78, 0], s: [1, 1.9, 1] });
      }, 0.5),
      bush: mk((k) => {
        k.add(G.ico(0.15, 0), { c: W, tint: 1, p: [0, 0.1, 0] });
        k.add(G.ico(0.11, 0), { c: W, tint: 1, p: [0.11, 0.08, 0.06] });
        k.add(G.ico(0.1, 0), { c: W, tint: 1, p: [-0.08, 0.07, -0.09] });
      }, 0.2),
      rock: mk((k) => {
        k.add(G.dod(0.16), { c: W, tint: 1, p: [0, 0.07, 0], s: [1, 0.72, 1.1] });
        k.add(G.dod(0.08), { c: W, tint: 1, p: [0.15, 0.03, 0.08], s: [1, 0.7, 1] });
      }, 0.18),
      tuft: mk((k) => {
        for (let i = 0; i < 6; i++) { const a = i / 6 * TAU + (i % 2) * 0.4, r = 0.03 + (i % 3) * 0.015; k.add(G.cone(0.014, 0.12 + (i % 3) * 0.03, 3), { c: W, tint: 1, p: [Math.cos(a) * r, 0.06, Math.sin(a) * r], r: [Math.sin(a) * 0.3, 0, Math.cos(a) * 0.3] }); }
      }, 0.12),
      flower: mk((k) => {
        for (const [x, z, h] of [[0, 0, 0.11], [0.06, 0.04, 0.08], [-0.05, 0.05, 0.09]]) {
          k.add(G.cyl(0.005, 0.006, h, 3), { c: 0x5E9B3A, p: [x, h / 2, z] });
          k.add(G.oct(0.024), { c: W, tint: 1, p: [x, h + 0.01, z], noAO: true });
        }
      }, 0.1),
      reeds: mk((k) => {
        for (let i = 0; i < 5; i++) { const a = i * 2.3, r = 0.02 + i * 0.012, h = 0.24 + (i % 3) * 0.08; k.add(G.cyl(0.006, 0.01, h, 3), { c: W, tint: 1, p: [Math.cos(a) * r, h / 2, Math.sin(a) * r], r: [Math.sin(a) * 0.15, 0, Math.cos(a) * 0.15] }); if (i % 2) k.add(G.cyl(0.016, 0.016, 0.06, 5), { c: 0x6A4A2E, p: [Math.cos(a) * r, h + 0.02, Math.sin(a) * r] }); }
      }, 0.15),
      kerb: mk((k) => {
        k.add(G.box(1.02, 0.07, 0.08), { c: W, tint: 1, p: [0, 0.035, 0] });
        for (const x of [-0.46, 0.46]) k.add(G.box(0.1, 0.13, 0.11), { c: 0xB9B1A2, p: [x, 0.065, 0] });
      }, 0.08),
      lily: mk((k) => { k.add(G.cyl(0.07, 0.07, 0.008, 8), { c: W, tint: 1, p: [0, 0.004, 0] }); k.add(G.oct(0.018), { c: 0xFFB3D1, p: [0.02, 0.02, 0.01], noAO: true }); }, 0.01),
      lantern: mk((k) => {
        k.add(G.cyl(0.022, 0.03, 0.52, 5), { c: 0x4A3626, p: [0, 0.26, 0] });
        k.add(G.box(0.12, 0.025, 0.04), { c: 0x4A3626, p: [0.05, 0.5, 0] });
        k.add(G.box(0.07, 0.03, 0.07), { c: 0x2E2A26, p: [0.1, 0.48, 0] });
        k.add(G.oct(0.04), { c: 0xFFD27A, g: 0.9, p: [0.1, 0.43, 0] });
      }, 0.3),
      boat: mk((k) => {
        k.add(G.box(0.62, 0.07, 0.24), { c: 0x8A5A34, p: [0, 0.035, 0] });
        k.add(G.box(0.62, 0.1, 0.03), { c: 0x9C6A3E, p: [0, 0.1, 0.12] });
        k.add(G.box(0.62, 0.1, 0.03), { c: 0x9C6A3E, p: [0, 0.1, -0.12] });
        k.add(G.box(0.06, 0.1, 0.24), { c: 0x9C6A3E, p: [0.3, 0.1, 0] });
        k.add(G.cone(0.12, 0.2, 4), { c: 0x9C6A3E, p: [-0.38, 0.09, 0], r: [0, PI / 4, PI / 2] });
        k.add(G.box(0.06, 0.02, 0.22), { c: 0xB07E4E, p: [0.05, 0.12, 0] });
        k.add(G.cyl(0.012, 0.012, 0.5, 4), { c: 0xB07E4E, p: [0.02, 0.13, 0.04], r: [0, 0.4, PI / 2] });
      }, 0.1),
      arch: mk((k) => {
        const hw = 0.56, ph = 0.6;
        for (const s of [-1, 1]) {
          for (let i = 0; i < 3; i++) k.add(G.box(0.24 - i * 0.012, 0.2, 0.25 - i * 0.012), { c: i % 2 ? 0xAAA295 : 0x9C9488, p: [0, 0.1 + i * 0.202, s * hw], r: [0, (i - 1) * 0.07, 0] });
          k.add(G.box(0.28, 0.06, 0.29), { c: 0x8E867A, p: [0, ph + 0.03, s * hw] });
        }
        for (let i = 0; i <= 6; i++) { const a = i / 6 * PI; k.add(G.box(0.23, 0.17, 0.21), { c: i === 3 ? 0xC6BCAA : (i % 2 ? 0xA39B8E : 0x978F83), p: [0, ph + 0.06 + Math.sin(a) * hw, Math.cos(a) * hw], r: [PI / 2 - a, 0, 0] }); }
        for (const x of [0.125, -0.125]) k.add(G.oct(0.045), { c: 0xFF7A4A, g: 1.6, p: [x, ph + 0.06 + hw, 0] });
        for (const s of [-1, 1]) k.add(G.ico(0.09, 0), { c: 0x6FA54A, p: [0.05, 0.05, s * (hw + 0.12)], s: [1, 0.6, 1] });
      }, 0.4),
    };
    return propGeo;
  }
  // which prop types sway in the wind (drawn with the foliage material)
  const SWAY = { treeRound: 1, treePine: 1, treePoplar: 1, bush: 1, tuft: 1, flower: 1, reeds: 1, lily: 0 };
  const CAP = { treeRound: 300, treePine: 220, treePoplar: 160, bush: 300, rock: 360, tuft: 1400, flower: 600, reeds: 500, kerb: 160, lily: 80, lantern: 48, boat: 6, arch: 2 };
  const TINT = {
    treeRound: [0x5FA63E, 0x4E9638, 0x72B347, 0x86BF4E, 0x5FA63E, 0xD99A3A],
    treePine: [0x3F7D4A, 0x356E42, 0x4A8A50],
    treePoplar: [0x8DBE4A, 0x9BC955, 0x7FB043],
    bush: [0x5C9E3C, 0x6DAE45, 0x4F8F35],
    rock: [0xB4AEA3, 0x9C978E, 0xC4BEB2, 0xA8A196],
    tuft: [0x7CBF4A, 0x93C957, 0x6AA83F, 0xB5C95A],
    flower: [0xFF6B6B, 0xFFD34D, 0xFFFFFF, 0xB28DFF, 0xFF9ECF, 0xFFA14D],
    reeds: [0x8FA84A, 0x7C9A40, 0xA3B35A],
    kerb: [0xA8A090, 0x9D9585, 0xB2AA9A],
    lily: [0x4F9A43, 0x5FAA4C],
    lantern: [0xFFFFFF], boat: [0xFFFFFF], arch: [0xFFFFFF],
  };

  // ------------------------------------------------------------------ road texture (canvas, cached)
  let roadTex = null;
  function roadTexture() {
    if (roadTex) return roadTex;
    const W = 256, H = 128, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    let seed = 2024; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    // dirt band with soft edges
    const grad = g.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, 'rgba(176,140,92,0)'); grad.addColorStop(0.1, 'rgba(176,140,92,0.85)'); grad.addColorStop(0.18, 'rgba(184,148,98,1)');
    grad.addColorStop(0.82, 'rgba(184,148,98,1)'); grad.addColorStop(0.9, 'rgba(176,140,92,0.85)'); grad.addColorStop(1, 'rgba(176,140,92,0)');
    g.fillStyle = grad; g.fillRect(0, 0, W, H);
    // speckle
    for (let i = 0; i < 1400; i++) { const y = H * (0.12 + rnd() * 0.76); g.fillStyle = rnd() < 0.5 ? 'rgba(120,90,55,0.25)' : 'rgba(225,200,160,0.22)'; g.fillRect(rnd() * W, y, 1 + rnd() * 2, 1 + rnd() * 2); }
    // cobbles (wrapped in u so the strip tiles)
    const stone = (x, y, w, h, c) => {
      for (const dx of [-W, 0, W]) {
        g.fillStyle = 'rgba(70,55,40,0.45)'; g.beginPath(); g.ellipse(x + dx + 1, y + 1.5, w / 2 + 1, h / 2 + 1, 0, 0, TAU); g.fill();
        g.fillStyle = c; g.beginPath(); g.ellipse(x + dx, y, w / 2, h / 2, 0, 0, TAU); g.fill();
        g.fillStyle = 'rgba(255,245,225,0.25)'; g.beginPath(); g.ellipse(x + dx - w * 0.12, y - h * 0.14, w * 0.25, h * 0.18, 0, 0, TAU); g.fill();
      }
    };
    const cols = ['#B6A389', '#A8957B', '#C2B197', '#9D8A70', '#B8A48A'];
    for (let row = 0; row < 7; row++) {
      const y = H * (0.24 + row * 0.087);
      let x = rnd() * 20;
      while (x < W) { const w = 18 + rnd() * 14; if (rnd() < 0.86) stone(x + w / 2, y + (rnd() - 0.5) * 4, w - 3, 9 + rnd() * 3, cols[(rnd() * cols.length) | 0]); x += w + 2 + rnd() * 3; }
    }
    // worn wheel ruts
    for (const v of [0.36, 0.64]) { g.fillStyle = 'rgba(110,82,52,0.18)'; g.fillRect(0, H * v - 3, W, 6); }
    const t = new T.CanvasTexture(cv);
    t.encoding = T.sRGBEncoding; t.wrapS = T.RepeatWrapping; t.wrapT = T.ClampToEdgeWrapping; t.anisotropy = 4;
    roadTex = t;
    return t;
  }

  // ====================================================================================================
  function create(scene, opts) {
    opts = opts || {};
    const Mo = LO.models;
    const CK = LO.CELL, root = new T.Group();
    root.name = 'world';
    scene.add(root);
    const W = { root, materials: [], bounds: { minX: -8, maxX: 8, minZ: -5, maxZ: 5, maxY: 1 }, WATER_Y: -0.25 };
    let reduced = !!opts.reducedMotion, quality = 'high';
    let geom = null, LH = 0.42, WATER_Y = -0.25;

    // ---------------------------------------------------------------- materials
    const U = { uTime: { value: 0 }, uCloud: { value: 1 }, uWind: { value: 1 } };
    const terrainMat = patch(new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0, envMapIntensity: 0.15 }), U, 'terrain', { terrain: true });
    const foliageMat = patch(new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0, envMapIntensity: 0.15 }), U, 'foliage', { foliage: true });
    const roadMat = new T.MeshStandardMaterial(Object.assign({ map: roadTexture(), transparent: true, depthWrite: false, roughness: 0.96, metalness: 0, envMapIntensity: 0.25, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }, KEEP_ALPHA));
    W.materials.push(terrainMat, foliageMat, roadMat);

    const flowU = { uTime: { value: 0 }, uColor: { value: lin(PRESSURE[0]) }, uSpeed: { value: 0.9 }, uHeat: { value: 0 }, uLen: { value: 40 } };
    const flowMat = new T.ShaderMaterial(Object.assign({
      uniforms: flowU, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: `uniform float uTime; uniform vec3 uColor; uniform float uSpeed; uniform float uHeat; uniform float uLen; varying vec2 vUv;
        void main(){
          float s = vUv.x, av = abs(vUv.y * 2.0 - 1.0);
          float ch = fract((s + av * 0.38 - uTime * uSpeed) / 1.25);
          float chev = smoothstep(0.0, 0.05, ch) * smoothstep(0.2, 0.13, ch) * smoothstep(0.5, 0.36, av);
          float beat = uHeat > 0.0 ? pow(0.5 + 0.5 * sin(uTime * 7.5), 6.0) * uHeat : 0.0;
          float ends = smoothstep(0.2, 1.4, s) * smoothstep(0.2, 1.4, uLen - s);
          gl_FragColor = vec4(uColor * (1.0 + beat), chev * (0.3 + 0.45 * beat) * ends);
        }`,
    }, KEEP_ALPHA));

    // water: shore-distance texture drives shallows and foam; ripples, glint, caustics, cloud shadows
    const waterU = T.UniformsUtils.merge([T.UniformsLib.fog, {
      uTime: { value: 0 }, tShore: { value: null }, uRect: { value: new T.Vector4(0, 0, 1, 1) },
      uSun: { value: new T.Vector3().fromArray(LO.models.STYLE.key.dir).normalize() },
      uDeep: { value: lin(PAL.deepWater) }, uShallow: { value: lin(PAL.shallow) }, uFoam: { value: lin(PAL.foam) },
      uSkyHi: { value: lin(PAL.skyHi) }, uSkyLo: { value: lin(PAL.skyLo) },
      uQ: { value: 1 }, uCloud: { value: 1 }, uPond: { value: 0 },
    }]);
    const waterMat = new T.ShaderMaterial({
      uniforms: waterU, fog: true,
      vertexShader: `varying vec3 vW;
        #include <fog_pars_vertex>
        void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; vec4 mvPosition = viewMatrix * w; gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
        }`,
      fragmentShader: `uniform float uTime; uniform sampler2D tShore; uniform vec4 uRect; uniform vec3 uSun;
        uniform vec3 uDeep; uniform vec3 uShallow; uniform vec3 uFoam; uniform vec3 uSkyHi; uniform vec3 uSkyLo;
        uniform float uQ; uniform float uCloud; uniform float uPond; varying vec3 vW;
        #include <fog_pars_fragment>
        ${NOISE}
        float wv(vec2 p, float t){ return lo_vn(p * 1.15 + vec2(t * 0.16, t * 0.06)) * 0.6 + lo_vn(p * 2.4 - vec2(t * 0.09, -t * 0.14)) * 0.4; }
        void main(){
          vec2 uv = (vW.xz - uRect.xy) / uRect.zw;
          float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
          float dist = mix(6.0, texture2D(tShore, clamp(uv, 0.0, 1.0)).r * 6.0, inside);
          if (uPond > 0.5) dist = 1.2;
          vec2 p = vW.xz; float t = uTime;
          float e = 0.07, h0 = wv(p, t), hx = wv(p + vec2(e, 0.0), t), hz = wv(p + vec2(0.0, e), t);
          float amp = uPond > 0.5 ? 0.04 : 0.09;
          vec3 n = normalize(vec3((h0 - hx) / e * amp, 1.0, (h0 - hz) / e * amp));
          vec3 V = normalize(cameraPosition - vW);
          float fres = 0.04 + 0.6 * pow(1.0 - max(dot(n, V), 0.0), 4.0);
          vec3 base = mix(uShallow, uDeep, smoothstep(0.35, 4.8, dist));
          // caustics: thin bright ridges in the shallows
          float r1 = 1.0 - abs(lo_vn(p * 2.6 + vec2(t * 0.21, t * 0.13)) * 2.0 - 1.0);
          float r2 = 1.0 - abs(lo_vn(p * 3.3 - vec2(t * 0.17, -t * 0.11)) * 2.0 - 1.0);
          base += uShallow * pow(min(r1, r2), 7.0) * 0.55 * uQ * (1.0 - smoothstep(0.4, 2.6, dist));
          vec3 R = reflect(-V, n);
          vec3 col = mix(base, mix(uSkyLo, uSkyHi, clamp(R.y, 0.0, 1.0)), fres);
          vec3 H = normalize(uSun + V);
          float spec = pow(max(dot(n, H), 0.0), 600.0) * 1.6;
          col += vec3(1.0, 0.96, 0.86) * spec;
          // foam: a ragged band at the shore plus slow lines rolling in
          float wob = lo_vn(p * 3.2 + t * 0.35);
          float band = 1.0 - smoothstep(0.0, 0.2 + wob * 0.16, dist);
          float lines = smoothstep(0.72, 1.0, sin((dist - t * 0.32) * 8.0 + wob * 3.0)) * (1.0 - smoothstep(0.25, 1.2, dist));
          float foam = clamp(band + lines * 0.55, 0.0, 1.0) * (1.0 - uPond);
          col = mix(col, uFoam, foam * 0.85);
          col *= 1.0 - lo_cloud(vW.xz, t) * 0.2 * uCloud;
          gl_FragColor = vec4(col, clamp(spec * 0.12, 0.0, 1.0));
          #include <fog_fragment>
        }`,
    });
    const pondMat = waterMat.clone();
    pondMat.uniforms.uPond.value = 1;
    W.materials.push(waterMat, pondMat);
    const water = new T.Mesh(new T.PlaneGeometry(220, 220, 1, 1).rotateX(-PI / 2), waterMat);
    water.renderOrder = -1; root.add(water);

    // portals: stone arch + additive swirl, one at each end of the lane
    const portalGeo = new T.PlaneGeometry(1.0, 1.18, 1, 1); portalGeo.rotateY(PI / 2); portalGeo.translate(0, 0.62, 0);
    function portalMaterial() {
      return new T.ShaderMaterial({
        uniforms: { uTime: { value: 0 }, uHeat: { value: 0 }, uFlash: { value: 0 } },
        transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide,
        vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        fragmentShader: `uniform float uTime; uniform float uHeat; uniform float uFlash; varying vec2 vUv;
          ${NOISE}
          void main(){
            vec2 p = vec2((vUv.x - 0.5) * 1.0, vUv.y * 1.18);
            float arch = p.y < 0.66 ? step(abs(p.x), 0.44) : step(length(vec2(p.x, p.y - 0.66)), 0.44);
            vec2 c = vec2(p.x, p.y - 0.55);
            float r = length(c), a = atan(c.y, c.x);
            float sw = lo_fbm(vec2(a * 1.6 + r * 5.0 - uTime * 1.8, r * 3.0 - uTime * 0.6));
            float core = smoothstep(0.55, 0.0, r);
            vec3 col = mix(vec3(0.55, 0.12, 0.9), vec3(1.0, 0.36, 0.14), sw);
            float k = arch * (0.25 + 0.9 * sw * core + 0.35 * core) * (1.0 + uHeat * 0.8 + uFlash * 1.5);
            gl_FragColor = vec4(col * k, clamp(k * 0.6, 0.0, 1.0));
          }`,
      });
    }
    const portals = { entry: null, exit: null };
    for (const k of ['entry', 'exit']) { const m = new T.Mesh(portalGeo, portalMaterial()); m.renderOrder = 4; m.visible = false; root.add(m); portals[k] = m; }

    // instanced props (static per map; capacity fixed, count per map)
    const P = props();
    const inst = {};
    const _m = new T.Matrix4(), _q = new T.Quaternion(), _q2 = new T.Quaternion(), _v = new T.Vector3(), _s = new T.Vector3(), _c = new T.Color();
    for (const k of Object.keys(P)) {
      const g = new T.BufferGeometry(), src = P[k];
      for (const a in src.attributes) g.setAttribute(a, src.attributes[a]);
      const cap = CAP[k];
      g.setAttribute('iTint', new T.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3));
      const fx = new Float32Array(cap * 4); for (let i = 0; i < cap; i++) { fx[i * 4 + 1] = 1; fx[i * 4 + 2] = 7; }
      g.setAttribute('iFx', new T.InstancedBufferAttribute(fx, 4));
      const mesh = new T.InstancedMesh(g, SWAY[k] ? foliageMat : Mo.material('solid'), cap);
      mesh.count = 0; mesh.frustumCulled = false; mesh.castShadow = k !== 'tuft' && k !== 'flower' && k !== 'lily'; mesh.receiveShadow = true;
      root.add(mesh);
      inst[k] = { mesh, list: [] };
    }

    let terrain = null, road = null, flow = null, docks = null, ponds = null, shoreTex = null;

    // ---------------------------------------------------------------- helpers over the map
    function groundAt(x, z) {
      if (!geom) return 0;
      const g = geom, x0 = g.gridOrigin.x, z0 = g.gridOrigin.z;
      if (x >= x0 - 0.6 && x <= x0 + g.cols + 0.6 && z >= z0 && z <= z0 + g.rows) {
        const cx = Math.min(x0 + g.cols - 1e-4, Math.max(x0 + 1e-4, x));
        return g.heightAt(cx, Math.min(z0 + g.rows - 1e-4, Math.max(z0 + 1e-4, z)));
      }
      return WATER_Y;
    }
    W.groundAt = groundAt;

    // ---------------------------------------------------------------- map build
    W.setMap = function (g) {
      geom = g;
      LH = g.levelHeight || 0.42;
      WATER_Y = -0.6 * LH; W.WATER_Y = WATER_Y;
      water.position.y = WATER_Y;
      const rng = LO.createRng(String(g.seed) + ':decor');
      const cols = g.cols, rows = g.rows, x0 = g.gridOrigin.x, z0 = g.gridOrigin.z;
      const EC = cols + MARGIN * 2, ER = rows + MARGIN * 2, EN = EC * ER;
      const ex0 = x0 - MARGIN, ez0 = z0 - MARGIN;
      const latt = (e) => { const c = (e % EC) - MARGIN, r = ((e / EC) | 0) - MARGIN; return c >= 0 && r >= 0 && c < cols && r < rows ? r * cols + c : -1; };
      const kindOf = (i) => g.cellKind(i);

      // ---- islets in the extended margin
      const isLand = new Uint8Array(EN), islet = new Int8Array(EN);
      for (let e = 0; e < EN; e++) { const i = latt(e); if (i >= 0 && kindOf(i) !== CK.WATER) isLand[e] = 1; }
      const dl = new Int16Array(EN).fill(999), q = [];
      for (let e = 0; e < EN; e++) if (isLand[e]) { dl[e] = 0; q.push(e); }
      for (let k = 0; k < q.length; k++) { const e = q[k], c = e % EC, r = (e / EC) | 0; for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) { const cc = c + dc, rr = r + dr; if (cc < 0 || rr < 0 || cc >= EC || rr >= ER) continue; const o = rr * EC + cc; if (dl[o] > dl[e] + 1) { dl[o] = dl[e] + 1; q.push(o); } } }
      const nIslets = 6 + rng.int(5);
      for (let n = 0, tries = 0; n < nIslets && tries < 200; tries++) {
        const c = 1 + rng.int(EC - 2), r = 1 + rng.int(ER - 2), e = r * EC + c;
        if (dl[e] < 3 || dl[e] > 7 || islet[e]) continue;
        const near = (o) => { const oc = o % EC, or = (o / EC) | 0; for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) { const cc = oc + dc, rr = or + dr; if (cc >= 0 && rr >= 0 && cc < EC && rr < ER && islet[rr * EC + cc]) return true; } return false; };
        if (near(e)) continue;
        const lv = 1 + rng.int(2), size = 1 + rng.int(4), cells = [e];
        islet[e] = lv + (size > 2 ? 1 : 0);
        for (let k = 1; k < size; k++) {
          const b = cells[rng.int(cells.length)], bc = b % EC, br = (b / EC) | 0, d = [[1, 0], [-1, 0], [0, 1], [0, -1]][rng.int(4)];
          const cc = bc + d[0], rr = br + d[1]; if (cc < 1 || rr < 1 || cc >= EC - 1 || rr >= ER - 1) continue;
          const o = rr * EC + cc; if (islet[o] || dl[o] < 3) continue;
          islet[o] = lv; cells.push(o);
        }
        n++;
      }

      // ---- corner heights [NW, NE, SE, SW] per extended cell (null = water)
      const corners = new Array(EN).fill(null), top = new Float32Array(EN);
      for (let e = 0; e < EN; e++) {
        const i = latt(e);
        if (i >= 0) {
          const k = kindOf(i);
          if (k === CK.WATER) continue;
          let h = g.cellLevel(i) * LH;
          if (k === CK.POND) h -= 0.16;
          const cr = [h, h, h, h], rp = g.rampAt ? g.rampAt(i) : 0, hi = h + LH;
          if (rp === 1) { cr[0] = cr[1] = hi; } else if (rp === 2) { cr[1] = cr[2] = hi; } else if (rp === 3) { cr[2] = cr[3] = hi; } else if (rp === 4) { cr[0] = cr[3] = hi; }
          corners[e] = cr; top[e] = Math.max(cr[0], cr[1], cr[2], cr[3]);
        } else if (islet[e]) { const h = islet[e] * LH; corners[e] = [h, h, h, h]; top[e] = h; }
      }

      // ---- terrain geometry
      const pos = [], col = [];
      const C3 = (hex, k) => { lin(hex, _c); return [_c.r * k, _c.g * k, _c.b * k]; };
      const tri = (a, b, c, cl) => { pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]); for (let i = 0; i < 3; i++) col.push(cl[0], cl[1], cl[2]); };
      const quad = (a, b, c, d, cl) => { tri(a, b, c, cl); tri(a, c, d, cl); };
      const SIDES = [   // P, Q corners of my side; neighbour's corners at P, Q; neighbour offset
        { P: 1, Q: 0, nP: 2, nQ: 3, dc: 0, dr: -1 },   // N
        { P: 2, Q: 1, nP: 3, nQ: 0, dc: 1, dr: 0 },    // E
        { P: 3, Q: 2, nP: 0, nQ: 1, dc: 0, dr: 1 },    // S
        { P: 0, Q: 3, nP: 1, nQ: 2, dc: -1, dr: 0 },   // W
      ];
      const shoreOf = (e) => { const c = e % EC, r = (e / EC) | 0; for (const s of SIDES) { const cc = c + s.dc, rr = r + s.dr; if (cc < 0 || rr < 0 || cc >= EC || rr >= ER || !corners[rr * EC + cc]) return true; } return false; };
      const LIP = 0.07;
      for (let e = 0; e < EN; e++) {
        const cr = corners[e];
        if (!cr) continue;
        const c = e % EC, r = (e / EC) | 0, i = latt(e);
        const xa = ex0 + c, xb = xa + 1, za = ez0 + r, zb = za + 1;
        const cp = [[xa, za], [xb, za], [xb, zb], [xa, zb]];
        const k = i >= 0 ? kindOf(i) : CK.GROUND;
        const lv = i >= 0 ? g.cellLevel(i) : islet[e];
        const vary = 0.95 + hash2(c * 7 + 3, r * 13 + 1) * 0.1;
        const shore = shoreOf(e);
        // surface colour
        let tc, grassy = true, rocky = false;
        const sand = shore && lv <= 1 && (k === CK.GROUND || k === CK.GROVE || i < 0);
        if (k === CK.ROAD) tc = C3(PAL.verge, vary);
        else if (k === CK.ROCK) { tc = C3(PAL.rockTop, vary); grassy = false; rocky = true; }
        else if (k === CK.BEACON) { tc = C3(PAL.beacon, 1); grassy = false; }
        else if (k === CK.POND) { tc = C3(PAL.pond, 1); grassy = false; }
        else if (sand) { tc = C3(PAL.sand, vary); grassy = false; }
        else {
          const gh = PAL.grass[Math.max(0, Math.min(PAL.grass.length - 1, lv))];
          if (k === CK.BUILD) tc = C3(gh, (((c + r) & 1) ? 1.0 : 0.955) * (0.98 + hash2(c, r) * 0.04));
          else { lin(gh, _c); const d = lin(PAL.dry); _c.lerp(d, k === CK.GROVE ? 0.1 : 0.32); tc = [_c.r * vary, _c.g * vary, _c.b * vary]; }
        }
        const flat = cr[0] === cr[1] && cr[1] === cr[2] && cr[2] === cr[3];
        // top: flat cells get a lighter lip strip along every edge that drops away
        if (flat) {
          const h = cr[0], ex = [0, 0, 0, 0];
          SIDES.forEach((s, si) => { const cc = c + s.dc, rr = r + s.dr; const n = cc >= 0 && rr >= 0 && cc < EC && rr < ER ? corners[rr * EC + cc] : null; ex[si] = !n || n[s.nP] < h - 0.01 || n[s.nQ] < h - 0.01 ? 1 : 0; });
          const L = 0.06, ia = xa + (ex[3] ? L : 0), ib = xb - (ex[1] ? L : 0), ja = za + (ex[0] ? L : 0), jb = zb - (ex[2] ? L : 0);
          quad([ia, h, ja], [ia, h, jb], [ib, h, jb], [ib, h, ja], tc);
          const lc = [tc[0] * 1.13, tc[1] * 1.11, tc[2] * 1.05];
          if (ex[0]) quad([xa, h, za], [xa, h, ja], [xb, h, ja], [xb, h, za], lc);
          if (ex[2]) quad([xa, h, jb], [xa, h, zb], [xb, h, zb], [xb, h, jb], lc);
          if (ex[3]) quad([xa, h, ja], [xa, h, jb], [ia, h, jb], [ia, h, ja], lc);
          if (ex[1]) quad([ib, h, ja], [ib, h, jb], [xb, h, jb], [xb, h, ja], lc);
        } else {
          quad([xa, cr[0], za], [xa, cr[3], zb], [xb, cr[2], zb], [xb, cr[1], za], tc);
        }
        // walls: banded strata from the neighbour's edge (or the sea floor) up to this cell's edge
        for (const s of SIDES) {
          const cc = c + s.dc, rr = r + s.dr;
          const n = cc >= 0 && rr >= 0 && cc < EC && rr < ER ? corners[rr * EC + cc] : null;
          const tP = cr[s.P], tQ = cr[s.Q];
          const bP = n ? Math.min(n[s.nP], tP) : BOTTOM, bQ = n ? Math.min(n[s.nQ], tQ) : BOTTOM;
          if (tP - bP < 1e-3 && tQ - bQ < 1e-3) continue;
          const pp = cp[s.P], pq = cp[s.Q];
          // cut lines (heights at P and Q), bottom to top
          const lines = [[bP, bQ]];
          const lipP = tP - LIP, lipQ = tQ - LIP, lipLow = Math.min(lipP, lipQ);
          const cuts = [WATER_Y + 0.04];
          for (let y = -LH * 2; y < lipLow; y += LH) cuts.push(y);
          cuts.sort((a, b) => a - b);
          for (const y of cuts) { if (y <= Math.max(bP, bQ) || y >= lipLow) continue; lines.push([Math.min(Math.max(y, bP), tP), Math.min(Math.max(y, bQ), tQ)]); }
          if (lipP > bP || lipQ > bQ) lines.push([Math.max(lipP, bP), Math.max(lipQ, bQ)]);
          lines.push([tP, tQ]);
          for (let li = 0; li < lines.length - 1; li++) {
            const a = lines[li], b = lines[li + 1];
            if (b[0] - a[0] < 1e-4 && b[1] - a[1] < 1e-4) continue;
            const mid = (a[0] + a[1] + b[0] + b[1]) / 4, isLip = li === lines.length - 2;
            let wc;
            if (isLip) wc = grassy ? C3(PAL.lip, vary) : sand ? C3(PAL.sand, vary * 0.92) : rocky ? C3(PAL.rockA, vary) : [tc[0] * 0.82, tc[1] * 0.82, tc[2] * 0.82];
            else if (mid < WATER_Y + 0.04) wc = C3(PAL.wet, vary);
            else if (rocky) wc = C3(Math.floor(mid / LH) & 1 ? PAL.rockA : PAL.rockB, vary);
            else if (sand) wc = C3(PAL.sandWall, vary);
            else if (mid < LH * 0.6) wc = C3(PAL.deep, vary);
            else wc = C3(Math.floor(mid / LH) & 1 ? PAL.soilA : PAL.soilB, vary * (0.94 + 0.06 * Math.min(1, mid / (LH * 4))));
            quad([pp[0], a[0], pp[1]], [pq[0], a[1], pq[1]], [pq[0], b[1], pq[1]], [pp[0], b[0], pp[1]], wc);
          }
        }
      }
      if (terrain) { root.remove(terrain); terrain.geometry.dispose(); }
      const tg = new T.BufferGeometry();
      tg.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
      tg.setAttribute('color', new T.Float32BufferAttribute(col, 3));
      tg.computeVertexNormals();
      terrain = new T.Mesh(tg, terrainMat); terrain.castShadow = true; terrain.receiveShadow = true;
      root.add(terrain);

      // ---- shore distance map (chamfer distance from land, 4 texels per cell, clamped to 6 cells),
      //      padded 6 cells past the extended grid so islet shallows fade out before the map ends
      const TP = 4, PAD = 6, TCW = EC + PAD * 2, TCH = ER + PAD * 2, TW = TCW * TP, TH = TCH * TP, D = new Float32Array(TW * TH);
      for (let y = 0; y < TH; y++) for (let x = 0; x < TW; x++) {
        const c = ((x / TP) | 0) - PAD, r = ((y / TP) | 0) - PAD;
        D[y * TW + x] = c >= 0 && r >= 0 && c < EC && r < ER && corners[r * EC + c] ? 0 : 1e9;
      }
      const a1 = 1, a2 = Math.SQRT2;
      for (let y = 0; y < TH; y++) for (let x = 0; x < TW; x++) { const i = y * TW + x; let d = D[i]; if (x > 0) d = Math.min(d, D[i - 1] + a1); if (y > 0) { d = Math.min(d, D[i - TW] + a1); if (x > 0) d = Math.min(d, D[i - TW - 1] + a2); if (x < TW - 1) d = Math.min(d, D[i - TW + 1] + a2); } D[i] = d; }
      for (let y = TH - 1; y >= 0; y--) for (let x = TW - 1; x >= 0; x--) { const i = y * TW + x; let d = D[i]; if (x < TW - 1) d = Math.min(d, D[i + 1] + a1); if (y < TH - 1) { d = Math.min(d, D[i + TW] + a1); if (x < TW - 1) d = Math.min(d, D[i + TW + 1] + a2); if (x > 0) d = Math.min(d, D[i + TW - 1] + a2); } D[i] = d; }
      const px = new Uint8Array(TW * TH * 4);
      for (let i = 0; i < TW * TH; i++) { const v = Math.min(255, Math.round(Math.min(6, D[i] / TP) / 6 * 255)); px[i * 4] = v; px[i * 4 + 1] = v; px[i * 4 + 2] = v; px[i * 4 + 3] = 255; }
      if (shoreTex) shoreTex.dispose();
      shoreTex = new T.DataTexture(px, TW, TH, T.RGBAFormat, T.UnsignedByteType);
      shoreTex.minFilter = shoreTex.magFilter = T.LinearFilter; shoreTex.needsUpdate = true;
      waterU.tShore.value = shoreTex; waterU.uRect.value.set(ex0 - PAD, ez0 - PAD, TCW, TCH);

      // ---- ponds: a water quad sunk into each pond cell
      if (ponds) { root.remove(ponds); ponds.geometry.dispose(); }
      {
        const pp = [];
        for (let i = 0; i < cols * rows; i++) if (kindOf(i) === CK.POND) {
          const xa = x0 + (i % cols), za = z0 + ((i / cols) | 0), h = g.cellLevel(i) * LH - 0.07;
          pp.push(xa, h, za, xa, h, za + 1, xa + 1, h, za + 1, xa, h, za, xa + 1, h, za + 1, xa + 1, h, za);
        }
        const pg = new T.BufferGeometry(); pg.setAttribute('position', new T.Float32BufferAttribute(pp.length ? pp : [0, -9, 0, 0, -9, 0, 0, -9, 0], 3));
        ponds = new T.Mesh(pg, pondMat); root.add(ponds);
      }

      // ---- lane ribbon (cobbles) and flow chevrons, on a smoother centreline than the sim's
      const lane = g.laneCells || [];
      if (road) { root.remove(road); road.geometry.dispose(); road = null; }
      if (flow) { root.remove(flow); flow = null; }
      if (lane.length > 1) {
        const ctr = laneLine(lane, cols, x0, z0, 0.5);
        const rib = ribbon(ctr, 0.44, (x, z) => groundAt(x, z) + 0.012);
        road = new T.Mesh(rib.geo, roadMat); road.receiveShadow = true; road.renderOrder = 1; root.add(road);
        flow = new T.Mesh(rib.geo, flowMat); flow.renderOrder = 2; root.add(flow);
        flowU.uLen.value = rib.length;
      }

      // ---- portals and docks at the lane ends
      if (docks) { root.remove(docks); docks.geometry.dispose(); docks = null; }
      const kd = new Mo.Kit(); kd.aoBase = WATER_Y;
      const ends = [];
      if (g.entry && g.exit && g.open) { ends.push({ k: 'entry', x: g.entry.x, z: g.entry.z, dir: -1 }, { k: 'exit', x: g.exit.x, z: g.exit.z, dir: 1 }); }
      for (const k of ['entry', 'exit']) portals[k].visible = false;
      for (const end of ends) {
        const y = groundAt(end.x - end.dir * 0.05, end.z);
        const ax = end.x - end.dir * 0.22;
        portals[end.k].position.set(ax, y, end.z); portals[end.k].visible = true;
        end.ax = ax; end.y = y;
        // dock: planks out over the water, posts down to the sea floor
        const deck = y - 0.03, len = 1.5;
        for (let p = 0; p < 11; p++) {
          const px0 = end.x + end.dir * (0.07 + p * len / 11);
          kd.add(Mo.G.box(len / 11 - 0.02, 0.04, 0.86), { c: p % 3 === 1 ? 0xA77A4C : p % 3 === 2 ? 0x9A6E43 : 0xB0855A, p: [px0, deck, end.z], r: [0, (hash2(p, end.dir + 5) - 0.5) * 0.06, 0] });
        }
        for (const t of [0.3, 1.1]) for (const s of [-1, 1]) {
          const px0 = end.x + end.dir * t, hgt = deck - WATER_Y + 0.6;
          kd.add(Mo.G.cyl(0.045, 0.05, hgt, 6), { c: 0x6B4A30, p: [px0, deck - hgt / 2 + 0.06, end.z + s * 0.46] });
        }
        kd.add(Mo.G.box(0.06, 0.06, 0.9), { c: 0x8A5F3A, p: [end.x + end.dir * (len + 0.04), deck + 0.05, end.z] });
      }
      if (kd.count) { docks = new T.Mesh(kd.build({ aoHeight: 0.4 }), Mo.material('solid')); docks.castShadow = true; docks.receiveShadow = true; root.add(docks); }

      // ---- set dressing
      for (const k in inst) inst[k].list.length = 0;
      const placed = [];
      const clear = (x, z, r) => { for (const p of placed) if ((p[0] - x) ** 2 + (p[1] - z) ** 2 < (r + p[2]) ** 2) return false; return true; };
      const add = (type, x, y, z, s, o) => {
        const L = inst[type].list; if (L.length >= CAP[type]) return;
        L.push({ x, y, z, s, ry: o && o.ry !== undefined ? o.ry : rng.next() * TAU, pz: (o && o.pz) || 0, tint: (o && o.tint) || TINT[type][rng.int(TINT[type].length)], sy: o && o.sy });
      };
      const tree = (x, y, z) => {
        if (!clear(x, z, 0.18)) return;
        const r = rng.next(), type = r < 0.5 ? 'treeRound' : r < 0.8 ? 'treePine' : 'treePoplar';
        add(type, x, y, z, 0.8 + rng.next() * 0.4); placed.push([x, z, 0.18]);
      };
      const isWaterAt = (c, r) => c < 0 || r < 0 || c >= cols || r >= rows || kindOf(r * cols + c) === CK.WATER;
      const laneSet = new Set(lane);
      for (let i = 0; i < cols * rows; i++) {
        const k = kindOf(i); if (k === CK.WATER || k === CK.BEACON) continue;
        const c = i % cols, r = (i / cols) | 0, cx = x0 + c + 0.5, cz = z0 + r + 0.5;
        const y = g.cellLevel(i) * LH, rp = g.rampAt ? g.rampAt(i) : 0;
        const jitter = (m) => [cx + (rng.next() - 0.5) * m, cz + (rng.next() - 0.5) * m];
        const nearWater = isWaterAt(c - 1, r) || isWaterAt(c + 1, r) || isWaterAt(c, r - 1) || isWaterAt(c, r + 1);
        if (k === CK.GROVE) {
          const n = 1 + rng.int(3);
          for (let t = 0; t < n; t++) { const [x, z] = jitter(0.62); tree(x, y, z); }
          if (rng.chance(0.6)) { const [x, z] = jitter(0.7); add('bush', x, y, z, 0.8 + rng.next() * 0.5); }
          for (let t = 0; t < 2; t++) { const [x, z] = jitter(0.85); add('tuft', x, y, z, 0.8 + rng.next() * 0.6); }
        } else if (k === CK.ROCK) {
          const n = 1 + rng.int(2);
          for (let t = 0; t < n; t++) { const [x, z] = jitter(0.5); if (clear(x, z, 0.12)) { add('rock', x, y, z, 1.4 + rng.next() * 1.1); placed.push([x, z, 0.2]); } }
          if (rng.chance(0.5)) { const [x, z] = jitter(0.8); add('tuft', x, y, z, 0.9); }
        } else if (k === CK.POND) {
          const n = 2 + rng.int(3);
          for (let t = 0; t < n; t++) { const [x, z] = jitter(0.6); add('lily', x, y - 0.07, z, 0.7 + rng.next() * 0.6); }
          for (let t = 0; t < 2; t++) { const a = rng.next() * TAU; add('reeds', cx + Math.cos(a) * 0.42, y - 0.03, cz + Math.sin(a) * 0.42, 0.8 + rng.next() * 0.4); }
        } else if (k === CK.GROUND && !rp) {
          const sandy = nearWater && g.cellLevel(i) <= 1;
          if (sandy) {
            if (rng.chance(0.18)) { const [x, z] = jitter(0.6); if (clear(x, z, 0.12)) { add('rock', x, y, z, 0.8 + rng.next() * 0.8); placed.push([x, z, 0.14]); } }
          } else {
            if (rng.chance(0.32)) { const [x, z] = jitter(0.6); tree(x, y, z); }
            if (rng.chance(0.35)) { const [x, z] = jitter(0.7); if (clear(x, z, 0.1)) add('bush', x, y, z, 0.7 + rng.next() * 0.5); }
            const nt = 1 + rng.int(3);
            for (let t = 0; t < nt; t++) { const [x, z] = jitter(0.85); add('tuft', x, y, z, 0.7 + rng.next() * 0.7); }
            if (rng.chance(0.4)) { const [x, z] = jitter(0.8); add('flower', x, y, z, 0.8 + rng.next() * 0.5); }
          }
          // reeds along the water's edge
          if (nearWater) for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) if (isWaterAt(c + dc, r + dr) && rng.chance(0.45)) add('reeds', cx + dc * 0.42 + (rng.next() - 0.5) * 0.5 * (dr ? 1 : 0), y, cz + dr * 0.42 + (rng.next() - 0.5) * 0.5 * (dc ? 1 : 0), 0.8 + rng.next() * 0.5);
        } else if (k === CK.BUILD) {
          // a few flowers and tufts tucked into cell corners, clear of unit plinths
          if (rng.chance(0.22)) { const sx = rng.next() < 0.5 ? -1 : 1, sz = rng.next() < 0.5 ? -1 : 1; add(rng.chance(0.5) ? 'flower' : 'tuft', cx + sx * 0.42, y, cz + sz * 0.42, 0.55 + rng.next() * 0.3); }
        }
        void laneSet;
      }
      // stone kerbs along both sides of every lane ramp, sloped with it, so climbs read at a glance
      for (const i of lane) {
        const rp = g.rampAt ? g.rampAt(i) : 0;
        if (!rp) continue;
        const cx = x0 + (i % cols) + 0.5, cz = z0 + ((i / cols) | 0) + 0.5, ymid = (g.cellLevel(i) + 0.5) * LH;
        const ew = rp === 2 || rp === 4, slope = Math.atan(LH) * (rp === 2 || rp === 3 ? 1 : -1);
        for (const sd of [-1, 1]) add('kerb', cx + (ew ? 0 : sd * 0.47), ymid, cz + (ew ? sd * 0.47 : 0), 1, { ry: ew ? 0 : -PI / 2, pz: slope });
      }
      // lanterns along straight, flat stretches of the lane, alternating sides
      {
        let side = 1, gap = 3;
        for (let li = 2; li < lane.length - 2; li++) {
          if (--gap > 0) continue;
          const a = lane[li - 1], i = lane[li], b = lane[li + 1];
          if (i - a !== b - i || (g.rampAt && g.rampAt(i))) continue;
          const dx = (i - a) === 1 ? 1 : (i - a) === -1 ? -1 : 0, dz = dx ? 0 : ((i - a) > 0 ? 1 : -1);
          const cx = x0 + (i % cols) + 0.5, cz = z0 + ((i / cols) | 0) + 0.5;
          const nx = -dz * side, nz = dx * side;
          const x = cx + nx * 0.47, z = cz + nz * 0.47;
          add('lantern', x, g.cellLevel(i) * LH, z, 1, { ry: Math.atan2(nz, -nx) });
          side = -side; gap = 4 + rng.int(3);
        }
      }
      // islet dressing
      for (let e = 0; e < EN; e++) {
        if (!islet[e] || latt(e) >= 0) continue;
        const cx = ex0 + (e % EC) + 0.5, cz = ez0 + ((e / EC) | 0) + 0.5, y = islet[e] * LH;
        const roll = rng.next();
        if (roll < 0.55) tree(cx + (rng.next() - 0.5) * 0.5, y, cz + (rng.next() - 0.5) * 0.5);
        else if (roll < 0.8) add('rock', cx + (rng.next() - 0.5) * 0.4, y, cz + (rng.next() - 0.5) * 0.4, 1.2 + rng.next() * 1.2);
        else add('bush', cx, y, cz, 1);
        if (rng.chance(0.6)) add('tuft', cx + (rng.next() - 0.5) * 0.8, y, cz + (rng.next() - 0.5) * 0.8, 0.9);
      }
      // boats moored by the docks
      for (const end of ends) add('boat', end.x + end.dir * 0.85, WATER_Y + 0.01, end.z + 0.72, 1, { ry: end.dir > 0 ? 0.08 : PI - 0.08 });
      // arches
      for (const end of ends) add('arch', end.ax, end.y, end.z, 1, { ry: 0 });
      writeInstances();

      // ---- bounds (main island) for the camera and shadow fit
      let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9, maxY = 0;
      for (let i = 0; i < cols * rows; i++) if (kindOf(i) !== CK.WATER) {
        const xa = x0 + (i % cols), za = z0 + ((i / cols) | 0);
        minX = Math.min(minX, xa); maxX = Math.max(maxX, xa + 1); minZ = Math.min(minZ, za); maxZ = Math.max(maxZ, za + 1);
        maxY = Math.max(maxY, (g.cellLevel(i) + 1) * LH);
      }
      W.bounds = { minX, maxX, minZ, maxZ, maxY: maxY + 0.6 };
      applyQuality();
    };

    function writeInstances() {
      for (const k in inst) {
        const I = inst[k], L = I.list, mesh = I.mesh, tint = mesh.geometry.attributes.iTint;
        for (let i = 0; i < L.length; i++) {
          const p = L[i];
          _q.setFromAxisAngle(_v.set(0, 1, 0), p.ry);
          if (p.pz) { _q2.setFromAxisAngle(_v.set(0, 0, 1), p.pz); _q.multiply(_q2); }   // slope about the local long axis' normal
          _m.compose(_v.set(p.x, p.y, p.z), _q, _s.set(p.s, p.sy ? p.s * p.sy : p.s, p.s));
          mesh.setMatrixAt(i, _m);
          lin(p.tint, _c); tint.setXYZ(i, _c.r, _c.g, _c.b);
        }
        mesh.count = L.length; I.full = L.length;
        mesh.instanceMatrix.needsUpdate = true; tint.needsUpdate = true;
      }
    }

    // Lane centreline through cell centres with rounded corners, extended to the lattice edges.
    function laneLine(lane, cols, x0, z0, radius) {
      const pts = [], c = (i) => [x0 + (lane[i] % cols) + 0.5, z0 + ((lane[i] / cols) | 0) + 0.5];
      const [ax, az] = c(0), [bx, bz] = c(lane.length - 1);
      pts.push([ax - 0.5, az]);
      for (let i = 0; i < lane.length; i++) {
        const [x, z] = c(i);
        if (i === 0 || i === lane.length - 1) { pts.push([x, z]); continue; }
        const [px, pz] = c(i - 1), [nx, nz] = c(i + 1);
        const dx1 = x - px, dz1 = z - pz, dx2 = nx - x, dz2 = nz - z;
        if (dx1 === dx2 && dz1 === dz2) { pts.push([x, z]); continue; }
        const ox = x - dx1 * radius + dx2 * radius, oz = z - dz1 * radius + dz2 * radius;
        for (let k = 0; k <= 10; k++) { const th = k / 10 * PI / 2, cs = Math.cos(th), sn = Math.sin(th); pts.push([ox + radius * (-dx2 * cs + dx1 * sn), oz + radius * (-dz2 * cs + dz1 * sn)]); }
      }
      pts.push([bx + 0.5, bz]);
      return pts;
    }
    // A flat ribbon along a polyline: uv.x = distance along, uv.y = 0..1 across.
    function ribbon(pts, half, yAt) {
      const S = [];
      let L = 0;
      for (let i = 0; i < pts.length; i++) { if (i) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); S.push(L); }
      const step = 0.06, n = Math.max(2, Math.ceil(L / step) + 1);
      const posA = new Float32Array(n * 2 * 3), uvA = new Float32Array(n * 2 * 2), idx = [];
      let k = 0;
      for (let j = 0; j < n; j++) {
        const s = Math.min(L, j * L / (n - 1));
        while (k < pts.length - 2 && S[k + 1] < s) k++;
        const seg = S[k + 1] - S[k] || 1, t = (s - S[k]) / seg;
        const x = pts[k][0] + (pts[k + 1][0] - pts[k][0]) * t, z = pts[k][1] + (pts[k + 1][1] - pts[k][1]) * t;
        const tx = (pts[k + 1][0] - pts[k][0]) / seg, tz = (pts[k + 1][1] - pts[k][1]) / seg;
        const nx = -tz * half, nz = tx * half, y = yAt(x, z);
        posA.set([x + nx, y, z + nz, x - nx, y, z - nz], j * 6);
        uvA.set([s, 0, s, 1], j * 4);
        if (j) { const a = (j - 1) * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
      }
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.BufferAttribute(posA, 3));
      geo.setAttribute('uv', new T.BufferAttribute(uvA, 2));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      if (geo.attributes.normal.getY(0) < 0) { const ix = geo.index.array; for (let q = 0; q < ix.length; q += 3) { const t2 = ix[q + 1]; ix[q + 1] = ix[q + 2]; ix[q + 2] = t2; } geo.computeVertexNormals(); }
      return { geo, length: L };
    }

    // ---------------------------------------------------------------- per frame
    const flash = { entry: 0, exit: 0 };
    W.update = function (dt, t) {
      U.uTime.value = t;
      waterU.uTime.value = reduced ? t * 0.35 : t; pondMat.uniforms.uTime.value = waterU.uTime.value;
      flowU.uTime.value = t;
      for (const k of ['entry', 'exit']) {
        flash[k] = Math.max(0, flash[k] - dt * 3);
        const u = portals[k].material.uniforms; u.uTime.value = t; u.uFlash.value = flash[k];
      }
    };
    W.portalFlash = function (k) { if (flash[k] !== undefined) flash[k] = Math.min(1.2, flash[k] + 0.6); };
    const pc = PRESSURE.map((h) => lin(h));
    W.setPressure = function (p) {
      p = Math.max(0, Math.min(1, p));
      const col = flowU.uColor.value;
      if (p < 0.5) col.copy(pc[0]);
      else { const t = (p - 0.5) / 0.4; if (t < 0.5) col.copy(pc[0]).lerp(pc[1], t * 2); else col.copy(pc[1]).lerp(pc[2], Math.min(1, (t - 0.5) * 2)); }
      flowU.uSpeed.value = 0.8 + Math.max(0, (p - 0.5) / 0.4) * 1.2 + (p >= 0.9 ? 1.4 : 0);
      flowU.uHeat.value = p >= 0.85 ? Math.min(1, (p - 0.85) / 0.1) : 0;
      const heat = Math.max(0, Math.min(1, (p - 0.5) / 0.5)) * 1.2;
      portals.entry.material.uniforms.uHeat.value = heat; portals.exit.material.uniforms.uHeat.value = heat;
    };
    function applyQuality() {
      const low = quality === 'low';
      U.uCloud.value = low ? 0 : 1; waterU.uCloud.value = low ? 0 : 1; pondMat.uniforms.uCloud.value = low ? 0 : 1;
      U.uWind.value = low || reduced ? 0 : 1;
      waterU.uQ.value = low ? 0 : 1;
      const tu = inst.tuft; if (tu.full !== undefined) tu.mesh.count = low ? Math.floor(tu.full / 2) : tu.full;
    }
    W.setQuality = function (q) { quality = q; applyQuality(); };
    W.setReducedMotion = function (v) { reduced = !!v; applyQuality(); };
    W.setPressure(0);
    return W;
  }

  LO.world = { create, PAL };
})();
