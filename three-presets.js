/**
 * three-presets — Video Motion & three.js (Task 6): presets 3D/partículas
 * curados materializados em cenas three.js seek-safe no HTML persistido.
 *
 * Espelho OBRIGATÓRIO de `visttapro/src/video/v4/threePresets.ts` (repos
 * separados não partilham import; a paridade é garantida por
 * THREE_PRESETS_CANONICAL_JSON + digest sha256 da fonte aplicadora, testados
 * nos DOIS repos — padrão anim-presets.js/animPresets.ts).
 *
 * Estratégia (LLM-only, Q3): o runtime vendido não interpreta `data-three-*`.
 * A materialização é um ÚNICO bloco `<script id="__vp-three-materialized__">`
 * antes de `</body>` — conteúdo ESTÁTICO (a fonte aplicadora deriva as specs do
 * DOM em cada execução). A cena é uma função PURA do tempo virtual t, dirigida
 * por um proxy-tween GSAP ADICIONADO à timeline já registada
 * (`window.__timelines[cid||'main']`) — NUNCA substitui uma timeline DOM
 * existente (composições mistas DOM+3D). `onUpdate` → `renderAt(t)` →
 * `renderer.render`; seek da timeline = frame exato (preview ↔ render coerentes).
 *
 * Seek-safe: sem Math.random/Date.now (hash index-derived), sem rAF/setAnimationLoop,
 * preserveDrawingBuffer:true. Orçamento SwiftShader: ≤2000 partículas, low-poly,
 * sem postprocessing. Kill/dispose determinístico das cenas anteriores
 * (`__vpThreeApplied`).
 *
 * Doc: docs/superpowers/specs/2026-12-10-video-motion-threejs-design.md (Fase 2d)
 */

/**
 * Tabela canónica de presets curados. A ordem das chaves É o contrato.
 * @type {Record<string, {kind: string, count?: number, size?: number, speed: number, scale: number, colors: string[], background: string}>}
 */
export const THREE_PRESETS = {
  particleField: {
    kind: "points", count: 1200, size: 4, speed: 0.32, scale: 1,
    colors: ["#7fc4ff", "#ffd9a8"], background: "#05060a",
  },
  logoReveal3D: {
    kind: "logo", speed: 0.85, scale: 1,
    colors: ["#dfe6f2", "#8fb7ff"], background: "#05060a",
  },
  productPedestal: {
    kind: "pedestal", speed: 0.6, scale: 1,
    colors: ["#cfd8e6", "#8fb7ff"], background: "#0a0c12",
  },
  gradientBlob: {
    kind: "blob", speed: 0.4, scale: 1,
    colors: ["#6fa8ff", "#ff8fc4"], background: "#05060a",
  },
};

/** Orçamento de partículas (SwiftShader CPU) — teto duro do aplicador. */
export const THREE_MAX_PARTICLES = 2000;

/** Duração default (s) quando não há janela timed nem data-duration na raiz. */
export const THREE_DEFAULT_DUR_S = 5;

/** Serialização canónica — espelhada num teste do frontend (paridade CI). */
export const THREE_PRESETS_CANONICAL_JSON = JSON.stringify(THREE_PRESETS);

/** Id do bloco materializado (upsert idempotente). */
export const THREE_BLOCK_ID = "__vp-three-materialized__";

/** Nome global da função aplicadora (bloco materializado). */
export const THREE_APPLY_FN_NAME = "__vpApplyThree";

/**
 * Fonte aplicadora ES5 — espelho EXATO da string do app (paridade por digest
 * sha256). Deriva as specs do PRÓPRIO DOM, cria a cena three.js por canvas e
 * ADICIONA o proxy-tween à timeline registada (no-clobber). Retorna os registos
 * aplicados ([] quando gsap/THREE ausentes ou nada a aplicar).
 */
export const THREE_APPLY_SOURCE = [
  "function __vpApplyThree() {",
  "  var w = window;",
  "  if (!w || typeof gsap === 'undefined' || typeof THREE === 'undefined') return [];",
  "  var T = " + THREE_PRESETS_CANONICAL_JSON + ";",
  "  var MAXP = " + String(THREE_MAX_PARTICLES) + ";",
  "  var DEFDUR = " + String(THREE_DEFAULT_DUR_S) + ";",
  "  var prev = w.__vpThreeApplied || [];",
  "  w.__vpThreeApplied = [];",
  "  for (var pi = 0; pi < prev.length; pi++) { try { prev[pi].tween.kill(); } catch (eK) {} try { prev[pi].dispose(); } catch (eD) {} }",
  "  var doc = document;",
  "  var root = doc.querySelector('[data-composition-id]');",
  "  var reg = w.__timelines || (w.__timelines = {});",
  "  var cid = root ? (root.getAttribute('data-composition-id') || '') : '';",
  "  var tlKey = (cid && reg[cid]) ? cid : (reg.main ? 'main' : null);",
  "  if (!tlKey) { for (var rk in reg) { if (Object.prototype.hasOwnProperty.call(reg, rk)) { tlKey = rk; break; } } }",
  "  var tl = tlKey ? reg[tlKey] : null;",
  "  if (!tl) {",
  "    if (typeof gsap.timeline !== 'function') return [];",
  "    tl = gsap.timeline({ paused: true });",
  "    tlKey = tlKey || cid || 'main';",
  "    window.__timelines[tlKey] = tl;",
  "  }",
  "  var rootDur = null, rootW = 1080, rootH = 1920;",
  "  if (root) {",
  "    var rd = parseFloat(root.getAttribute('data-duration')); if (isFinite(rd) && rd > 0) rootDur = rd;",
  "    var rw = parseFloat(root.getAttribute('data-width')); if (isFinite(rw) && rw > 0) rootW = rw;",
  "    var rh = parseFloat(root.getAttribute('data-height')); if (isFinite(rh) && rh > 0) rootH = rh;",
  "  }",
  "  function hash01(i, salt) { var h = (Math.imul(i + 1, 374761393) + Math.imul(salt + 1, 668265263)) >>> 0; h = (h ^ (h >>> 13)) >>> 0; h = Math.imul(h, 1274126177) >>> 0; return ((h ^ (h >>> 16)) >>> 0) / 4294967296; }",
  "  function clampNum(v, lo, hi, dflt) { var n = parseFloat(v); if (!isFinite(n)) return dflt; if (n < lo) return lo; if (n > hi) return hi; return n; }",
  "  function parseColors(raw, dflt) { if (!raw) return dflt; var parts = String(raw).split(','); var out = []; for (var i = 0; i < parts.length; i++) { var s = parts[i].replace(/^\\s+|\\s+$/g, ''); if (/^#[0-9a-fA-F]{6}$/.test(s)) out.push(s); } return out.length ? out : dflt; }",
  "  var applied = [];",
  "  function applyOne(el) {",
  "    var eid = el.id;",
  "    if (!eid || !/^[A-Za-z][\\w-]*$/.test(eid)) return null;",
  "    var pname = el.getAttribute('data-three-preset');",
  "    var p = (pname && Object.prototype.hasOwnProperty.call(T, pname)) ? T[pname] : null;",
  "    if (!p) return null;",
  "    var host = el.closest ? el.closest('[data-start]') : null;",
  "    var ws = 0, wd = null;",
  "    if (host) { var hs = parseFloat(host.getAttribute('data-start')); if (isFinite(hs) && hs >= 0) { ws = hs; var hd = parseFloat(host.getAttribute('data-duration')); if (isFinite(hd) && hd > 0) wd = hd; } }",
  "    var durS = wd != null ? wd : (rootDur != null ? rootDur : DEFDUR);",
  "    if (!(durS > 0)) return null;",
  "    if (rootDur != null && ws + durS > rootDur) durS = Math.max(0.05, rootDur - ws);",
  "    var speed = clampNum(el.getAttribute('data-three-speed'), 0, 4, p.speed);",
  "    var scale = clampNum(el.getAttribute('data-three-scale'), 0.1, 5, p.scale);",
  "    var count = Math.round(clampNum(el.getAttribute('data-three-count'), 1, MAXP, p.count || 0));",
  "    var colors = parseColors(el.getAttribute('data-three-colors'), p.colors);",
  "    var c0 = new THREE.Color(colors[0]);",
  "    var c1 = new THREE.Color(colors[1] || colors[0]);",
  "    var cw = parseFloat(el.getAttribute('width')); var ch = parseFloat(el.getAttribute('height'));",
  "    if (!isFinite(cw) || cw <= 0) cw = rootW; if (!isFinite(ch) || ch <= 0) ch = rootH;",
  "    var renderer, scene, camera, obj, renderAt;",
  "    var geos = [], mats = [];",
  "    try {",
  "      renderer = new THREE.WebGLRenderer({ canvas: el, antialias: true, alpha: false, preserveDrawingBuffer: true });",
  "      renderer.setPixelRatio(1);",
  "      renderer.setSize(cw, ch, false);",
  "      scene = new THREE.Scene();",
  "      scene.background = new THREE.Color(p.background);",
  "      camera = new THREE.PerspectiveCamera(42, cw / ch, 1, 4000);",
  "      camera.position.set(0, 60, 980);",
  "      var key = new THREE.DirectionalLight(0xffd9a8, 2.4); key.position.set(450, 650, 550); scene.add(key);",
  "      var rim = new THREE.DirectionalLight(0x6fa8ff, 1.8); rim.position.set(-550, -150, -450); scene.add(rim);",
  "      scene.add(new THREE.AmbientLight(0x334455, 0.7));",
  "      if (p.kind === 'points') {",
  "        var n = count > 0 ? count : 1200;",
  "        var positions = new Float32Array(n * 3);",
  "        var colarr = new Float32Array(n * 3);",
  "        for (var i = 0; i < n; i++) {",
  "          var r = 360 + hash01(i, 1) * 460;",
  "          var a = hash01(i, 2) * Math.PI * 2;",
  "          var spread = 1 - ((r - 360) / 460) * 0.55;",
  "          positions[i * 3] = Math.cos(a) * r;",
  "          positions[i * 3 + 1] = (hash01(i, 3) - 0.5) * 320 * spread;",
  "          positions[i * 3 + 2] = Math.sin(a) * r;",
  "          var mix = hash01(i, 4) * 0.65;",
  "          colarr[i * 3] = c0.r + (c1.r - c0.r) * mix;",
  "          colarr[i * 3 + 1] = c0.g + (c1.g - c0.g) * mix;",
  "          colarr[i * 3 + 2] = c0.b + (c1.b - c0.b) * mix;",
  "        }",
  "        var pgeo = new THREE.BufferGeometry();",
  "        pgeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));",
  "        pgeo.setAttribute('color', new THREE.BufferAttribute(colarr, 3));",
  "        var pmat = new THREE.PointsMaterial({ size: p.size || 4, sizeAttenuation: true, vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false, blending: THREE.AdditiveBlending });",
  "        geos.push(pgeo); mats.push(pmat);",
  "        obj = new THREE.Points(pgeo, pmat);",
  "        renderAt = function (t) {",
  "          obj.rotation.y = t * speed;",
  "          obj.rotation.x = Math.sin(t * 0.21) * 0.12;",
  "          var s = scale * (1 + Math.sin(t * 1.3) * 0.035);",
  "          obj.scale.set(s, s, s);",
  "          camera.position.z = 980 - (t / durS) * 160;",
  "          camera.position.y = 60 + Math.sin(t * 0.3) * 25;",
  "          camera.lookAt(0, 0, 0);",
  "          renderer.render(scene, camera);",
  "        };",
  "      } else if (p.kind === 'logo') {",
  "        obj = new THREE.Group();",
  "        var barGeo = new THREE.BoxGeometry(80, 400, 80);",
  "        var barMat = new THREE.MeshStandardMaterial({ color: c0, metalness: 0.75, roughness: 0.45 });",
  "        geos.push(barGeo); mats.push(barMat);",
  "        var barL = new THREE.Mesh(barGeo, barMat); barL.position.set(-105, 60, 0); barL.rotation.z = 0.40;",
  "        var barR = new THREE.Mesh(barGeo, barMat); barR.position.set(105, 60, 0); barR.rotation.z = -0.40;",
  "        obj.add(barL); obj.add(barR);",
  "        var ringGeo = new THREE.TorusGeometry(300, 12, 24, 120);",
  "        var ringMat = new THREE.MeshStandardMaterial({ color: c1, metalness: 0.6, roughness: 0.5 });",
  "        geos.push(ringGeo); mats.push(ringMat);",
  "        var ring = new THREE.Mesh(ringGeo, ringMat); ring.rotation.x = 0.35; obj.add(ring);",
  "        renderAt = function (t) {",
  "          var reveal = t < 1 ? t : 1;",
  "          obj.rotation.y = t * speed;",
  "          obj.rotation.z = Math.sin(t * 0.4) * 0.06;",
  "          var s = scale * (0.6 + 0.4 * reveal) * (1 + Math.sin(t * 1.3) * 0.035);",
  "          obj.scale.set(s, s, s);",
  "          camera.position.z = 980 - (t / durS) * 120;",
  "          camera.lookAt(0, 0, 0);",
  "          renderer.render(scene, camera);",
  "        };",
  "      } else if (p.kind === 'pedestal') {",
  "        obj = new THREE.Group();",
  "        var baseGeo = new THREE.CylinderGeometry(260, 300, 60, 32);",
  "        var baseMat = new THREE.MeshStandardMaterial({ color: c0, metalness: 0.5, roughness: 0.6 });",
  "        geos.push(baseGeo); mats.push(baseMat);",
  "        var base = new THREE.Mesh(baseGeo, baseMat); base.position.set(0, -180, 0); obj.add(base);",
  "        var prodGeo = new THREE.BoxGeometry(220, 320, 220);",
  "        var prodMat = new THREE.MeshStandardMaterial({ color: c1, metalness: 0.3, roughness: 0.4 });",
  "        geos.push(prodGeo); mats.push(prodMat);",
  "        var prod = new THREE.Mesh(prodGeo, prodMat); prod.position.set(0, 40, 0); obj.add(prod);",
  "        camera.position.set(0, 120, 900);",
  "        renderAt = function (t) {",
  "          obj.rotation.y = t * speed;",
  "          var s = scale * (1 + Math.sin(t * 1.1) * 0.02);",
  "          obj.scale.set(s, s, s);",
  "          camera.lookAt(0, 0, 0);",
  "          renderer.render(scene, camera);",
  "        };",
  "      } else {",
  "        var blobGeo = new THREE.IcosahedronGeometry(420, 2);",
  "        var blobMat = new THREE.MeshStandardMaterial({ color: c0.clone(), metalness: 0.2, roughness: 0.7, flatShading: true });",
  "        geos.push(blobGeo); mats.push(blobMat);",
  "        obj = new THREE.Mesh(blobGeo, blobMat);",
  "        camera.position.set(0, 0, 900);",
  "        renderAt = function (t) {",
  "          blobMat.color.copy(c0).lerp(c1, 0.5 + 0.5 * Math.sin(t * speed));",
  "          obj.rotation.y = t * speed * 0.5;",
  "          obj.rotation.x = Math.sin(t * 0.3) * 0.2;",
  "          var s = scale * (1 + Math.sin(t * 0.8) * 0.06);",
  "          obj.scale.set(s, s, s);",
  "          camera.lookAt(0, 0, 0);",
  "          renderer.render(scene, camera);",
  "        };",
  "      }",
  "      scene.add(obj);",
  "    } catch (eBuild) { try { if (renderer) renderer.dispose(); } catch (eDisp) {} try { if (renderer) renderer.forceContextLoss(); } catch (eFLC) {} return null; }",
  "    try { renderAt(0); } catch (eR0) { try { renderer.dispose(); } catch (eD3) {} try { renderer.forceContextLoss(); } catch (eFLC0) {} return null; }",
  "    var proxy = { t: 0 };",
  "    var tw = null;",
  "    try { tw = tl.to(proxy, { t: durS, duration: durS, ease: 'none', onUpdate: function () { renderAt(proxy.t); } }, ws); } catch (eTw) {}",
  "    if (!tw) { try { renderer.dispose(); } catch (eDisp2) {} try { renderer.forceContextLoss(); } catch (eFLC2) {} return null; }",
  "    var dispose = function () {",
  "      for (var gi = 0; gi < geos.length; gi++) { try { geos[gi].dispose(); } catch (eG) {} }",
  "      for (var mi = 0; mi < mats.length; mi++) { try { mats[mi].dispose(); } catch (eM) {} }",
  "      try { renderer.dispose(); } catch (eR) {}",
  "      try { renderer.forceContextLoss(); } catch (eFL) {}",
  "    };",
  "    return { tween: tw, dispose: dispose };",
  "  }",
  "  var els = doc.querySelectorAll('[data-three-preset]');",
  "  for (var ei = 0; ei < els.length; ei++) { var rec = applyOne(els[ei]); if (rec) applied.push(rec); }",
  "  try { tl.time(tl.time() + 0.000001); } catch (eN) {}",
  "  w.__vpThreeApplied = applied;",
  "  return applied;",
  "}",
].join("\n");

// ─── Coleta + upsert do bloco ────────────────────────────────────────────────

const SELECTOR_SAFE_ID_RE = /^#[A-Za-z][\w-]*$/;

/**
 * Deriva as specs three de um documento/elemento (linkedom no worker, jsdom no
 * app). Chaves em ordem fixa → serialização determinística. Elementos sem id
 * selector-safe ou com preset inválido são ignorados.
 *
 * @param {Document|Element} root DOM enraizado na composição.
 * @returns {Array<{sel: string, preset: string, count?: number, speed?: number, scale?: number, colors?: string}>}
 */
export function collectThreeSpecs(root) {
  /** @type {Array<Record<string, unknown>>} */
  const specs = [];
  if (!root || typeof root.querySelectorAll !== "function") return specs;
  const els = root.querySelectorAll("[data-three-preset]");
  for (const el of els) {
    const id = el.id;
    if (!id || !SELECTOR_SAFE_ID_RE.test(`#${id}`)) continue;
    const pname = el.getAttribute("data-three-preset");
    if (!pname || !Object.prototype.hasOwnProperty.call(THREE_PRESETS, pname)) continue;
    /** @type {Record<string, unknown>} */
    const spec = { sel: `#${id}`, preset: pname };
    const countRaw = parseFloat(el.getAttribute("data-three-count"));
    if (Number.isFinite(countRaw) && countRaw > 0) {
      spec.count = Math.min(Math.round(countRaw), THREE_MAX_PARTICLES);
    }
    const speedRaw = parseFloat(el.getAttribute("data-three-speed"));
    if (Number.isFinite(speedRaw) && speedRaw >= 0) spec.speed = Math.min(speedRaw, 4);
    const scaleRaw = parseFloat(el.getAttribute("data-three-scale"));
    if (Number.isFinite(scaleRaw) && scaleRaw > 0) {
      spec.scale = Math.min(Math.max(scaleRaw, 0.1), 5);
    }
    const colors = el.getAttribute("data-three-colors");
    if (colors) spec.colors = colors;
    specs.push(spec);
  }
  return specs;
}

/**
 * Constrói o bloco materializado — conteúdo ESTÁTICO (fonte aplicadora +
 * invocação; as specs derivam do DOM em runtime).
 *
 * @param {Array<Record<string, unknown>>} specs (apenas sinaliza presença)
 * @returns {string}
 */
export function buildThreeBlock(specs) {
  void specs;
  return `<script id="${THREE_BLOCK_ID}">${THREE_APPLY_SOURCE};${THREE_APPLY_FN_NAME}();</script>`;
}

const THREE_BLOCK_RE = new RegExp(
  `<script id="${THREE_BLOCK_ID}">[\\s\\S]*?<\\/script>`,
  "i",
);

/**
 * Upsert idempotente do bloco materializado: remove o anterior e insere o novo
 * antes de `</body>`. Zero specs → só remove (HTML limpo). Convergência
 * byte-exata garantida pela derivação determinística das specs.
 *
 * @param {string} html HTML completo da composição.
 * @param {Array<Record<string, unknown>>} specs
 * @returns {string}
 */
export function upsertThreeBlock(html, specs) {
  if (typeof html !== "string") return html;
  const stripped = html.replace(THREE_BLOCK_RE, "");
  if (!Array.isArray(specs) || specs.length === 0) return stripped;
  const block = buildThreeBlock(specs);
  const bodyClose = stripped.search(/<\/body>/i);
  if (bodyClose === -1) return stripped + block;
  return stripped.slice(0, bodyClose) + block + stripped.slice(bodyClose);
}

/**
 * True quando uma lista de patches toca props de transporte three (gatilho da
 * materialização — espelho de touchesAnimProps).
 *
 * @param {Array<{property?: string}>} patches
 * @returns {boolean}
 */
export function touchesThreeProps(patches) {
  if (!Array.isArray(patches)) return false;
  return patches.some((p) => /^three(Preset|Count|Speed|Scale|Colors)$/.test(String(p?.property ?? "")));
}
