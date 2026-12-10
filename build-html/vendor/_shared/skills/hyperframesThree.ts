/**
 * hyperframesThree.ts — Vendored digest: seek-safe three.js 3D scenes.
 *
 * Video Motion & three.js initiative, Phase 2 / Task 5 (2c Conhecimento).
 * Grounded ONLY in the confirmed engine contract: three@0.160.0 vendored
 * offline as a data-URI script (worker runtime-vendor.js THREE_SCRIPT_RE),
 * SwiftShader CPU rasterization (600s deadline, 30fps, ≤4GB — design spec
 * docs/superpowers/specs/2026-12-10-video-motion-threejs-design.md), and the
 * canonical proxy-tween pattern proven by the Phase-0 render-cost spike
 * (paused gsap.timeline → tl.to(proxy, { t, ease: 'none', onUpdate }) →
 * renderAt(t) pure → renderer.render).
 *
 * Bundled as a zero-import string constant (dual-runtime: Deno edge + Node
 * worker vendor) because Supabase Edge Functions have no runtime filesystem
 * access (V4-3f.1 / C2).
 *
 * Consumed by composeSystemPrompt() for the VISUAL and BUILD steps.
 */

export const HYPERFRAMES_THREE_SKILL = `
# HyperFrames Three — seek-safe 3D contract (vendored digest)

three.js (pinned three@0.160.0, vendored offline) is an OPTIONAL layer for
3D scenes and particle fields. GSAP still owns time: a 3D scene is a clip
whose pixels are a PURE function of virtual time t, driven by the same
single paused timeline as every other element.

## The seek-safe contract — non-negotiable
- The scene is a pure function of virtual time t: renderAt(t) derives every
  rotation/position/scale/camera value from t alone, then calls
  renderer.render(scene, camera). No mutable trackers, no wall-clock reads,
  no state accumulated between frames.
- Drive rendering with ONE paused GSAP proxy-tween on the composition
  timeline registered on window.__timelines["main"] (DURATION = the
  composition's data-duration in seconds):
    var proxy = { t: 0 };
    var tl = gsap.timeline({ paused: true });
    tl.to(proxy, { t: DURATION, duration: DURATION, ease: "none",
      onUpdate: function () { renderAt(proxy.t); } }, 0);
    renderAt(0);
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = tl;
  Seeking the timeline to T renders the exact frame for t=T (ease "none"
  keeps proxy.t equal to timeline time). Call renderAt(0) once at setup so
  the first frame is correct before any seek.
- NEVER a free-running render loop: no requestAnimationFrame, no
  renderer.setAnimationLoop, no setInterval driving renders. The engine
  seeks the timeline; it never plays it.
- Deterministic: NEVER Math.random() or Date.now() — index-derived
  pseudo-random only (integer hash of the particle/element index, e.g.
  Math.imul mixing), baked schedules, finite repeats — never repeat: -1.
- The canvas is a clip like any other: class="clip" with data-start /
  data-duration / data-track-index and explicit width/height attributes
  matching the composition canvas. Size the renderer to those pixels:
  renderer.setPixelRatio(1); renderer.setSize(w, h, false).

## Performance budget — SwiftShader CPU rasterization
Frames rasterize on CPU (SwiftShader) at 30fps inside a 600s render
deadline and ≤4GB memory. Keep scenes cheap:
- Low-poly geometry: modest segment counts (BoxGeometry, low-segment
  TorusGeometry/SphereGeometry); no subdivision surfaces or dense meshes.
- ≤ ~2000 particles total (THREE.Points), one shared BufferGeometry.
- No heavy postprocessing chains (no EffectComposer pass stacks, no
  SSAO/bloom); fake glow with additive-blended points instead.
- Small render targets: render at the composition canvas size with pixel
  ratio 1 — no supersampling, no oversized offscreen targets.
- Antialias modest: antialias: true on simple scenes is fine; drop it when
  the scene is dense. Cheap materials beat MSAA cost.
- One renderer per composition; reuse geometries/materials; never allocate
  inside renderAt (no new THREE.* per frame).

## Curated API surface (three@0.160.0 — global THREE, no imports)
- THREE.Scene — scene.background = new THREE.Color(...); optional
  THREE.FogExp2 for cheap depth.
- THREE.PerspectiveCamera(fov, aspect, near, far) — aspect = width/height.
- THREE.WebGLRenderer({ canvas, antialias: true, alpha: false,
  preserveDrawingBuffer: true }) — preserveDrawingBuffer: true is REQUIRED
  for frame capture; without it captured frames come back blank.
- THREE.Points + THREE.BufferGeometry with Float32Array position/color
  attributes (THREE.BufferAttribute) + THREE.PointsMaterial
  (sizeAttenuation, vertexColors, AdditiveBlending for glow).
- THREE.Mesh + THREE.MeshStandardMaterial (metalness/roughness — needs
  lights) or THREE.MeshBasicMaterial (unlit flat color — cheapest).
- THREE.DirectionalLight (key/rim) + THREE.AmbientLight (fill).
- THREE.Group to assemble multi-mesh objects; set position/rotation/scale
  inside renderAt(t), derived from t.

## Script tag + offline vendoring
- Include the vendored CDN tag whenever the composition uses THREE.
  (lint missing_three_script); omit it otherwise:
  <script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script>
  The worker strips this tag and injects the vendored data-URI script —
  the render is fully offline. No other three.js CDN, addon or import map.
- Do NOT name any composition-local script three-* (e.g. three-scene.js):
  the offline sanitizer's THREE_SCRIPT_RE matches the three- prefix and
  would strip/replace it. Keep scene code in a plain inline <script>.
- three@0.160.0 ships a UMD build exposing the global THREE — no ES-module
  imports, no bundler, no addons.

## Curated presets — freeform starting points
The offline catalog ships four curated THREE presets (data-three-* in the
editor, materialized to a build-time scene). They are NOT a runtime API for
hand-written code: read each shape, then adapt/extend the code yourself while
keeping the seek-safe contract above authoritative. Each is a cheap, reliable
start:
- particleField — additive point cloud (≤2000 THREE.Points, one shared buffer)
  drifting by an index-derived hash; cheap glow, no bloom.
- logoReveal3D — a flat/shallow logo or wordmark mesh fanning in around Y as t
  advances; unlit or lightly lit, centered.
- productPedestal — a low-poly cylinder/box pedestal with a slowly orbiting key
  light; one hero mesh, no shadows.
- gradientBlob — a low-segment sphere/torus deforming via index/t math with a
  two-color material gradient.
Adapt these freely, but never trade away the contract: ONE paused proxy-tween on
window.__timelines["main"] (onUpdate → renderer.render), no free loop, no
Math.random / Date.now, finite repeats.

## Freeform patterns — composing your own seek-safe scene
- Custom geometry: build BufferGeometry position/color Float32Arrays ONCE at
  setup (deterministic, index-derived scatter via an integer hash of the
  vertex index), then only mutate object.rotation/position/scale inside
  renderAt(t).
- Multi-mesh assembly: group meshes in a THREE.Group and derive each child's
  transform from t (e.g. rot = base + speed * t) — no per-frame allocation.
- Camera motion: orbit by setting camera.position from t (cos/sin of
  angle = speed * t), then camera.lookAt(fixedTarget); never accumulate state.
- Particle motion: position each point from a baked base + f(t, index); use
  Math.imul-based integer hashing for pseudo-random scatter, never
  Math.random().
- Everything renders through ONE renderer.render(scene, camera) call inside the
  proxy-tween onUpdate; call renderAt(0) once at setup so the first frame is
  correct before any seek.
`.trim();
