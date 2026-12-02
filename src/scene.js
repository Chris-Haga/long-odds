/* Long Odds - scene.js
 * The stage: day sky and haze, the island (world.js: terrain, lane, water, portals, props), Beacon,
 * lighting, hand-written bloom, instancing batches and pooled effects. Effects sit on the terrain
 * (sc.groundAt) rather than on one flat floor.
 * three.js r128 core only. Depends on LO.models and LO.world (models.js and world.js load first).
 *
 * Usage (see the API block at the bottom of this file, and dev/gallery.html):
 *   const sc = LO.scene.create(canvas, geom, { quality: 'high' });
 *   const b = sc.createBatch(LO.models.buildUnit(look, rarity), 84);
 *   each frame: b.push(x, y, z, rotY, scale, tint, flash); ... sc.render(dt);
 * IMMEDIATE MODE: every batch, pool and status push is cleared after render(); push every frame.
 */
(function () {
  'use strict';
  const LO = globalThis.LO = globalThis.LO || {};
  const T = THREE;
  const PI = Math.PI, TAU = PI * 2;

  const QUALITY = {
    high: { dpr: 2, bloom: 2, bloomDiv: 2, shadow: 2048, msaa: 4 },
    medium: { dpr: 1.5, bloom: 1, bloomDiv: 4, shadow: 1024, msaa: 4 },
    low: { dpr: 1, bloom: 0, bloomDiv: 4, shadow: 0, msaa: 2 },
  };
  const ORDER = ['high', 'medium', 'low'];
  const FROST = 0x9CCBFF;     // slow tint for enemies

  // scratch objects (no per-frame allocation)
  const _m = new T.Matrix4(), _m2 = new T.Matrix4(), _m3 = new T.Matrix4();
  const _q = new T.Quaternion(), _q2 = new T.Quaternion();
  const _v = new T.Vector3(), _v2 = new T.Vector3(), _v3 = new T.Vector3(), _s = new T.Vector3();
  const _c = new T.Color(), _e = new T.Euler();
  const Y = new T.Vector3(0, 1, 0), ZA = new T.Vector3(0, 0, 1);
  const tmpP = { x: 0, z: 0 }, tmpT = { x: 0, z: 0 };

  function lin(hex, out) { return (out || _c).setHex(hex).convertSRGBToLinear(); }
  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function smooth(t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); }
  // invert the ACES curve (per channel, ignoring the colour matrices) so the sky lands on the ART.md hexes
  function acesFit(x) { const a = x * (x + 0.0245786) - 0.000090537, b = x * (0.983729 * x + 0.432951) + 0.238081; return a / b; }
  function invTone(hex, exposure) {
    const c = new T.Color(hex).convertSRGBToLinear(), out = [];
    for (const v of [c.r, c.g, c.b]) {
      let lo = 0, hi = 4;
      for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; (acesFit(mid * exposure / 0.6) < v ? (lo = mid) : (hi = mid)); }
      out.push((lo + hi) / 2);
    }
    return new T.Vector3(out[0], out[1], out[2]);
  }
  /** make a standard material write alpha 0 (bloom mask = not emissive) */
  function maskAlpha(mat, key) {
    const prev = mat.onBeforeCompile;
    mat.onBeforeCompile = function (sh, r) {
      if (prev) prev.call(this, sh, r);
      sh.fragmentShader = sh.fragmentShader.replace('#include <tonemapping_fragment>', 'gl_FragColor.a = 0.0;\n#include <tonemapping_fragment>');
    };
    mat.customProgramCacheKey = () => 'lo-mask-' + key;
    return mat;
  }
  const KEEP_ALPHA = { blending: T.CustomBlending, blendSrc: T.SrcAlphaFactor, blendDst: T.OneMinusSrcAlphaFactor, blendSrcAlpha: T.ZeroFactor, blendDstAlpha: T.OneFactor };

  // ------------------------------------------------------------------ instanced helper
  function makeInst(parent, geo, mat, max, opts) {
    opts = opts || {};
    const g = new T.BufferGeometry();
    for (const k in geo.attributes) g.setAttribute(k, geo.attributes[k]);
    if (geo.index) g.setIndex(geo.index);
    g.boundingSphere = new T.Sphere(new T.Vector3(), 1e4);
    const tint = new T.InstancedBufferAttribute(new Float32Array(max * 3).fill(1), 3);
    const fx = new T.InstancedBufferAttribute(new Float32Array(max * 4), 4);
    tint.setUsage(T.DynamicDrawUsage); fx.setUsage(T.DynamicDrawUsage);
    g.setAttribute('iTint', tint); g.setAttribute('iFx', fx);
    const mesh = new T.InstancedMesh(g, mat, max);
    mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
    mesh.count = 0; mesh.frustumCulled = false; mesh.visible = false;
    mesh.castShadow = !!opts.cast; mesh.receiveShadow = false;
    if (opts.order !== undefined) mesh.renderOrder = opts.order;
    parent.add(mesh);
    return { mesh, tint, fx, n: 0, max, keep: !!opts.keep };
  }
  function ipush(I, m, r, g, b, f0, f1, f2, f3) {
    if (I.n >= I.max) return -1;
    const i = I.n++;
    I.mesh.setMatrixAt(i, m);
    I.tint.setXYZ(i, r, g, b);
    I.fx.setXYZW(i, f0, f1, f2, f3);
    return i;
  }
  function iflush(I) {
    const n = I.n;
    I.mesh.count = n; I.mesh.visible = n > 0;
    if (!n) return;
    I.mesh.instanceMatrix.updateRange.count = n * 16; I.mesh.instanceMatrix.needsUpdate = true;
    I.tint.updateRange.count = n * 3; I.tint.needsUpdate = true;
    I.fx.updateRange.count = n * 4; I.fx.needsUpdate = true;
  }
  function single(parent, geo, mat, cast) {
    const I = makeInst(parent, geo, mat, 1, { cast, keep: true });
    I.n = 1; I.mesh.setMatrixAt(0, _m.identity()); I.fx.setXYZW(0, 0, 1, 7, 0); iflush(I);
    return I;
  }

  // ------------------------------------------------------------------ shaders
  const FS_VERT = 'varying vec2 vUv; void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }';
  const PREFILTER = `uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uThr; varying vec2 vUv;
    void main(){
      vec4 s = texture2D(tSrc, vUv + uTexel * vec2(-0.5,-0.5)) + texture2D(tSrc, vUv + uTexel * vec2(0.5,-0.5))
             + texture2D(tSrc, vUv + uTexel * vec2(-0.5,0.5)) + texture2D(tSrc, vUv + uTexel * vec2(0.5,0.5));
      s *= 0.25;
      float br = max(s.r, max(s.g, s.b));
      float k = smoothstep(uThr * 0.5, uThr * 1.6, br);
      gl_FragColor = vec4(min(s.rgb * clamp(s.a, 0.0, 1.0) * k, vec3(24.0)), 1.0);
    }`;
  const DOWN = `uniform sampler2D tSrc; uniform vec2 uTexel; varying vec2 vUv;
    void main(){
      vec3 s = texture2D(tSrc, vUv + uTexel * vec2(-1.0,-1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0,-1.0)).rgb
             + texture2D(tSrc, vUv + uTexel * vec2(-1.0,1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0,1.0)).rgb;
      gl_FragColor = vec4(s * 0.25, 1.0);
    }`;
  const BLUR = `uniform sampler2D tSrc; uniform vec2 uDir; varying vec2 vUv;
    void main(){
      vec3 c = texture2D(tSrc, vUv).rgb * 0.2270270;
      c += texture2D(tSrc, vUv + uDir * 1.3846154).rgb * 0.3162162;
      c += texture2D(tSrc, vUv - uDir * 1.3846154).rgb * 0.3162162;
      c += texture2D(tSrc, vUv + uDir * 3.2307692).rgb * 0.0702703;
      c += texture2D(tSrc, vUv - uDir * 3.2307692).rgb * 0.0702703;
      gl_FragColor = vec4(c, 1.0);
    }`;
  const COMPOSITE = () => LO.models.toneMapGLSL + `
    uniform sampler2D tScene; uniform sampler2D tB1; uniform sampler2D tB2;
    uniform float uBloom; uniform vec2 uW; uniform float uExposure; uniform vec3 uEdge; uniform float uEdgeA; uniform float uTime; uniform vec2 uRes;
    varying vec2 vUv;
    float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main(){
      vec3 c = texture2D(tScene, vUv).rgb;
      if (uBloom > 0.5) { c += texture2D(tB1, vUv).rgb * uW.x; if (uBloom > 1.5) c += texture2D(tB2, vUv).rgb * uW.y; }
      vec2 q = vUv - 0.5;
      c *= mix(1.0, 0.9, smoothstep(0.4, 1.0, length(q * vec2(1.0, 1.15)) * 1.25));   // soft daylight vignette
      vec3 o = lo_srgb(lo_aces(c, uExposure));
      // edge glow: a thin, soft vignette in the rarity colour (display space), peaking at uEdgeA
      if (uEdgeA > 0.001) {
        vec2 dpx = min(vUv, 1.0 - vUv) * uRes;
        float d = min(dpx.x, dpx.y) / (min(uRes.x, uRes.y) * 0.055);
        float eg = exp(-d * 2.4) * (0.85 + 0.15 * sin(uTime * 7.0));
        o = mix(o, uEdge, clamp(eg * uEdgeA, 0.0, 0.36));
      }
      o += (hash(vUv * uRes + fract(uTime)) - 0.5) / 255.0;
      gl_FragColor = vec4(o, 1.0);
    }`;

  const SKY_VERT = 'varying vec2 vUv; void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.9999, 1.0); }';
  // Day sky behind everything (mostly hidden by the sea at the default tilt): zenith to haze, with
  // a few soft drifting clouds.
  const SKY_FRAG = `
    uniform vec3 uTop; uniform vec3 uBot; uniform float uAspect; uniform float uTime;
    varying vec2 vUv;
    float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float vnoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
      return mix(mix(h21(i), h21(i+vec2(1,0)), f.x), mix(h21(i+vec2(0,1)), h21(i+vec2(1,1)), f.x), f.y); }
    float fbm(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 4; i++){ s += vnoise(p) * a; p *= 2.03; a *= 0.5; } return s; }
    void main(){
      vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
      vec3 col = mix(uBot, uTop, smoothstep(0.0, 1.0, vUv.y));
      float cl = smoothstep(0.48, 0.78, fbm(p * vec2(1.6, 4.0) + vec2(uTime * 0.008, 0.0))) * smoothstep(0.25, 0.75, vUv.y);
      col = mix(col, uBot * 1.12, cl * 0.55);
      gl_FragColor = vec4(col, 0.0);
    }`;

  // ------------------------------------------------------------------ stand-in / geometry helpers
  function sampleTrack(geom) {
    const L = geom.pathLength, N = Math.max(240, Math.ceil(L / 0.08));
    const pts = [], tans = [], nrm = [];
    const cx = geom.gridOrigin.x + geom.cols * geom.cellSize / 2, cz = geom.gridOrigin.z + geom.rows * geom.cellSize / 2;
    let area = 0;
    for (let i = 0; i < N; i++) {
      const s = i / N * L;
      geom.pointAt(s, tmpP); geom.tangentAt(s, tmpT);
      const tl = Math.hypot(tmpT.x, tmpT.z) || 1;
      pts.push(tmpP.x, tmpP.z); tans.push(tmpT.x / tl, tmpT.z / tl);
    }
    for (let i = 0; i < N; i++) { const j = (i + 1) % N; area += pts[i * 2] * pts[j * 2 + 1] - pts[j * 2] * pts[i * 2 + 1]; }
    const sg = area > 0 ? -1 : 1;   // +normal points out of the loop
    for (let i = 0; i < N; i++) nrm.push(tans[i * 2 + 1] * sg, -tans[i * 2] * sg);
    return { N, L, pts, tans, nrm, cx, cz };
  }

  // ====================================================================================================
  function create(canvas, geom, opts) {
    opts = opts || {};
    const Mo = LO.models, STYLE = Mo.STYLE;
    const renderer = new T.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: !!opts.preserveDrawingBuffer });
    renderer.outputEncoding = T.sRGBEncoding;
    renderer.toneMapping = T.NoToneMapping; // ACES is applied in our composite pass
    renderer.info.autoReset = false;
    renderer.shadowMap.enabled = true; renderer.shadowMap.type = T.PCFSoftShadowMap;
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = false;
    const isGL2 = renderer.capabilities.isWebGL2;
    const anis = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const halfOK = isGL2 ? !!renderer.extensions.get('EXT_color_buffer_float') || !!renderer.extensions.get('EXT_color_buffer_half_float') : !!renderer.extensions.get('OES_texture_half_float');
    const HDR_TYPE = halfOK ? T.HalfFloatType : T.UnsignedByteType;

    const scene = new T.Scene();
    scene.environment = Mo.getEnvironment(renderer);
    // light sea haze: far water and islets fade toward the sky colour
    scene.fog = new T.FogExp2(lin(0xBFDDEA, new T.Color()).getHex(), 0.011);
    const camera = new T.PerspectiveCamera(STYLE.camera.fov, 1, 0.5, 200);
    // an explicit setting (the in-game override) wins over the system preference
    const reduced = typeof opts.reducedMotion === 'boolean' ? opts.reducedMotion : !!(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches);

    const sc = {
      scene, camera, renderer, geom, trackY: 0, quality: opts.quality || 'high', autoQuality: opts.autoQuality !== false,
      onQualityChange: null, time: 0, timeScale: 1, reducedMotion: reduced, pitchDeg: STYLE.camera.pitchDeg, yawDeg: 0,
      stats: { calls: 0, triangles: 0, cpuMs: 0, frameMs: 16.7 },
    };
    const allMaterials = [];
    let track = sampleTrack(geom);
    sc.track = track;

    // ---------------------------------------------------------------- lights
    const lights = Mo.addLights(scene, true);
    const key = lights.key;
    key.shadow.bias = -0.0004; key.shadow.normalBias = 0.02;
    let cx = track.cx, cz = track.cz;
    let minX = -8, maxX = 8, minZ = -5, maxZ = 5;

    // ---------------------------------------------------------------- sky
    const tri = new T.BufferGeometry();
    tri.setAttribute('position', new T.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    const skyU = {
      uTop: { value: invTone(0x6FAEE0, STYLE.exposure) }, uBot: { value: invTone(0xCFE7F3, STYLE.exposure) },
      uAspect: { value: 1 }, uTime: { value: 0 },
    };
    const sky = new T.Mesh(tri, new T.ShaderMaterial({ uniforms: skyU, vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, depthTest: false, depthWrite: false }));
    sky.frustumCulled = false; sky.renderOrder = -100; scene.add(sky);

    // ---------------------------------------------------------------- the island (world.js, rebuilt per map by layoutMap)
    const W = LO.world.create(scene, { reducedMotion: reduced });
    sc.world = W;
    allMaterials.push(...W.materials);
    const LH = () => geom.levelHeight || 0.42;
    const CK = LO.CELL || { WATER: 0, GROUND: 1, ROAD: 2, BUILD: 3, BEACON: 4, ROCK: 5, POND: 6, GROVE: 7 };
    /** world y of the ground at (x, z): terrain, ramps included; the sea off the island */
    const groundAt = (x, z) => W.groundAt(x, z);
    sc.groundAt = groundAt;
    function cellTop(i) {
      if (!geom.cellKind) return 0;
      const k = geom.cellKind(i), lv = geom.cellLevel(i), h = LH();
      if (k === CK.WATER) return W.WATER_Y;
      if (k === CK.POND) return lv * h - 0.07;
      return lv * h;
    }
    sc.cellTop = cellTop;

    // ---------------------------------------------------------------- beacon
    let bcx = 0, bcz = 0;
    sc.beaconPos = { x: 0, z: 0 };
    const bm = Mo.buildBeacon();
    const beacon = new T.Group(); scene.add(beacon);
    const bBase = single(beacon, bm.base, Mo.material('solid'), true);
    const bFacets = single(beacon, bm.facets, Mo.material('facets'), true);
    const bCore = single(beacon, bm.core.geometry, Mo.material('solid'), false);
    const bCrown = single(beacon, bm.crown.geometry, Mo.material('solid'), true);
    bBase.mesh.receiveShadow = true;
    const beaconState = { level: 1, pulseT: 99, pulseI: 1 };
    Mo.shared.uLevel.value = 1;

    // pulse ring around the Beacon (small; PLAN.md section 9 reworks it)
    const pulseU = { uT: { value: 99 }, uI: { value: 0 }, uC: { value: new T.Vector2(0, 0) }, uB: { value: new T.Vector2(1, 0.5) }, uMax: { value: 2.6 } };
    const pulseGeo = new T.PlaneGeometry(8, 8); pulseGeo.rotateX(-PI / 2);
    const pulse = new T.Mesh(pulseGeo, new T.ShaderMaterial({
      uniforms: pulseU, transparent: true, depthWrite: false, blending: T.AdditiveBlending,
      vertexShader: 'varying vec2 vW; void main(){ vec4 w = modelMatrix * vec4(position,1.0); vW = w.xz; gl_Position = projectionMatrix * viewMatrix * w; }',
      fragmentShader: `uniform float uT; uniform float uI; uniform vec2 uC; uniform vec2 uB; uniform float uMax; varying vec2 vW;
        float sdRB(vec2 p, vec2 b, float r){ vec2 q = abs(p) - b + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
        void main(){
          float r = uT * 4.0;
          float d = sdRB(vW - uC, uB + vec2(r), 0.25 + r * 0.32);
          float fade = (1.0 - smoothstep(uMax * 0.4, uMax, r)) * uI * 0.5;
          float ring = exp(-d * d / 0.0025) * 0.75 + exp(-d * d / 0.03) * 0.18;
          vec3 c = vec3(1.0, 0.74, 0.42) * ring * fade;
          gl_FragColor = vec4(c, clamp(ring * fade, 0.0, 1.0));
        }`,
    }));
    pulse.visible = false; pulse.renderOrder = 3;
    scene.add(pulse);

    // ---------------------------------------------------------------- map layout (also sc.setMap)
    const fitPts = [];
    function layoutMap() {
      W.setMap(geom);
      const wb = W.bounds;
      minX = wb.minX; maxX = wb.maxX; minZ = wb.minZ; maxZ = wb.maxZ;
      sc.bounds = { minX, maxX, minZ, maxZ };
      cx = (minX + maxX) / 2; cz = (minZ + maxZ) / 2;
      key.target.position.set(cx, 0, cz);
      key.position.set(cx, 0, cz).add(_v.fromArray(STYLE.key.dir).normalize().multiplyScalar(30));
      lights.rim.position.set(cx, 0, cz).add(_v.fromArray(STYLE.rim.dir).normalize().multiplyScalar(30));
      const cam = key.shadow.camera;
      cam.position.copy(key.position); cam.lookAt(key.target.position); cam.updateMatrixWorld(true);
      const inv = cam.matrixWorldInverse;
      let l = 1e9, r = -1e9, b = 1e9, t = -1e9, n = 1e9, f = -1e9;
      for (const x of [minX - 1.6, maxX + 1.6]) for (const z of [minZ, maxZ]) for (const y of [W.WATER_Y - 0.2, wb.maxY + 1.2]) {
        _v.set(x, y, z).applyMatrix4(inv);
        l = Math.min(l, _v.x); r = Math.max(r, _v.x); b = Math.min(b, _v.y); t = Math.max(t, _v.y); n = Math.min(n, -_v.z); f = Math.max(f, -_v.z);
      }
      cam.left = l - 0.3; cam.right = r + 0.3; cam.bottom = b - 0.3; cam.top = t + 0.3; cam.near = Math.max(0.1, n - 1); cam.far = f + 1;
      cam.updateProjectionMatrix();
      // beacon
      const bc = geom.beaconCenter || { x: geom.gridOrigin.x + geom.cols * geom.cellSize / 2, z: geom.gridOrigin.z + geom.rows * geom.cellSize / 2 };
      bcx = bc.x; bcz = bc.z; sc.beaconPos = { x: bcx, z: bcz };
      const by = geom.heightAt ? Math.max(0, geom.heightAt(bcx + 0.01, bcz + 0.01)) : 0;
      beacon.position.set(bcx, by, bcz);
      pulse.position.set(bcx, by + 0.012, bcz); pulseU.uC.value.set(bcx, bcz);
      // camera fit points: the island's footprint at ground and at mid height, the Beacon, the portals
      fitPts.length = 0;
      for (const x of [minX, maxX]) for (const z of [minZ, maxZ]) for (const y of [0, wb.maxY * 0.5]) fitPts.push(new T.Vector3(x, y, z));
      fitPts.push(new T.Vector3(bcx, by + 1.6, bcz));
      if (geom.entry) fitPts.push(new T.Vector3(geom.entry.x - 0.3, (geom.entry.y || 0) + 1.2, geom.entry.z));
      if (geom.exit) fitPts.push(new T.Vector3(geom.exit.x + 0.3, (geom.exit.y || 0) + 1.2, geom.exit.z));
    }
    layoutMap();

    // ---------------------------------------------------------------- shared pools
    const addMat = Mo.additiveMaterial(), addFres = Mo.additiveMaterial({ fresnel: true });
    const pools = {};
    pools.plinth = makeInst(scene, Mo.buildPlinth().geometry, Mo.material('pips'), 200, { cast: false });
    pools.plinth.mesh.receiveShadow = true;
    pools.halo = makeInst(scene, Mo.fxGeometry('halo'), Mo.material('solid'), 96);
    const glowMat = new T.ShaderMaterial({
      transparent: true, depthWrite: false, blending: T.AdditiveBlending,
      vertexShader: `attribute vec3 iTint; attribute vec4 iFx; varying vec2 vUv; varying vec3 vC; varying float vA;
        void main(){ vUv = uv; vC = iTint; vA = iFx.x; gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position,1.0); }`,
      fragmentShader: `varying vec2 vUv; varying vec3 vC; varying float vA;
        void main(){ float d = length(vUv - 0.5) * 2.0; float a = pow(max(1.0 - d, 0.0), 2.2); gl_FragColor = vec4(vC * a * vA, a * vA * 0.5); }`,
    });
    pools.glow = makeInst(scene, Mo.fxGeometry('disc'), glowMat, 160, { order: 1 });
    const blobMat = new T.ShaderMaterial(Object.assign({
      transparent: true, depthWrite: false,
      vertexShader: `attribute vec4 iFx; varying vec2 vUv; varying float vA; void main(){ vUv = uv; vA = iFx.x; gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position,1.0); }`,
      fragmentShader: `varying vec2 vUv; varying float vA; void main(){ float d = length(vUv - 0.5) * 2.0; float a = pow(max(1.0 - d, 0.0), 1.3) * vA; gl_FragColor = vec4(0.0, 0.0, 0.0, a); }`,
    }, KEEP_ALPHA));
    pools.blob = makeInst(scene, Mo.fxGeometry('disc'), blobMat, 700, { order: 1 });
    pools.rim = makeInst(scene, Mo.fxGeometry('rim'), Mo.material('solid'), 600);
    pools.stun = makeInst(scene, Mo.fxGeometry('stun'), addMat, 256, { order: 6 });
    pools.mark = makeInst(scene, Mo.fxGeometry('mark'), addMat, 256, { order: 6 });
    const hpGeo = new T.PlaneGeometry(1, 0.075);
    const hpMat = new T.ShaderMaterial(Object.assign({
      transparent: true, depthWrite: false, depthTest: false,
      vertexShader: `attribute vec3 iTint; attribute vec4 iFx; varying vec2 vUv; varying vec3 vC; varying float vF;
        void main(){ vUv = uv; vC = iTint; vF = iFx.x; gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position,1.0); }`,
      fragmentShader: `varying vec2 vUv; varying vec3 vC; varying float vF;
        void main(){ vec2 e = min(vUv, 1.0 - vUv); float border = step(e.x, 0.03) + step(e.y, 0.2);
          vec3 c = vUv.x < vF ? vC : vec3(0.05, 0.06, 0.09);
          c = mix(c, vec3(0.02, 0.025, 0.04), clamp(border, 0.0, 1.0));
          gl_FragColor = vec4(c, 0.92); }`,
    }, KEEP_ALPHA));
    pools.hp = makeInst(scene, hpGeo, hpMat, 512, { order: 20 });

    // cell highlights (84 soft squares, additive, under the units)
    const cellN = 2048;   // capacity: lattice cells of the largest map
    const cellMat = new T.ShaderMaterial({
      transparent: true, depthWrite: false, blending: T.AdditiveBlending,
      uniforms: { uTime: { value: 0 } },
      vertexShader: `attribute vec3 iTint; attribute vec4 iFx; varying vec2 vUv; varying vec3 vC; varying vec2 vA;
        void main(){ vUv = uv; vC = iTint; vA = iFx.xy; gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position,1.0); }`,
      fragmentShader: `uniform float uTime; varying vec2 vUv; varying vec3 vC; varying vec2 vA;
        void main(){ vec2 q = abs(vUv - 0.5) * 2.0; float e = max(q.x, q.y);
          float fill = smoothstep(1.0, 0.35, e) * 0.55;
          float edge = smoothstep(0.80, 0.9, e) * smoothstep(1.0, 0.93, e);
          float pulse = 0.75 + 0.25 * sin(uTime * 5.0) * vA.y;
          float a = (fill + edge * 1.2) * vA.x * pulse;
          gl_FragColor = vec4(vC * a, clamp(a, 0.0, 1.0)); }`,
    });
    allMaterials.push(cellMat);
    const cells = makeInst(scene, Mo.fxGeometry('aura'), cellMat, cellN, { order: 1, keep: true });
    const cellState = new Array(cellN).fill(null), cellAura = new Array(cellN).fill(null);
    let cellsDirty = true;
    const HL = { occupied: [0xFFE3C2, 0.22, 0], hover: [0xF2B45A, 0.35, 0], valid: [0xF2B45A, 0.6, 1], invalid: [0xFF5A3C, 0.55, 1], selected: [0xFFE3C2, 0.75, 1], target: [0x7FD8FF, 0.5, 1] };
    function rebuildCells() {
      cells.n = 0; let any = false;
      for (let r = 0; r < geom.rows; r++) for (let c = 0; c < geom.cols; c++) {
        const i = r * geom.cols + c, st = cellState[i], au = cellAura[i];
        if (i >= cellN) break;
        let R = 0, G = 0, B = 0, A = 0, P = 0;
        if (au) { lin(au[0]); R += _c.r * au[1]; G += _c.g * au[1]; B += _c.b * au[1]; A = 1; }
        if (st && HL[st]) { const h = HL[st]; lin(h[0]); R += _c.r * h[1] * 2; G += _c.g * h[1] * 2; B += _c.b * h[1] * 2; A = 1; P = h[2]; }
        if (!A) continue;
        any = true;
        const x = geom.gridOrigin.x + (c + 0.5) * geom.cellSize, z = geom.gridOrigin.z + (r + 0.5) * geom.cellSize;
        _m.compose(_v.set(x, cellTop(i) + 0.014, z), _q.identity(), _s.set(geom.cellSize * 0.98, 1, geom.cellSize * 0.98));
        ipush(cells, _m, R, G, B, 1, P, 0, 0);
      }
      iflush(cells); cells.mesh.visible = any; cellsDirty = false;
    }

    // ---------------------------------------------------------------- particles
    const PMAX = 4096;
    const pPos = new Float32Array(PMAX * 3), pCol = new Float32Array(PMAX * 3), pSize = new Float32Array(PMAX), pAlpha = new Float32Array(PMAX);
    const pVel = new Float32Array(PMAX * 3), pLife = new Float32Array(PMAX), pMax = new Float32Array(PMAX), pGrav = new Float32Array(PMAX), pDrag = new Float32Array(PMAX), pS0 = new Float32Array(PMAX), pFlick = new Float32Array(PMAX);
    const pFloor = new Float32Array(PMAX);   // ground under the emission point: particles bounce there
    let pHead = 0, pAlive = 0;
    const pg = new T.BufferGeometry();
    const pPosA = new T.BufferAttribute(pPos, 3).setUsage(T.DynamicDrawUsage), pColA = new T.BufferAttribute(pCol, 3).setUsage(T.DynamicDrawUsage);
    const pSizeA = new T.BufferAttribute(pSize, 1).setUsage(T.DynamicDrawUsage), pAlphaA = new T.BufferAttribute(pAlpha, 1).setUsage(T.DynamicDrawUsage);
    pg.setAttribute('position', pPosA); pg.setAttribute('aColor', pColA); pg.setAttribute('aSize', pSizeA); pg.setAttribute('aAlpha', pAlphaA);
    const partU = { uPx: { value: 500 } };
    const particles = new T.Points(pg, new T.ShaderMaterial({
      uniforms: partU, transparent: true, depthWrite: false, blending: T.AdditiveBlending,
      vertexShader: `attribute vec3 aColor; attribute float aSize; attribute float aAlpha; uniform float uPx; varying vec3 vC; varying float vA;
        void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); vC = aColor; vA = aAlpha;
          gl_PointSize = aAlpha > 0.003 ? max(aSize * uPx / -mv.z, 1.5) : 0.0; gl_Position = projectionMatrix * mv; }`,
      fragmentShader: `varying vec3 vC; varying float vA;
        void main(){ float d = length(gl_PointCoord - 0.5) * 2.0; float a = smoothstep(1.0, 0.0, d); a *= a; float core = smoothstep(0.4, 0.0, d);
          gl_FragColor = vec4(vC * (a + core * 1.2) * vA, clamp((a + core) * vA, 0.0, 1.0)); }`,
    }));
    particles.frustumCulled = false; particles.renderOrder = 10; scene.add(particles);
    function emit(x, y, z, vx, vy, vz, r, g, b, size, life, grav, drag, flick) {
      const i = pHead; pHead = (pHead + 1) % PMAX;
      pPos[i * 3] = x; pPos[i * 3 + 1] = y; pPos[i * 3 + 2] = z;
      pVel[i * 3] = vx; pVel[i * 3 + 1] = vy; pVel[i * 3 + 2] = vz;
      pCol[i * 3] = r; pCol[i * 3 + 1] = g; pCol[i * 3 + 2] = b;
      pS0[i] = size; pSize[i] = size; pLife[i] = life; pMax[i] = life; pGrav[i] = grav; pDrag[i] = drag; pFlick[i] = flick || 0; pAlpha[i] = 1;
      pFloor[i] = Math.min(y, groundAt(x, z)) + 0.02;
    }
    const load = () => clamp(pAlive / (PMAX * 0.8), 0, 1);
    function thin(n) { return Math.max(1, Math.round(n * clamp(1 - load() * 0.85, 0.15, 1))); }
    function updateParticles(dt) {
      let alive = 0;
      for (let i = 0; i < PMAX; i++) {
        if (pLife[i] <= 0) { if (pAlpha[i] !== 0) { pAlpha[i] = 0; } continue; }
        pLife[i] -= dt;
        if (pLife[i] <= 0) { pAlpha[i] = 0; continue; }
        alive++;
        const d = Math.exp(-pDrag[i] * dt);
        pVel[i * 3] *= d; pVel[i * 3 + 1] = pVel[i * 3 + 1] * d + pGrav[i] * dt; pVel[i * 3 + 2] *= d;
        pPos[i * 3] += pVel[i * 3] * dt; pPos[i * 3 + 1] += pVel[i * 3 + 1] * dt; pPos[i * 3 + 2] += pVel[i * 3 + 2] * dt;
        if (pPos[i * 3 + 1] < pFloor[i] && pVel[i * 3 + 1] < 0) { pPos[i * 3 + 1] = pFloor[i]; pVel[i * 3 + 1] *= -0.3; }
        const t = pLife[i] / pMax[i];
        let a = t < 0.7 ? t / 0.7 : 1; a = Math.min(a, (1 - t) * 12 + 0.0);
        if (pFlick[i] > 0) a *= 0.6 + 0.4 * Math.sin((pLife[i] * 37 + i) * pFlick[i]);
        pAlpha[i] = clamp(a, 0, 1);
        pSize[i] = pS0[i] * (0.4 + 0.6 * t);
      }
      pAlive = alive;
      pPosA.needsUpdate = pColA.needsUpdate = pSizeA.needsUpdate = pAlphaA.needsUpdate = true;
    }

    // ---------------------------------------------------------------- one-shot effect pools
    const rings = makeInst(scene, Mo.fxGeometry('ring'), addMat, 128, { order: 7 });
    const ringRec = []; for (let i = 0; i < 128; i++) ringRec.push({ t: 1, life: 0, x: 0, y: 0, z: 0, r0: 0, r1: 1, c: new T.Color(), a: 1, w: 1 });
    let ringHead = 0;
    const colMat = new T.ShaderMaterial({
      transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide,
      vertexShader: `attribute vec3 iTint; attribute vec4 iFx; varying vec2 vUv; varying vec3 vC; varying float vA; varying float vF;
        void main(){ vUv = uv; vC = iTint; vA = iFx.x; vec4 mv = modelViewMatrix * instanceMatrix * vec4(position,1.0);
          vec3 n = normalize(normalMatrix * mat3(instanceMatrix) * normal); vF = 1.0 - abs(dot(n, normalize(-mv.xyz))); gl_Position = projectionMatrix * mv; }`,
      fragmentShader: `varying vec2 vUv; varying vec3 vC; varying float vA; varying float vF;
        void main(){ float h = vUv.y; float a = pow(1.0 - h, 1.6) * (0.25 + 1.4 * pow(vF, 2.0)) * vA; gl_FragColor = vec4(vC * a * 2.0, clamp(a, 0.0, 1.0)); }`,
    });
    const columns = makeInst(scene, Mo.fxGeometry('column'), colMat, 24, { order: 8 });
    const colRec = []; for (let i = 0; i < 24; i++) colRec.push({ t: 1, life: 0, x: 0, y: 0, z: 0, c: new T.Color(), r: 0.35, h: 6 });
    let colHead = 0;
    const shardMesh = makeInst(scene, Mo.fxGeometry('shard'), Mo.material('solid'), 320);
    const shardRec = []; for (let i = 0; i < 320; i++) shardRec.push({ t: 0, x: 0, y: 0, z: 0, floor: 0, vx: 0, vy: 0, vz: 0, rx: 0, ry: 0, wx: 0, wy: 0, s: 1 });
    let shardHead = 0;

    // bolts: dynamic ribbon mesh
    const BMAX = 72, BPTS = 26;
    const bRec = []; for (let i = 0; i < BMAX; i++) bRec.push({ t: 0, life: 0, n: 0, pts: new Float32Array(16 * 3), c: new T.Color(), w: 0.13 });
    let bHead = 0;
    const bvN = BMAX * BPTS * 2;
    const bPos = new Float32Array(bvN * 3), bCol = new Float32Array(bvN * 3), bV = new Float32Array(bvN), bIdx = new Uint16Array(BMAX * (BPTS - 1) * 6);
    const bg = new T.BufferGeometry();
    const bPosA = new T.BufferAttribute(bPos, 3).setUsage(T.DynamicDrawUsage), bColA = new T.BufferAttribute(bCol, 3).setUsage(T.DynamicDrawUsage), bVA = new T.BufferAttribute(bV, 1).setUsage(T.DynamicDrawUsage);
    bg.setAttribute('position', bPosA); bg.setAttribute('aColor', bColA); bg.setAttribute('aV', bVA);
    const bIdxA = new T.BufferAttribute(bIdx, 1).setUsage(T.DynamicDrawUsage); bg.setIndex(bIdxA);
    const boltMesh = new T.Mesh(bg, new T.ShaderMaterial({
      transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide,
      vertexShader: 'attribute vec3 aColor; attribute float aV; varying vec3 vC; varying float vV; void main(){ vC = aColor; vV = aV; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: 'varying vec3 vC; varying float vV; void main(){ float e = 1.0 - abs(vV * 2.0 - 1.0); float a = pow(e, 4.0) * 2.6 + e * 0.35; gl_FragColor = vec4(vC * a, clamp(a, 0.0, 1.0)); }',
    }));
    boltMesh.frustumCulled = false; boltMesh.renderOrder = 9; scene.add(boltMesh);
    const jit = new Float32Array(BPTS * 3);

    // tracers (fire-and-forget projectiles)
    const TR = {
      kinetic: { I: makeInst(scene, Mo.buildProjectile('kinetic'), addMat, 600, { order: 9 }), speed: 15, arc: 0 },
      thermal: { I: makeInst(scene, Mo.buildProjectile('thermal'), addMat, 400, { order: 9 }), speed: 7.5, arc: 0.18 },
      arc: { I: makeInst(scene, Mo.buildProjectile('arc'), addMat, 300, { order: 9 }), speed: 11, arc: 0.05 },
    };
    for (const k in TR) { TR[k].rec = []; TR[k].head = 0; for (let i = 0; i < TR[k].I.max; i++) TR[k].rec.push({ t: 1, dur: 0, fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0, on: false }); }
    const KCOL = [1.0, 0.86, 0.55], TCOL = [1.0, 0.36, 0.12], ACOL1 = 0x7FD8FF, ACOL2 = 0xC49BFF;

    // capsules
    const cap = Mo.buildCapsule();
    const capTop = makeInst(scene, cap.top, Mo.material('solid'), 24, { cast: true });
    const capBot = makeInst(scene, cap.bottom, Mo.material('solid'), 24, { cast: true });
    const capRec = []; for (let i = 0; i < 24; i++) capRec.push({ on: false, t: 0, x: 0, z: 0, gy: 0, ri: 0, shake: 0, open: 0, opened: false, onOpen: null, seed: 0, fountain: 0 });
    let capHead = 0;

    // edge glow + shake + slow-mo
    const edge = { c: new T.Color(0, 0, 0), s: new T.Color(0, 0, 0), i: 0, decay: 2.6 };
    let shakeAmt = 0, slowT = 0, slowScale = 1;

    // ---------------------------------------------------------------- render targets and bloom
    const fsCam = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const fsScene = new T.Scene(); const fsMesh = new T.Mesh(tri, null); fsMesh.frustumCulled = false; fsScene.add(fsMesh);
    const mkMat = (frag, uniforms) => { const m = new T.ShaderMaterial({ uniforms, vertexShader: FS_VERT, fragmentShader: frag, depthTest: false, depthWrite: false }); allMaterials.push(m); return m; };
    const preMat = mkMat(PREFILTER, { tSrc: { value: null }, uTexel: { value: new T.Vector2() }, uThr: { value: 0.75 } });
    const downMat = mkMat(DOWN, { tSrc: { value: null }, uTexel: { value: new T.Vector2() } });
    const blurMat = mkMat(BLUR, { tSrc: { value: null }, uDir: { value: new T.Vector2() } });
    const compU = { tScene: { value: null }, tB1: { value: null }, tB2: { value: null }, uBloom: { value: 2 }, uW: { value: new T.Vector2(0.9, 0.75) }, uExposure: { value: STYLE.exposure }, uEdge: { value: new T.Vector3() }, uEdgeA: { value: 0 }, uTime: { value: 0 }, uRes: { value: new T.Vector2(1, 1) } };
    const compMat = mkMat(COMPOSITE(), compU);
    let rtScene = null, rtA = null, rtA2 = null, rtB = null, rtB2 = null;
    const rtOpts = { type: HDR_TYPE, minFilter: T.LinearFilter, magFilter: T.LinearFilter, depthBuffer: false };
    function makeTargets(w, h) {
      [rtScene, rtA, rtA2, rtB, rtB2].forEach((t) => t && t.dispose());
      const q = QUALITY[sc.quality];
      if (isGL2 && q.msaa > 0) { rtScene = new T.WebGLMultisampleRenderTarget(w, h, { type: HDR_TYPE, depthBuffer: true }); rtScene.samples = q.msaa; }
      else rtScene = new T.WebGLRenderTarget(w, h, { type: HDR_TYPE, depthBuffer: true });
      const d = q.bloomDiv;
      const aw = Math.max(1, Math.round(w / d)), ah = Math.max(1, Math.round(h / d));
      rtA = new T.WebGLRenderTarget(aw, ah, rtOpts); rtA2 = new T.WebGLRenderTarget(aw, ah, rtOpts);
      rtB = new T.WebGLRenderTarget(Math.max(1, aw >> 1), Math.max(1, ah >> 1), rtOpts); rtB2 = new T.WebGLRenderTarget(Math.max(1, aw >> 1), Math.max(1, ah >> 1), rtOpts);
    }
    function pass(mat, target) { fsMesh.material = mat; renderer.setRenderTarget(target); renderer.render(fsScene, fsCam); }
    function blur(src, tmp, spread) {
      blurMat.uniforms.tSrc.value = src.texture; blurMat.uniforms.uDir.value.set(spread / src.width, 0); pass(blurMat, tmp);
      blurMat.uniforms.tSrc.value = tmp.texture; blurMat.uniforms.uDir.value.set(0, spread / src.height); pass(blurMat, src);
    }

    // ---------------------------------------------------------------- camera framing
    const view = { w: 1, h: 1, insets: { top: 0, right: 0, bottom: 0, left: 0 }, target: new T.Vector3(cx, 0, cz), base: new T.Vector3() };
    // yaw turns the whole view about the vertical axis: 0 = -z at the top of the screen (landscape board),
    // 90 = -x at the top (the board's long side runs down a portrait phone screen)
    function yawDir() { const y = (sc.yawDeg || 0) * PI / 180; return { dx: Math.sin(y), dz: Math.cos(y) }; } // world direction of "screen down"
    function placeCamera(dist) {
      const p = sc.pitchDeg * PI / 180, d = yawDir();
      camera.position.set(view.target.x + d.dx * Math.sin(p) * dist, view.target.y + Math.cos(p) * dist, view.target.z + d.dz * Math.sin(p) * dist);
      camera.up.set(-d.dx, 0, -d.dz); // so that pitch 0 is a clean overhead view with "screen up" pointing the right way
      camera.lookAt(view.target);
      camera.updateMatrixWorld(true);
    }
    function fits(dist, margin, res) {
      placeCamera(dist);
      let ymin = 1e9, ymax = -1e9, xmin = 1e9, xmax = -1e9;
      for (const p of fitPts) { _v.copy(p).project(camera); xmin = Math.min(xmin, _v.x); xmax = Math.max(xmax, _v.x); ymin = Math.min(ymin, _v.y); ymax = Math.max(ymax, _v.y); }
      if (res) { res.ymin = ymin; res.ymax = ymax; res.xmin = xmin; res.xmax = xmax; }
      const lim = 1 - margin;
      return xmin >= -lim && xmax <= lim && ymin >= -lim && ymax <= lim;
    }
    function frame() {
      const ins = view.insets, fw = Math.max(1, view.w - ins.left - ins.right), fh = Math.max(1, view.h - ins.top - ins.bottom);
      camera.clearViewOffset();
      camera.aspect = fw / fh; camera.fov = STYLE.camera.fov; camera.updateProjectionMatrix();
      view.target.set(cx, 0, cz);
      const res = {};
      let dist = 30;
      for (let it = 0; it < 3; it++) {
        let lo = 4, hi = 400;
        for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; (fits(mid, STYLE.camera.margin) ? (hi = mid) : (lo = mid)); }
        dist = hi; fits(dist, STYLE.camera.margin, res);
        const off = (res.ymin + res.ymax) / 2, offx = (res.xmin + res.xmax) / 2;
        const hh = dist * Math.tan(STYLE.camera.fov * PI / 360), d = yawDir();
        // screen up = (-dx, -dz), screen right = (dz, -dx) on the ground plane
        view.target.x += -d.dx * off * hh + d.dz * offx * hh * camera.aspect;
        view.target.z += -d.dz * off * hh - d.dx * offx * hh * camera.aspect;
      }
      placeCamera(dist);
      view.base.copy(camera.position);
      view.dist = dist;
      camera.near = Math.max(0.5, dist * 0.3); camera.far = dist * 3 + 40;
      camera.setViewOffset(fw, fh, -ins.left, -ins.top, view.w, view.h);
      camera.updateProjectionMatrix();
      // particle size scale: pixels per world unit at distance 1
      partU.uPx.value = renderer.getPixelRatio() * view.h * camera.projectionMatrix.elements[5] * 0.5;
    }

    // ---------------------------------------------------------------- quality
    const world = W;
    function applyQuality() {
      const q = QUALITY[sc.quality];
      const dpr = Math.min(globalThis.devicePixelRatio || 1, q.dpr);
      renderer.setPixelRatio(dpr);
      renderer.setSize(view.w, view.h, false);
      const W = Math.max(1, Math.round(view.w * dpr)), H = Math.max(1, Math.round(view.h * dpr));
      makeTargets(W, H);
      const shadows = q.shadow > 0;
      if (renderer.shadowMap.enabled !== shadows || key.shadow.mapSize.x !== q.shadow) {
        renderer.shadowMap.enabled = shadows; key.castShadow = shadows;
        if (shadows) { key.shadow.mapSize.set(q.shadow, q.shadow); if (key.shadow.map) { key.shadow.map.dispose(); key.shadow.map = null; } }
        Mo.material('solid').needsUpdate = true; Mo.material('pips').needsUpdate = true; Mo.material('facets').needsUpdate = true;
        allMaterials.forEach((m) => (m.needsUpdate = true));
      }
      compU.uBloom.value = q.bloom; compU.uRes.value.set(W, H);
      world.setQuality(sc.quality);
      frame();
    }
    sc.setQuality = function (q) {
      if (!QUALITY[q]) return;
      sc.quality = q; perf.acc = 0; perf.slow = 0;
      applyQuality();
      if (sc.onQualityChange) sc.onQualityChange(q);
    };
    const perf = { acc: 0, slow: 0, n: 0, sum: 0 };

    sc.resize = function (w, h, insets) {
      view.w = Math.max(1, w | 0); view.h = Math.max(1, h | 0);
      if (insets) view.insets = { top: insets.top || 0, right: insets.right || 0, bottom: insets.bottom || 0, left: insets.left || 0 };
      skyU.uAspect.value = view.w / view.h;
      applyQuality();
    };
    sc.setPitch = function (deg) { sc.pitchDeg = deg; frame(); };
    sc.setYaw = function (deg) { if (sc.yawDeg === deg) return; sc.yawDeg = deg; frame(); };
    function boardRect() {
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (const p of fitPts) {
        _v.copy(p).project(camera);
        const x = (_v.x + 1) / 2 * view.w, y = (1 - _v.y) / 2 * view.h;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
    }
    /** screen rect (CSS px) the board would cover for this size, insets and yaw; changes nothing */
    sc.fitRect = function (w, h, insets, yaw) {
      const sv = { w: view.w, h: view.h, insets: view.insets, yaw: sc.yawDeg };
      view.w = Math.max(1, w | 0); view.h = Math.max(1, h | 0); view.insets = insets; sc.yawDeg = yaw;
      frame();
      const r = boardRect();
      view.w = sv.w; view.h = sv.h; view.insets = sv.insets; sc.yawDeg = sv.yaw;
      frame();
      return r;
    };
    sc.boardRect = boardRect;

    // ---------------------------------------------------------------- public: board helpers
    sc.cellCenter = function (c, r, out) { out = out || {}; out.x = geom.gridOrigin.x + (c + 0.5) * geom.cellSize; out.z = geom.gridOrigin.z + (r + 0.5) * geom.cellSize; out.y = Math.max(0, cellTop(r * geom.cols + c)); return out; };
    /** swap in a new map: terrain, road, Beacon, gate, lights, shadows and camera fit */
    sc.setMap = function (g) {
      if (!g || g === geom) return;
      geom = g; sc.geom = g;
      track = sampleTrack(geom); sc.track = track;
      layoutMap();
      for (let i = 0; i < cellN; i++) { cellState[i] = null; cellAura[i] = null; }
      cellsDirty = true;
      frame();
    };
    sc.cellAt = function (x, z, out) {
      const c = Math.floor((x - geom.gridOrigin.x) / geom.cellSize), r = Math.floor((z - geom.gridOrigin.z) / geom.cellSize);
      if (c < 0 || r < 0 || c >= geom.cols || r >= geom.rows) return false;
      out.c = c; out.r = r; return true;
    };
    sc.highlightCell = function (c, r, state) {
      if (c < 0 || r < 0 || c >= geom.cols || r >= geom.rows) return;
      const i = r * geom.cols + c; if (cellState[i] === (state || null)) return;
      cellState[i] = state || null; cellsDirty = true;
    };
    sc.clearHighlights = function () { for (let i = 0; i < cellN; i++) cellState[i] = null; cellsDirty = true; };
    sc.setCellAura = function (c, r, hex, intensity) {
      if (c < 0 || r < 0 || c >= geom.cols || r >= geom.rows) return;
      const i = r * geom.cols + c;
      cellAura[i] = hex === null || hex === undefined || !intensity ? null : [hex, intensity];
      cellsDirty = true;
    };
    sc.clearAuras = function () { for (let i = 0; i < cellN; i++) cellAura[i] = null; cellsDirty = true; };

    sc.worldToScreen = function (x, y, z, out) {
      _v.set(x, y, z).project(camera);
      out.x = (_v.x + 1) / 2 * view.w; out.y = (1 - _v.y) / 2 * view.h; out.z = _v.z; out.visible = _v.z < 1;
      return out;
    };
    /** pointer ray vs the terrain (cubes, ramps, the sea): out{x,y,z} of the first hit; false if none */
    sc.pickSurface = function (px, py, out) {
      const nx = px / view.w * 2 - 1, ny = -(py / view.h * 2 - 1);
      _v.set(nx, ny, -1).unproject(camera); _v2.set(nx, ny, 1).unproject(camera); _v2.sub(_v).normalize();
      if (_v2.y > -1e-4) return false;
      const top = W.bounds.maxY + 0.3, bot = W.WATER_Y;
      const t0 = Math.max(0, (top - _v.y) / _v2.y), t1 = (bot - _v.y) / _v2.y;
      const at = (t, o) => { o.x = _v.x + _v2.x * t; o.y = _v.y + _v2.y * t; o.z = _v.z + _v2.z * t; return o; };
      const step = 0.04;
      let prev = t0;
      for (let t = t0; t <= t1 + step; t += step) {
        at(t, out);
        if (out.y <= groundAt(out.x, out.z)) {
          let a = prev, b = t;
          for (let k = 0; k < 12; k++) { const m = (a + b) / 2; at(m, out); if (out.y <= groundAt(out.x, out.z)) b = m; else a = m; }
          at(b, out);
          return true;
        }
        prev = t;
      }
      return false;
    };
    sc.screenToGround = function (px, py, out, planeY) {
      const nx = px / view.w * 2 - 1, ny = -(py / view.h * 2 - 1);
      _v.set(nx, ny, -1).unproject(camera); _v2.set(nx, ny, 1).unproject(camera);
      _v2.sub(_v);
      const y0 = planeY || 0;
      if (Math.abs(_v2.y) < 1e-6) return false;
      const t = (y0 - _v.y) / _v2.y;
      if (t < 0) return false;
      out.x = _v.x + _v2.x * t; out.z = _v.z + _v2.z * t; out.y = y0;
      return true;
    };

    // ---------------------------------------------------------------- pressure / beacon
    /** overrun pressure 0..1: lane flow colour and speed, heartbeat at 0.85+, portal heat */
    sc.setPressure = function (p) { p = clamp(p, 0, 1); sc.pressure = p; W.setPressure(p); };
    sc.setPressure(0);
    sc.setBeaconLevel = function (n) {
      beaconState.level = n;
      Mo.shared.uLevel.value = Math.min(n, bm.facetCount);
      const over = Math.max(0, n - bm.facetCount) * 0.08;
      bFacets.fx.setXYZW(0, 0, 1 + over, 7, 0); bFacets.fx.needsUpdate = true;
    };
    sc.pulseBeacon = function (level) {
      beaconState.pulseT = 0; beaconState.pulseI = 0.7 + Math.min(level === undefined ? beaconState.level : level, 12) * 0.05;
      pulse.visible = true;
    };
    function updateBeacon(dt) {
      const b = beaconState; b.pulseT += dt;
      const t = b.pulseT;
      const flare = Math.exp(-t * 3.5) * b.pulseI * 0.4;
      _m.makeRotationY(sc.time * bm.core.speed); _m.setPosition(bm.core.offset[0], bm.core.offset[1] + Math.sin(sc.time * 1.3) * 0.03, bm.core.offset[2]);
      bCore.mesh.setMatrixAt(0, _m); bCore.mesh.instanceMatrix.needsUpdate = true;
      bCore.fx.setXYZW(0, flare * 0.6, 1 + flare * 1.5 + 0.12 * Math.sin(sc.time * 2.1), 7, 0); bCore.fx.needsUpdate = true;
      _m.makeRotationY(sc.time * bm.crown.speed); _m.setPosition(bm.crown.offset[0], bm.crown.offset[1], bm.crown.offset[2]);
      bCrown.mesh.setMatrixAt(0, _m); bCrown.mesh.instanceMatrix.needsUpdate = true;
      const over = Math.max(0, b.level - bm.facetCount) * 0.08;
      bFacets.fx.setXYZW(0, flare * 0.15, 1 + over + flare * 1.2, 7, 0); bFacets.fx.needsUpdate = true;
      pulseU.uT.value = t; pulseU.uI.value = b.pulseI;
      if (t > 0.8) pulse.visible = false;
    }

    // ---------------------------------------------------------------- effects API
    const fx = {};
    sc.fx = fx;
    fx.burst = function (x, z, color, count, o) {
      o = o || {};
      const y = o.y === undefined ? groundAt(x, z) + 0.35 : o.y, n = thin(count || 16), sp = o.speed || 2.6;
      lin(color === undefined ? 0xFFDCA0 : color, _c); const br = o.bright || 2.2;
      for (let i = 0; i < n; i++) {
        const a = Math.random() * TAU, u = Math.random(), s = sp * (0.35 + 0.65 * Math.random());
        const h = Math.sqrt(1 - u * u);
        emit(x, y, z, Math.cos(a) * h * s, (u * 0.9 + 0.3) * s, Math.sin(a) * h * s, _c.r * br, _c.g * br, _c.b * br, (o.size || 0.09) * (0.6 + Math.random() * 0.8), (o.life || 0.6) * (0.6 + Math.random() * 0.6), o.grav === undefined ? -7 : o.grav, o.drag || 1.8, 0);
      }
    };
    fx.embers = function (x, y, z, color, count) {
      lin(color === undefined ? 0xFF7A3A : color, _c); const n = thin(count || 4);
      for (let i = 0; i < n; i++) emit(x + (Math.random() - 0.5) * 0.2, y, z + (Math.random() - 0.5) * 0.2, (Math.random() - 0.5) * 0.3, 0.4 + Math.random() * 0.6, (Math.random() - 0.5) * 0.3, _c.r * 2.4, _c.g * 2.4, _c.b * 2.4, 0.06 + Math.random() * 0.05, 0.5 + Math.random() * 0.5, 0.8, 1.2, 9);
    };
    fx.ring = function (x, z, radius, color, o) {
      o = o || {};
      const r = ringRec[ringHead]; ringHead = (ringHead + 1) % ringRec.length;
      r.t = 0; r.life = o.life || 0.45; r.x = x; r.z = z; r.y = o.y === undefined ? groundAt(x, z) + 0.03 : o.y; r.r0 = o.r0 === undefined ? radius * 0.15 : o.r0; r.r1 = radius; lin(color === undefined ? 0xFFDCA0 : color, r.c); r.a = o.alpha || 1.6; r.w = o.width || 1;
    };
    fx.column = function (x, z, color, o) {
      o = o || {};
      const r = colRec[colHead]; colHead = (colHead + 1) % colRec.length;
      r.t = 0; r.life = o.life || 1.0; r.x = x; r.z = z; r.y = groundAt(x, z) + 0.02; lin(color === undefined ? 0xFFE3C2 : color, r.c); r.r = o.radius || 0.36; r.h = o.height || 6;
    };
    fx.bolt = function (points, color, o) {
      o = o || {};
      const r = bRec[bHead]; bHead = (bHead + 1) % BMAX;
      const n = Math.min(points.length, 16);
      for (let i = 0; i < n; i++) { const p = points[i]; r.pts[i * 3] = p.x; r.pts[i * 3 + 1] = p.y === undefined ? 0.5 : p.y; r.pts[i * 3 + 2] = p.z; }
      r.n = n; r.t = 0; r.life = o.life || 0.16; lin(color === undefined ? ACOL1 : color, r.c); r.c.multiplyScalar(o.bright || 2.2); r.w = o.width || 0.14;
    };
    fx.tracer = function (from, to, type, o) {
      const P = TR[type] || TR.kinetic;
      if (type === 'arc' && !(o && o.orb)) {
        _v3.set(from.x, from.y === undefined ? 0.45 : from.y, from.z);
        fx.bolt([from, to], Math.random() < 0.5 ? ACOL1 : ACOL2, { life: 0.12, width: 0.11 });
        impact('arc', to.x, to.y === undefined ? 0.2 : to.y, to.z);
        return;
      }
      const r = P.rec[P.head]; P.head = (P.head + 1) % P.rec.length;
      r.fx = from.x; r.fy = from.y === undefined ? 0.45 : from.y; r.fz = from.z;
      r.tx = to.x; r.ty = to.y === undefined ? 0.2 : to.y; r.tz = to.z;
      const d = Math.hypot(r.tx - r.fx, r.tz - r.fz, r.ty - r.fy);
      r.dur = Math.max(0.05, d / P.speed); r.t = 0; r.on = true; r.arc = P.arc * d;
    };
    function impact(type, x, y, z) {
      if (type === 'thermal') { fx.burst(x, z, 0xFF7A3A, 6, { y, speed: 1.4, life: 0.5, grav: 1.5, size: 0.09 }); fx.ring(x, z, 0.35, 0xFF6A2A, { y: y - 0.1, life: 0.3, alpha: 1 }); }
      else if (type === 'arc') { fx.burst(x, z, ACOL1, 4, { y, speed: 2, life: 0.25, size: 0.07, grav: 0 }); fx.ring(x, z, 0.3, ACOL2, { y: y - 0.1, life: 0.22, alpha: 1.2 }); }
      else fx.burst(x, z, 0xFFE2A0, 3, { y, speed: 2.2, life: 0.25, size: 0.06 });
    }
    fx.impact = function (type, x, z, y) { impact(type, x, y === undefined ? 0.2 : y, z); };
    fx.shards = function (x, z, count, o) {
      o = o || {};
      const n = Math.max(2, Math.round((count || 8) * clamp(1 - load() * 0.6, 0.4, 1)));
      const gy = groundAt(x, z), y = gy + 0.15;
      for (let i = 0; i < n; i++) {
        const r = shardRec[shardHead]; shardHead = (shardHead + 1) % shardRec.length;
        const a = Math.random() * TAU, s = 1.2 + Math.random() * 1.8;
        r.t = 1.1 + Math.random() * 0.5; r.x = x; r.y = y; r.z = z; r.floor = gy + 0.03; r.vx = Math.cos(a) * s; r.vz = Math.sin(a) * s; r.vy = 1.5 + Math.random() * 2.2;
        r.rx = Math.random() * TAU; r.ry = Math.random() * TAU; r.wx = (Math.random() - 0.5) * 18; r.wy = (Math.random() - 0.5) * 18; r.s = (o.scale || 1) * (0.7 + Math.random() * 0.7);
      }
      fx.burst(x, z, 0xFF5A3C, Math.round(n * 1.5), { y: y + 0.05, speed: 2.2, life: 0.5, size: 0.08 });
      fx.burst(x, z, 0xFFB070, Math.round(n * 0.8), { y: y + 0.05, speed: 1.0, life: 0.7, size: 0.05, grav: 1.2 });
    };
    fx.shake = function (amount) { if (sc.reducedMotion) return; shakeAmt = Math.max(shakeAmt, amount === undefined ? 0.3 : amount); };
    fx.edgeGlow = function (color, intensity, decay) { const hx = color === undefined ? 0xFFB547 : color; lin(hx, edge.c); edge.s.setHex(hx); edge.i = Math.max(edge.i, intensity === undefined ? 0.8 : intensity); edge.decay = decay || 2.6; };
    sc.slowMo = function (duration, scale) { if (sc.reducedMotion) return; slowT = duration; slowScale = scale === undefined ? 0.35 : scale; };

    // ---------------------------------------------------------------- reveal
    const SHAKE = [0.0, 0.08, 0.22, 0.38, 0.55, 0.75, 0.9];
    const BURST = [14, 20, 30, 42, 64, 72, 96];
    const DROP = 0.17, BOUNCE = 0.12, CAP_REST = Mo.PLINTH_TOP + cap.radius;
    /** reveal(x, z, rarity, { onOpen(), reducedMotion }) -> { openAt } seconds until the capsule splits */
    sc.reveal = function (x, z, rarity, o) {
      o = o || {};
      const ri = Mo.rarityIndex(rarity);
      const r = capRec[capHead]; capHead = (capHead + 1) % capRec.length;
      const rm = sc.reducedMotion || o.reducedMotion;
      r.on = true; r.t = 0; r.x = x; r.z = z; r.gy = groundAt(x, z); r.ri = ri; r.shake = SHAKE[ri] * (rm ? 0.4 : 1); r.opened = false; r.onOpen = o.onOpen || null; r.seed = Math.random() * 10; r.fountain = 0; r.rm = rm;
      r.open = DROP + BOUNCE + r.shake;
      return { openAt: r.open };
    };
    function openCapsule(r) {
      const rc = Mo.RARITY_COLOR[r.ri], ri = r.ri, cy = r.gy + CAP_REST;
      lin(rc, _c);
      emit(r.x, cy, r.z, 0, 0, 0, 1.2 + _c.r * 2, 1.2 + _c.g * 2, 1.2 + _c.b * 2, 1.3 + ri * 0.25, 0.22 + ri * 0.03, 0, 0, 0);
      emit(r.x, cy, r.z, 0, 0.2, 0, _c.r * 2.5, _c.g * 2.5, _c.b * 2.5, 2.4 + ri * 0.4, 0.45 + ri * 0.05, 0, 0, 0);
      fx.burst(r.x, r.z, rc, BURST[ri], { y: cy, speed: 2.2 + ri * 0.35, life: 0.55 + ri * 0.08, size: 0.1 });
      fx.burst(r.x, r.z, 0xFFFFFF, 6 + ri * 2, { y: cy, speed: 1.4, life: 0.3, size: 0.12, bright: 3 });
      fx.ring(r.x, r.z, 0.7 + ri * 0.18, rc, { y: r.gy + 0.05, life: 0.45 + ri * 0.05, alpha: 2 });
      if (ri >= 2) fx.column(r.x, r.z, rc, { life: 0.8 + ri * 0.12, radius: 0.3 + ri * 0.03 });
      if (ri >= 3) r.fountain = 0.5 + (ri - 3) * 0.2;
      if (ri >= 4 && !r.rm) { fx.edgeGlow(ri === 6 ? 0xFF6A3D : rc, ri >= 5 ? 0.65 : 0.55); fx.shake(ri >= 5 ? 0.45 : 0.25); }
      if (ri >= 5) { fx.ring(r.x, r.z, 2.2, ri === 6 ? Mo.MYTHIC_COLOR2 : rc, { y: r.gy + 0.05, life: 0.9, alpha: 1.6 }); if (!r.rm) sc.slowMo(0.55, 0.35); }
      if (r.onOpen) r.onOpen();
    }
    function updateCapsules(dt) {
      for (const r of capRec) {
        if (!r.on) continue;
        r.t += dt;
        const t = r.t;
        let y, rx = 0, rz = 0, sep = 0, sc2 = 1, seam = 0.4;
        const rest = r.gy + CAP_REST;
        if (t < DROP) { const u = t / DROP; y = rest + (1 - u * u) * 3.2; }
        else if (t < DROP + BOUNCE) { const u = (t - DROP) / BOUNCE; y = rest + Math.sin(u * PI) * 0.14; if (u < 0.05) fx.ring(r.x, r.z, 0.45, 0xDDE6F5, { y: r.gy + 0.06, life: 0.25, alpha: 0.8 }); }
        else if (t < r.open) {
          y = rest; const u = (t - DROP - BOUNCE) / Math.max(r.shake, 1e-3);
          const amp = 0.05 + 0.18 * u;
          rx = Math.sin(t * 46 + r.seed) * amp; rz = Math.cos(t * 39 + r.seed) * amp;
          seam = 0.4 + u * 2.2 + Math.sin(t * 60) * 0.3 * u;
        } else {
          if (!r.opened) { r.opened = true; openCapsule(r); }
          const u = (t - r.open) / 0.32;
          y = rest; sep = u; sc2 = Math.max(0, 1 - u); seam = 3 * (1 - u);
          if (r.fountain > 0) {
            r.fountain -= dt; lin(Mo.RARITY_COLOR[r.ri], _c);
            const n = Math.max(1, Math.round(thin(3)));
            for (let i = 0; i < n; i++) { const a = Math.random() * TAU, s = 0.5 + Math.random() * 0.8; emit(r.x, r.gy + 0.3, r.z, Math.cos(a) * s, 4 + Math.random() * 2.5, Math.sin(a) * s, _c.r * 2.4, _c.g * 2.4, _c.b * 2.4, 0.08, 1.0, -8, 0.6, 0); }
          }
          if (u >= 1 && r.fountain <= 0) { r.on = false; continue; }
          if (u >= 1) continue;
        }
        _e.set(rx, 0, rz); _q.setFromEuler(_e);
        // top half: lifts and tumbles away; bottom half: sinks
        _q2.setFromAxisAngle(_v.set(1, 0, 0.3).normalize(), -sep * 1.6); _q2.premultiply(_q);
        _m.compose(_v.set(r.x - sep * 0.15, y + sep * 0.55, r.z - sep * 0.35), _q2, _s.set(sc2, sc2, sc2));
        lin(0xE8EEF8); ipush(capTop, _m, _c.r, _c.g, _c.b, 0, seam, 7, 0);
        _m.compose(_v.set(r.x, y - sep * 0.2, r.z + sep * 0.15), _q, _s.set(sc2, sc2, sc2));
        ipush(capBot, _m, _c.r, _c.g, _c.b, 0, seam, 7, 0);
      }
    }

    // ---------------------------------------------------------------- per-frame effect updates
    function updateRings(dt) {
      for (const r of ringRec) {
        if (r.t >= 1) continue;
        r.t += dt / r.life; if (r.t >= 1) continue;
        const e = 1 - Math.pow(1 - r.t, 3), rad = r.r0 + (r.r1 - r.r0) * e, a = (1 - r.t) * (1 - r.t) * r.a;
        _m.compose(_v.set(r.x, r.y, r.z), _q.identity(), _s.set(rad, 1, rad));
        ipush(rings, _m, r.c.r, r.c.g, r.c.b, a, 0, 0, 0);
      }
    }
    function updateColumns(dt) {
      for (const r of colRec) {
        if (r.t >= 1) continue;
        r.t += dt / r.life; if (r.t >= 1) continue;
        const grow = smooth(r.t * 5), a = (1 - smooth((r.t - 0.35) / 0.65)) * 1.0, rad = r.r * (1 + r.t * 0.4);
        _m.compose(_v.set(r.x, r.y, r.z), _q.identity(), _s.set(rad, r.h * grow, rad));
        ipush(columns, _m, r.c.r, r.c.g, r.c.b, a, 0, 0, 0);
      }
    }
    function updateShards(dt) {
      for (const r of shardRec) {
        if (r.t <= 0) continue;
        r.t -= dt; if (r.t <= 0) continue;
        r.vy -= 9 * dt; r.x += r.vx * dt; r.y += r.vy * dt; r.z += r.vz * dt;
        if (r.y < r.floor) { r.y = r.floor; r.vy *= -0.35; r.vx *= 0.6; r.vz *= 0.6; r.wx *= 0.6; r.wy *= 0.6; }
        r.rx += r.wx * dt; r.ry += r.wy * dt;
        const s = r.s * Math.min(1, r.t / 0.3);
        _e.set(r.rx, r.ry, 0); _q.setFromEuler(_e);
        _m.compose(_v.set(r.x, r.y, r.z), _q, _s.set(s, s, s));
        ipush(shardMesh, _m, 1, 1, 1, 0, Math.min(1, r.t), 7, 0);
      }
    }
    function updateBolts(dt) {
      let vi = 0, ii = 0;
      for (const r of bRec) {
        if (r.t >= r.life) continue;
        r.t += dt; if (r.t >= r.life) continue;
        const fade = 1 - r.t / r.life;
        // subdivide + jitter
        let m = 0;
        for (let k = 0; k < r.n - 1 && m < BPTS - 1; k++) {
          const ax = r.pts[k * 3], ay = r.pts[k * 3 + 1], az = r.pts[k * 3 + 2], bx = r.pts[k * 3 + 3], by = r.pts[k * 3 + 4], bz = r.pts[k * 3 + 5];
          const len = Math.hypot(bx - ax, bz - az), sub = Math.max(2, Math.min(8, Math.round(len / 0.28), BPTS - 1 - m));
          const px = -(bz - az) / (len || 1), pz = (bx - ax) / (len || 1);
          for (let j = 0; j < sub; j++) {
            const u = j / sub, amp = (j === 0 ? 0 : 1) * Math.min(0.16, len * 0.12);
            const off = (Math.random() - 0.5) * 2 * amp;
            jit[m * 3] = ax + (bx - ax) * u + px * off; jit[m * 3 + 1] = ay + (by - ay) * u + (Math.random() - 0.5) * amp * 0.6; jit[m * 3 + 2] = az + (bz - az) * u + pz * off;
            m++;
          }
        }
        const L = r.n - 1; jit[m * 3] = r.pts[L * 3]; jit[m * 3 + 1] = r.pts[L * 3 + 1]; jit[m * 3 + 2] = r.pts[L * 3 + 2]; m++;
        const base = vi;
        for (let j = 0; j < m; j++) {
          const j0 = Math.max(0, j - 1), j1 = Math.min(m - 1, j + 1);
          let dx = jit[j1 * 3] - jit[j0 * 3], dz = jit[j1 * 3 + 2] - jit[j0 * 3 + 2]; const dl = Math.hypot(dx, dz) || 1; dx /= dl; dz /= dl;
          const w = r.w * (0.7 + 0.3 * fade);
          bPos[vi * 3] = jit[j * 3] - dz * w; bPos[vi * 3 + 1] = jit[j * 3 + 1]; bPos[vi * 3 + 2] = jit[j * 3 + 2] + dx * w;
          bPos[vi * 3 + 3] = jit[j * 3] + dz * w; bPos[vi * 3 + 4] = jit[j * 3 + 1]; bPos[vi * 3 + 5] = jit[j * 3 + 2] - dx * w;
          bCol[vi * 3] = bCol[vi * 3 + 3] = r.c.r * fade; bCol[vi * 3 + 1] = bCol[vi * 3 + 4] = r.c.g * fade; bCol[vi * 3 + 2] = bCol[vi * 3 + 5] = r.c.b * fade;
          bV[vi] = 0; bV[vi + 1] = 1;
          vi += 2;
        }
        for (let j = 0; j < m - 1; j++) { const a = base + j * 2; bIdx[ii++] = a; bIdx[ii++] = a + 2; bIdx[ii++] = a + 1; bIdx[ii++] = a + 1; bIdx[ii++] = a + 2; bIdx[ii++] = a + 3; }
      }
      bg.setDrawRange(0, ii); boltMesh.visible = ii > 0;
      if (ii) { bPosA.needsUpdate = bColA.needsUpdate = bVA.needsUpdate = bIdxA.needsUpdate = true; }
    }
    function updateTracers(dt) {
      for (const type in TR) {
        const P = TR[type];
        for (const r of P.rec) {
          if (!r.on) continue;
          r.t += dt / r.dur;
          if (r.t >= 1) { r.on = false; impact(type, r.tx, r.ty, r.tz); continue; }
          const u = r.t, x = r.fx + (r.tx - r.fx) * u, z = r.fz + (r.tz - r.fz) * u, y = r.fy + (r.ty - r.fy) * u + Math.sin(u * PI) * r.arc;
          const rot = Math.atan2(-(r.tz - r.fz), r.tx - r.fx);
          _q.setFromAxisAngle(Y, rot);
          const s = type === 'kinetic' ? 1 : 0.9 + 0.2 * Math.sin(sc.time * 30 + u * 9);
          _m.compose(_v.set(x, y, z), _q, _s.set(s, s, s));
          const c = type === 'kinetic' ? KCOL : type === 'thermal' ? TCOL : null;
          if (c) ipush(P.I, _m, 1, 1, 1, 1, 0, 0, 0); else ipush(P.I, _m, 1, 1, 1, 1, 0, 0, 0);
          if (type === 'thermal' && Math.random() < 0.55 * (1 - load())) emit(x, y, z, (Math.random() - 0.5) * 0.3, 0.3, (Math.random() - 0.5) * 0.3, 2.2, 0.7, 0.2, 0.08, 0.3, 0.5, 2, 0);
        }
      }
    }

    // ---------------------------------------------------------------- batches (units / enemies / any model)
    const batches = [];
    const auraCol = new T.Color();
    class Batch {
      constructor(model, max, o) {
        o = o || {};
        this.model = model; this.max = max; this.n = 0;
        this.isUnit = model.plinth === true && o.plinth !== false;
        this.isEnemy = !!model.rim && !model.plinth;
        // spinners are merged and animated in the vertex shader: one draw call per model (+ its shadow)
        const sv = Mo.spinVersion(model);
        if (allMaterials.indexOf(sv.material) < 0) allMaterials.push(sv.material);
        this.main = makeInst(scene, sv.geometry, sv.material, max, { cast: o.castShadow !== false });
        if (sv.depthMaterial) this.main.mesh.customDepthMaterial = sv.depthMaterial;
        this.spin = [];
        this.shell = model.shell ? makeInst(scene, model.shell, addFres, max, { order: 5 }) : null;
        this.rarityColor = this.isUnit ? new T.Color(Mo.RARITY_COLOR[model.rarity]).convertSRGBToLinear() : null;
        this.glowColor = model.glow ? new T.Color(model.glow.color).convertSRGBToLinear() : null;
        this.auraColor = model.aura ? new T.Color(model.aura.color).convertSRGBToLinear() : null;
        batches.push(this);
      }
      /**
       * push(x, y, z, rotY, scale, tint, flash, armor) -> instance index (or -1 when full)
       * y: ground height (0 for units on the board, sc.trackY for enemies). tint: hex or -1 (none).
       * flash: 0..1 white hit flash. armor (enemies): hex rim colour or -1 (none). Units add plinth,
       * halo, ground glow and aura particles automatically; enemies add their armor rim and shell.
       */
      push(x, y, z, rotY, scale, tint, flash, armor, pitch) {
        if (this.n >= this.max) return -1;
        const i = this.n;
        const s = scale === undefined ? 1 : scale;
        _q.setFromAxisAngle(Y, rotY || 0);
        if (pitch) { _q2.setFromAxisAngle(ZA, pitch); _q.multiply(_q2); }   // nose up a ramp (models face +X)
        _m.compose(_v.set(x, y, z), _q, _s.set(s, s, s));
        let tr = 1, tg = 1, tb = 1;
        if (tint !== undefined && tint !== null && tint >= 0) { lin(tint); tr = _c.r; tg = _c.g; tb = _c.b; }
        const fl = flash || 0;
        const ph = Math.abs(Math.sin(x * 12.9898 + z * 78.233) * 43758.5453) % 1; // stable per-position spinner phase
        ipush(this.main, _m, tr, tg, tb, fl, 1, 7, ph);
        this.n++;
        const m = this.model;
        const blob = !renderer.shadowMap.enabled;
        if (this.isUnit) {
          if (s > 0.05) {
            _m.compose(_v.set(x, y, z), _q.identity(), _s.set(s, s, s));
            ipush(pools.plinth, _m, this.rarityColor.r, this.rarityColor.g, this.rarityColor.b, fl, 1 + (m.rarity >= 5 ? 0.4 : 0), m.rarity + 1, 0);
          }
          if (m.halo) {
            _e.set(0.08 * Math.sin(sc.time * 0.9 + x), sc.time * 0.8 + z, 0.08 * Math.cos(sc.time * 0.7 + x)); _q2.setFromEuler(_e);
            const hr = m.halo.r * s;
            _m.compose(_v.set(x, y + m.halo.y * s + Math.sin(sc.time * 2 + x) * 0.02, z), _q2, _s.set(hr, hr, hr));
            const hc = this.rarityColor;
            ipush(pools.halo, _m, hc.r, hc.g, hc.b, 0, 1, 7, 0);
          }
          if (m.glow) {
            const gr = m.glow.r * s, pulse = 1 + 0.15 * Math.sin(sc.time * 2.2 + x * 3);
            _m.compose(_v.set(x, y + 0.004, z), _q.identity(), _s.set(gr, 1, gr));
            ipush(pools.glow, _m, this.glowColor.r, this.glowColor.g, this.glowColor.b, m.glow.i * pulse, 0, 0, 0);
          }
          if (m.aura && s > 0.5 && Math.random() < m.aura.rate * frameDt * (1 - load() * 0.8)) {
            const a = Math.random() * TAU, rr = (0.2 + Math.random() * 0.3) * s, c = this.auraColor;
            const kind = m.aura.kind;
            if (kind === 'spark') emit(x + Math.cos(a) * rr, y + m.height * s * (0.4 + Math.random() * 0.6), z + Math.sin(a) * rr, 0, 1.2 + Math.random(), 0, c.r * 3, c.g * 3, c.b * 3, 0.05, 0.45, -2, 1, 0);
            else if (kind === 'mote') emit(x + Math.cos(a) * rr * 1.4, y + 0.1 + Math.random() * 0.3, z + Math.sin(a) * rr * 1.4, Math.cos(a) * 0.05, 0.25 + Math.random() * 0.2, Math.sin(a) * 0.05, c.r * 2.2, c.g * 2.2, c.b * 2.2, 0.07, 2.2, 0, 0.3, 3);
            else emit(x + Math.cos(a) * rr * 1.6, y + 0.1, z + Math.sin(a) * rr * 1.6, Math.cos(a) * 0.1, 0.5 + Math.random() * 0.5, Math.sin(a) * 0.1, c.r * 2.8, c.g * 2.4, c.b * 2, 0.08, 1.4, 0.3, 0.6, 7);
          }
          if (blob) { const br = 0.5 * s; _m.compose(_v.set(x, y + 0.002, z), _q.identity(), _s.set(br, 1, br)); ipush(pools.blob, _m, 0, 0, 0, 0.55, 0, 0, 0); }
        } else if (this.isEnemy) {
          if (armor !== undefined && armor !== null && armor >= 0) {
            lin(armor);
            const rr = m.rim.r * s;
            _m.compose(_v.set(x, y + m.rim.y, z), _q.identity(), _s.set(rr, 1, rr));
            ipush(pools.rim, _m, _c.r, _c.g, _c.b, 0, 1.6, 7, 0);
          }
          if (this.shell) {
            _q.setFromAxisAngle(Y, rotY || 0);
            if (pitch) { _q2.setFromAxisAngle(ZA, pitch); _q.multiply(_q2); }
            _m.compose(_v.set(x, y, z), _q, _s.set(s, s, s));
            const a = 0.35 + fl * 1.8 + 0.08 * Math.sin(sc.time * 9 + x * 5);
            lin(0x7FD8FF); ipush(this.shell, _m, _c.r, _c.g, _c.b, a, 0, 0, 0);
          }
          if (blob) { const br = (m.radius || 0.3) * 1.3 * s; _m.compose(_v.set(x, y + 0.004, z), _q.identity(), _s.set(br, 1, br)); ipush(pools.blob, _m, 0, 0, 0, 0.6, 0, 0, 0); }
        }
        return i;
      }
      get count() { return this.n; }
      flush() { this.main.n = this.main.n; iflush(this.main); this.spin.forEach((sp) => iflush(sp.I)); if (this.shell) iflush(this.shell); }
      reset() { this.n = 0; this.main.n = 0; this.spin.forEach((sp) => (sp.I.n = 0)); if (this.shell) this.shell.n = 0; }
      dispose() {
        const kill = (I) => { scene.remove(I.mesh); I.mesh.geometry.dispose(); I.mesh.dispose && I.mesh.dispose(); };
        kill(this.main); this.spin.forEach((sp) => kill(sp.I)); if (this.shell) kill(this.shell);
        const k = batches.indexOf(this); if (k >= 0) batches.splice(k, 1);
      }
    }
    sc.createBatch = function (model, max, o) { return new Batch(model, max || 64, o); };

    // status indicators (immediate mode)
    sc.status = {
      FROST,
      /** spinning tick ring above an enemy: (x, y, z) = top of the enemy */
      stun(x, y, z, scale) { const s = scale || 1; _q.setFromAxisAngle(Y, sc.time * 4); _m.compose(_v.set(x, y + 0.08, z), _q, _s.set(s, s, s)); lin(0xFFF1A8); ipush(pools.stun, _m, _c.r * 2, _c.g * 2, _c.b * 2, 1, 0, 0, 0); },
      /** rotating target bracket */
      mark(x, y, z, scale, color) { const s = (scale || 1) * (1 + 0.06 * Math.sin(sc.time * 6)); _q.setFromAxisAngle(Y, -sc.time * 1.5); _m.compose(_v.set(x, y + 0.04, z), _q, _s.set(s, s, s)); lin(color === undefined ? 0x7FF5E0 : color); ipush(pools.mark, _m, _c.r * 2, _c.g * 2, _c.b * 2, 1, 0, 0, 0); },
      /** flickering embers on a burning target (rate-limited, thins at high load) */
      burn(x, y, z, intensity) { if (Math.random() < 5 * (intensity || 1) * frameDt * (1 - load() * 0.9)) fx.embers(x, y, z, 0xFF7A3A, 1); },
      /** health bar (camera-facing). frac 0..1, width in world units, colour hex */
      hp(x, y, z, frac, width, color) {
        const w = width || 0.5; _m.compose(_v.set(x, y + 0.12, z), camera.quaternion, _s.set(w, 1, 1));
        lin(color === undefined ? (frac < 0.3 ? 0xFF5A3C : 0xE9DCC2) : color); ipush(pools.hp, _m, _c.r, _c.g, _c.b, clamp(frac, 0, 1), 0, 0, 0);
      },
    };

    // ---------------------------------------------------------------- render
    let frameDt = 1 / 60;
    sc.render = function (dt) {
      const t0 = performance.now();
      dt = clamp(dt === undefined ? 1 / 60 : dt, 0, 0.1);
      if (slowT > 0) { slowT -= dt; sc.timeScale = slowT > 0 ? slowScale : 1; } else sc.timeScale = 1;
      const fdt = dt * sc.timeScale;
      frameDt = fdt;
      sc.time += fdt;
      const t = sc.time;
      Mo.shared.uTime.value = t;
      skyU.uTime.value = t; cellMat.uniforms.uTime.value = t; compU.uTime.value = t;
      W.update(fdt, t);
      updateBeacon(fdt);
      // drifting pollen over the island (a few at a time; none when the particle pool is busy)
      if (!sc.reducedMotion && Math.random() < fdt * 9 * (1 - load())) {
        const x = minX + Math.random() * (maxX - minX), z = minZ + Math.random() * (maxZ - minZ), gy = groundAt(x, z);
        if (gy > W.WATER_Y + 0.01) emit(x, gy + 0.25 + Math.random() * 0.6, z, (Math.random() - 0.3) * 0.12, 0.03, (Math.random() - 0.5) * 0.1, 1.1, 1.05, 0.85, 0.035, 4 + Math.random() * 3, 0.01, 0.15, 2);
      }
      updateParticles(fdt); updateRings(fdt); updateColumns(fdt); updateShards(fdt); updateBolts(fdt); updateTracers(fdt); updateCapsules(fdt);
      if (cellsDirty) rebuildCells();
      for (const b of batches) b.flush();
      for (const k in pools) iflush(pools[k]);
      iflush(rings); iflush(columns); iflush(shardMesh); iflush(capTop); iflush(capBot);
      for (const k in TR) iflush(TR[k].I);
      // camera shake
      if (shakeAmt > 0.001) {
        const a = shakeAmt * 0.25 * (view.dist / 30);
        camera.position.set(view.base.x + Math.sin(t * 53) * a, view.base.y + Math.sin(t * 41) * a * 0.3, view.base.z + Math.cos(t * 47) * a);
        shakeAmt *= Math.exp(-dt * 7);
      } else camera.position.copy(view.base);
      camera.updateMatrixWorld();
      edge.i *= Math.exp(-dt * edge.decay);
      if (edge.i < 0.004) edge.i = 0;
      compU.uEdge.value.set(edge.s.r, edge.s.g, edge.s.b);
      compU.uEdgeA.value = Math.min(1, edge.i / 0.6) * 0.32;

      renderer.info.reset();
      const q = QUALITY[sc.quality];
      renderer.setRenderTarget(rtScene); renderer.setClearColor(0x000000, 0); renderer.clear(true, true, false);
      renderer.render(scene, camera);
      if (q.bloom > 0) {
        preMat.uniforms.tSrc.value = rtScene.texture; preMat.uniforms.uTexel.value.set(1 / rtScene.width, 1 / rtScene.height);
        pass(preMat, rtA);
        blur(rtA, rtA2, 1.0);
        if (q.bloom > 1) {
          downMat.uniforms.tSrc.value = rtA.texture; downMat.uniforms.uTexel.value.set(1 / rtA.width, 1 / rtA.height);
          pass(downMat, rtB); blur(rtB, rtB2, 1.4);
        }
        compU.tB1.value = rtA.texture; compU.tB2.value = rtB.texture;
        compU.uW.value.set(q.bloom > 1 ? 0.42 : 0.7, 0.55);
      }
      compU.tScene.value = rtScene.texture;
      pass(compMat, null);
      sc.stats.calls = renderer.info.render.calls; sc.stats.triangles = renderer.info.render.triangles;
      camera.position.copy(view.base); camera.updateMatrixWorld();
      // immediate mode: clear per-frame instances
      for (const b of batches) b.reset();
      for (const k in pools) pools[k].n = 0;
      rings.n = columns.n = shardMesh.n = capTop.n = capBot.n = 0;
      for (const k in TR) TR[k].I.n = 0;
      sc.stats.cpuMs = performance.now() - t0;
      // auto quality: drop a level if frames stay above 18 ms for 3 s
      // frames over 100 ms are a throttled or background tab, not a slow GPU: ignore them
      if (sc.autoQuality && dt > 0 && dt < 0.1) {
        sc.stats.frameMs = sc.stats.frameMs * 0.95 + dt * 1000 * 0.05;
        perf.acc += dt;
        if (dt * 1000 > 18) perf.slow += dt; else perf.slow = Math.max(0, perf.slow - dt * 0.5);
        if (perf.slow > 3) { const i = ORDER.indexOf(sc.quality); if (i < ORDER.length - 1) sc.setQuality(ORDER[i + 1]); perf.slow = 0; }
      }
    };

    sc.popScale = popScale;
    sc.trackPointAt = function (s, out) { geom.pointAt(s, out); out.y = geom.pathY ? geom.pathY(s) : 0; return out; };
    sc.setReducedMotion = function (v) { sc.reducedMotion = !!v; W.setReducedMotion(sc.reducedMotion); };
    sc.dispose = function () { batches.slice().forEach((b) => b.dispose()); [rtScene, rtA, rtA2, rtB, rtB2].forEach((t) => t && t.dispose()); renderer.dispose(); };

    sc.resize(canvas.clientWidth || canvas.width || 800, canvas.clientHeight || canvas.height || 600);
    sc.setBeaconLevel(1);
    return sc;
  }

  /** unit pop-in scale for t seconds after the capsule opens (0 before; overshoots to ~1.12; 1 after 0.32 s) */
  function popScale(t) {
    if (t <= 0) return 0;
    const u = Math.min(1, t / 0.32), c1 = 2.2, c3 = c1 + 1;
    return 1 + c3 * Math.pow(u - 1, 3) + c1 * Math.pow(u - 1, 2);
  }

  /** Stand-in board geometry for the gallery: rounded-rectangle loop ~1.2 outside the grid, corner radius 1.5. */
  function standInGeom(opt) {
    opt = opt || {};
    const cols = 12, rows = 7, cs = 1, gx = -cols / 2, gz = -rows / 2;
    const off = opt.offset || 1.2, R = opt.radius || 1.5;
    const hx = cols / 2 + off, hz = rows / 2 + off;
    const segs = [];
    const line = (ax, az, bx, bz) => segs.push({ k: 0, ax, az, bx, bz, len: Math.hypot(bx - ax, bz - az) });
    const arc = (cx, cz, a0, a1) => segs.push({ k: 1, cx, cz, a0, a1, len: Math.abs(a1 - a0) * R });
    line(-hx, 0, -hx, -hz + R); arc(-hx + R, -hz + R, PI, 1.5 * PI);
    line(-hx + R, -hz, hx - R, -hz); arc(hx - R, -hz + R, 1.5 * PI, 2 * PI);
    line(hx, -hz + R, hx, hz - R); arc(hx - R, hz - R, 0, 0.5 * PI);
    line(hx - R, hz, -hx + R, hz); arc(-hx + R, hz - R, 0.5 * PI, PI);
    line(-hx, hz - R, -hx, 0);
    const L = segs.reduce((a, s) => a + s.len, 0);
    function find(s) { s = ((s % L) + L) % L; for (const g of segs) { if (s <= g.len) return [g, s / g.len]; s -= g.len; } return [segs[segs.length - 1], 1]; }
    return {
      cols, rows, cellSize: cs, gridOrigin: { x: gx, z: gz }, pathLength: L, gate: { x: -hx, z: 0 },
      pointAt(s, out) { const [g, u] = find(s); if (g.k === 0) { out.x = g.ax + (g.bx - g.ax) * u; out.z = g.az + (g.bz - g.az) * u; } else { const a = g.a0 + (g.a1 - g.a0) * u; out.x = g.cx + Math.cos(a) * R; out.z = g.cz + Math.sin(a) * R; } return out; },
      tangentAt(s, out) { const [g, u] = find(s); if (g.k === 0) { out.x = (g.bx - g.ax) / g.len; out.z = (g.bz - g.az) / g.len; } else { const a = g.a0 + (g.a1 - g.a0) * u; out.x = -Math.sin(a); out.z = Math.cos(a); } return out; },
    };
  }

  LO.scene = { create, popScale, standInGeom, QUALITY, FROST };
})();

/* ============================================================ API (contract for render.js)
 * LO.scene.create(canvas, geom, { quality:'high'|'medium'|'low', autoQuality=true, reducedMotion, preserveDrawingBuffer }) -> sc
 *   geom = render.js sceneGeom(game.geo): { cols, rows, cellSize, gridOrigin:{x,z} (corner of cell 0,0), pathLength,
 *     pointAt(s,out), tangentAt(s,out), pathY(s), gate/entry/exit {x,z,y}, open, seed, beaconCenter, levelHeight,
 *     cellKind, cellLevel, rampAt, laneCells, heightAt }
 * sc.scene / sc.camera / sc.renderer             three.js objects (renderer.info.autoReset is false; sc.stats has per-frame calls)
 * sc.render(dt)                                  advance effects by dt (s) and draw. Clears all immediate-mode instances afterwards.
 * sc.resize(w, h, insets?)                       CSS px; insets {top,right,bottom,left} px covered by HUD -> ring fits the free area
 * sc.setQuality(q) / sc.quality / sc.autoQuality / sc.onQualityChange(q)   auto drops a level after 3 s above 18 ms
 * sc.setPitch(deg)                               default LO.models.STYLE.camera.pitchDeg (15); 0 = pure overhead
 * sc.setPressure(p 0..1)                         lane flow colour and speed, heartbeat at 0.85+, portal heat
 * sc.groundAt(x,z) -> y                          ground height (terrain, ramps; the sea off the island)
 * sc.pickSurface(px,py,out) -> bool              pointer ray vs the terrain, out{x,y,z}
 * sc.world                                       LO.world instance (island, water, props, portals)
 * sc.setBeaconLevel(n) / sc.pulseBeacon(level?)  facets lit = min(n,12); pulse = shockwave over board + runner around the track
 * sc.worldToScreen(x,y,z,out) -> out{x,y (CSS px), z, visible}
 * sc.screenToGround(px,py,out,planeY=0) -> bool  ray vs y=planeY plane, out{x,y,z}
 * sc.cellCenter(c,r,out) -> out{x,y,z} / sc.cellAt(x,z,out) -> bool (out{c,r})
 * sc.highlightCell(c,r,state)                    state: 'hover'|'valid'|'invalid'|'selected'|'target'|null (persistent)
 * sc.setCellAura(c,r,hex,intensity) / sc.clearAuras() / sc.clearHighlights()   persistent soft squares under cells
 * sc.trackPointAt(s,out)                         geom.pointAt, out.y = ground under the lane (geom.pathY)
 * sc.createBatch(model, max, {castShadow=true, plinth=true}) -> batch   one InstancedMesh per model (spinners animate in-shader)
 *   batch.push(x, y, z, rotY, scale=1, tint=-1, flash=0, armor=-1, pitch=0) -> index | -1 when full   (IMMEDIATE MODE: every frame)
 *     units (model from buildUnit): y = ground; adds plinth (rarity colour + pips), halo, ground glow, aura particles automatically.
 *     enemies (model from buildEnemy): y = ground under the lane, pitch = slope angle; armor = LO.models.ARMOR_COLOR.plated/.shielded or -1; tint LO.scene.FROST for slow.
 *   batch.count / batch.dispose()
 * sc.status.stun(x,yTop,z,scale) / .mark(x,yTop,z,scale,hex) / .burn(x,y,z,intensity) / .hp(x,yTop,z,frac,width,hex)   immediate mode
 * sc.reveal(x, z, rarity, { onOpen(), reducedMotion }) -> { openAt }   capsule drop/bounce/shake/split + burst, column (Rare+),
 *   fountain (Epic+), edge glow + shake (Legendary+), slow-mo (Hidden/Mythic). Show the unit in onOpen, scaled by LO.scene.popScale(t).
 * sc.fx.burst(x,z,hex,count,{y,speed,life,size,grav})  sc.fx.ring(x,z,radius,hex,{y,life,alpha,r0})  sc.fx.column(x,z,hex,{life,radius,height})
 * sc.fx.bolt([{x,y,z},...], hex, {life,width})   sc.fx.tracer(from{x,y,z}, to{x,y,z}, 'kinetic'|'thermal'|'arc', {orb})  (impact fx included)
 * sc.fx.impact(type,x,z,y)  sc.fx.shards(x,z,count)  sc.fx.embers(x,y,z,hex,count)  sc.fx.shake(amount)  sc.fx.edgeGlow(hex,intensity,decay)
 * sc.slowMo(duration, scale) / sc.timeScale       effects run at timeScale; the game loop may read it for its slow-motion beat
 * sc.time, sc.stats {calls, triangles, cpuMs, frameMs}, sc.dispose()
 * LO.scene.popScale(t) -> 0..~1.12..1            unit pop-in overshoot, t = seconds since onOpen
 * LO.scene.standInGeom({offset, radius})         stand-in board geometry (gallery / tests)
 * Pools are fixed-size ring buffers: when full the oldest effect is recycled. Particles thin out as the pool fills.
 */


