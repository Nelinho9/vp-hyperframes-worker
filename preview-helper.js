/**
 * preview-helper — V4-3f.3 (A3): click-to-edit helper injected into previews
 *
 * `GET /preview/:id` serves the composition HTML with a small inline script
 * injected before `</body>`. The helper implements BOTH directions of the
 * PreviewCanvas ↔ iframe protocol (docs: V4_03_STUDIO_UX_REFINED.md §3.1/§3.2):
 *
 * iframe → parent (sent with targetOrigin '*' — the PARENT validates origin
 * AND event.source beyond origin):
 *   { source:'hf-preview', action:'select', elementId, bbox, envelopeVersion:1,
 *     text?, props?, anim?, audio?, keyframes?, src?, timing?, capabilities? }
 *     F06.02: click com envelope VERSIONADO e props reais por tipo (leitores
 *     partilhados com element-bbox; sem mutation para obter propriedades).
 *     V5-P1C: src transporta o atributo vivo (fora das props editáveis).
 *   { action: 'deselect' }                              on click outside any element
 *   { action: 'edit-start', elementId, bbox }           V5-P1B: dblclick on a
 *     TEXT element entered inline-edit mode (contentEditable on the element)
 *   { action: 'text-input', elementId, text, bbox }     V5-P1B: debounced 300ms
 *     input while editing (textContent of the editable; F06.06: draft local
 *     no pai — NUNCA chega ao worker sem confirmação)
 *   { action: 'edit-end',  elementId, text, bbox, cancelled? }  F06.06:
 *     blur/Ctrl+Enter confirmam (UMA mutation); Esc cancela (cancelled:true,
 *     original restaurado via textContent, sem persistir). Enter sozinho
 *     insere linha (multiline); paste insere texto puro (nunca innerHTML).
 *   { source:'hf-preview', action:'element-at-point', elementId|null,
 *     elementType?, bbox?, src? }                       V5-P1C: resposta ao
 *     hit-test do drop mediado pelo pai (coords NATIVAS da composição)
 *   { source:'hf-preview', action:'element-scene', elementId,
 *     startSeconds, durationSeconds|null }              V5-P1D: resposta ao
 *     pedido de replay — janela timed do elemento (host [data-start] mais
 *     próximo; null = full-length)
 *   { source:'hf-preview', action:'element-duplicated', fromId, newId, bbox }
 *     V5-P1E: confirmação da operação `duplicate` — id determinístico
 *     `${fromId}-copy-N` (menor N livre) e bbox medida pós-inserção
 *   { source:'hf-preview', action:'element-bbox', elementId, bbox|null, src? }
 *     V5-P3C: resposta ao pedido de focus programático — bbox MEDIDA na
 *     página viva (null = elemento inexistente; o pai degrada sem overlay)
 *
 * parent → iframe (V4-3e hot-swap receiver):
 *   { action: 'patch',     patches: [{selector, property, value}] }  —
 *     V5-P1E: a propriedade RESERVADA `element` com valores 'remove' /
 *     'duplicate' executa OPERAÇÕES DE NÓ na página viva (sem reload);
 *     cenas (.clip dono-da-raiz) são recusadas — estruturais, via timeline.
 *   { action: 'element-at-point', x, y }  (V5-P1C — hit-test para o drop;
 *     coords NATIVAS: o pai converte clientX/Y via transform inverso do stage)
 *   { action: 'element-scene', elementId } (V5-P1D — janela para o replay de
 *     presets de animação; o pai faz seek+play curto com a resposta)
 *   { action: 'element-bbox', elementId }  (V5-P3C — focus programático:
 *     flash+select do tab Assets; o pai seleciona com a bbox real)
 *
 * V4-04A: transport (play/pause/seek) is owned by the runtime's own bridge
 * protocol — the frontend posts `hf-parent/hf-control` envelopes straight to
 * the iframe window (V5-P8C: helper shim legacy removido — o pai não emite
 * mais `{action:'seek'|'playpause'}`). The dead `window.HyperFrames|
 * HF|__HYPERFRAMES__` runtime lookup is removed (those globals never existed —
 * the real runtime exposes only `window.__hyperframes = {fitTextFontSize,
 * getVariables}`).
 *
 * V4-04D §2.4: window errors / unhandled rejections are reported to the
 * parent as `{source:'hf-preview', type:'diagnostic', code:'page.error'}` so
 * broken compositions are diagnosable from the editor.
 *
 * Patch semantics mirror src/video/v4/patchHtml.ts via the shared V5-P0B/P1A
 * canonical table (`prop-map.js`, JSON-stringified into the inline script):
 *   textContent / `text` alias → innerText; src → attribute;
 *   background-image → url(...) wrap; decl props (font/size/color/align/
 *   radius/…) → mapped CSS property with the table unit (V5-P1A);
 *   animation props → `data-anim-*` ATTRIBUTES, never style (V5-P1A) and —
 *   V5-P1D §2.4 — batches that touch them re-apply the animation presets
 *   LOCALLY (shared ES5 source from `anim-presets.js`): tweens GSAP are
 *   rebuilt on the LIVE timeline without reloading the iframe. UI-only flags
 *   filtered out (aceitação P1 #4).
 *   GEOMETRY (x/y/width/height/rotation) → AD-1: `--el-*` custom properties
 *   consumed by individual transforms / layout vars on the SAME element —
 *   NEVER left/top literals (B1.3). x/y are ABSOLUTE composition coordinates
 *   converted to a translate DELTA against the element rect captured at the
 *   first geometry edit of the session (WeakMap baseline); accumulated deltas
 *   converge with the worker's authored-left/top recomputation on persist.
 *   NODE OPS (V5-P1E §6.5): reserved property `element` with values
 *   'remove' | 'duplicate' mutates the LIVE page (no reload) with the same
 *   semantics as the persistence engines — deterministic `-copy-N` id,
 *   clone inserted as the NEXT SIBLING, root-owned scene clips refused.
 */

/** Marker id used to keep injection idempotent. */
export const HELPER_SCRIPT_ID = '__vp-preview-helper__';

/** Marker attribute for the serve-time runtime tag (idempotency). */
export const RUNTIME_SCRIPT_MARKER = 'data-vp-preview-runtime';

/**
 * E01-B C2 R09: marker name attribute of the <meta> that attests WHICH
 * canonical source the served preview was staged from. Only publication
 * activation candidates carry it; legacy job previews stay identity-less.
 */
export const SOURCE_IDENTITY_MARKER = 'data-vp-source-identity';

/**
 * E01-B C2 R09: inject the publication source identity (published revision +
 * C5 content hash of the raw HTML bytes) as a <meta> in <head>.
 *
 * The runtime handshake reads this marker and reports revision/contentHash in
 * its `ready` envelope, letting the editor correlate preview readiness with a
 * committed publication receipt (fail-closed correlation: no marker → the
 * handshake carries no identity and can never be claimed "publication-synced").
 * Idempotent; `identity == null` leaves the HTML untouched.
 *
 * @param {string} html Composition HTML about to be served.
 * @param {{revision: number, contentHash: string} | null} identity
 * @returns {string} HTML with the identity meta injected.
 */
export function injectSourceIdentity(html, identity) {
  if (typeof html !== 'string' || html.length === 0) return html;
  if (!identity || !Number.isSafeInteger(identity.revision) || identity.revision < 1
    || typeof identity.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(identity.contentHash)) return html;
  if (html.includes(`${SOURCE_IDENTITY_MARKER}=`)) return html;
  const meta = `<meta ${SOURCE_IDENTITY_MARKER}="1" data-revision="${identity.revision}" data-content-hash="${identity.contentHash}">`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}${meta}`);
  }
  return meta + html;
}

/**
 * E01-B C2 R09: resolve the identity the preview route should attest for a
 * staged job record. Publication activation candidates carry
 * (publication_revision, publication_content_hash) durably; jobs staged with
 * an explicit published_content_hash + composition_revision carry the same
 * identity. Anything else is legacy/identity-less (null — fail-closed).
 *
 * @param {{publication_revision?: number, publication_content_hash?: string,
 *          composition_revision?: number, published_content_hash?: string} | null} job
 * @returns {{revision: number, contentHash: string} | null}
 */
export function resolveServedSourceIdentity(job) {
  if (!job) return null;
  if (Number.isSafeInteger(job.publication_revision)
    && typeof job.publication_content_hash === 'string'
    && /^[a-f0-9]{64}$/.test(job.publication_content_hash)) {
    return { revision: job.publication_revision, contentHash: job.publication_content_hash };
  }
  if (Number.isSafeInteger(job.composition_revision)
    && typeof job.published_content_hash === 'string'
    && /^[a-f0-9]{64}$/.test(job.published_content_hash)) {
    return { revision: job.composition_revision, contentHash: job.published_content_hash };
  }
  return null;
}

/**
 * E01-B C2 R09: parse the injected source identity back out of a served
 * preview HTML. Returns null when the marker is absent (identity-less).
 *
 * @param {string} html
 * @returns {{revision: number, contentHash: string} | null}
 */
export function parseSourceIdentity(html) {
  if (typeof html !== 'string' || html.length === 0) return null;
  const match = html.match(
    new RegExp(`<meta[^>]*${SOURCE_IDENTITY_MARKER}="1"[^>]*>`),
  );
  if (!match) return null;
  const revision = Number(match[0].match(/data-revision="(\d+)"/)?.[1]);
  const contentHash = match[0].match(/data-content-hash="([a-f0-9]{64})"/)?.[1];
  if (!Number.isSafeInteger(revision) || revision < 1 || !contentHash) return null;
  return { revision, contentHash };
}

/**
 * V4_04A fix: inject the HyperFrames runtime into a preview response.
 *
 * `sanitizeCompositionForOffline` strips runtime <script src> tags from the
 * staged composition and never inlines the runtime ("intentionally never
 * inlined" — the HyperFrames CLI injects its own bundle at lint/check/RENDER
 * time). But `mode:'preview'` never runs the CLI, so served previews had NO
 * runtime: the hf-preview transport bridge never booted, `ready` never
 * reached PreviewCanvas and the editor permanently showed the
 * "runtime did not respond" banner.
 *
 * This injects a <script> pointing at the worker's vendored bundle
 * (`GET /preview/:id/__vp_runtime.js`) right after <head> so the runtime
 * boots as early as possible. The STORED index.html stays untouched — the
 * lint/render contract is unaffected. Idempotent via the marker attribute.
 *
 * @param {string} html Composition HTML about to be served.
 * @param {string} src  URL of the vendored runtime bundle.
 * @returns {string} HTML with the runtime tag injected.
 */
export function injectPreviewRuntime(html, src) {
  if (typeof html !== 'string' || html.length === 0 || !src) return html;
  if (html.includes(RUNTIME_SCRIPT_MARKER)) return html;

  const tag = `<script ${RUNTIME_SCRIPT_MARKER} src="${src}"></script>`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}${tag}`);
  }
  const bodyClose = html.search(/<\/body>/i);
  if (bodyClose === -1) return tag + '\n' + html;
  return html.slice(0, bodyClose) + tag + '\n' + html.slice(bodyClose);
}

/**
 * V5-P0B: inspector prop → CSS/geometry/attribute mapping — JSON-stringified
 * into the inline script below. Mirror of `prop-map.js` (see that module for
 * the cross-repo parity contract). V5-P1A adds UI_ONLY_PROPS (filtered).
 */
import { PROP_MAP, GEOM_CONSUMPTION, UI_ONLY_PROPS } from "./prop-map.js";
import { AUDIO_APPLY_SOURCE } from "./audio-presets.js";
import { ANIM_APPLY_SOURCE } from "./anim-presets.js";
import { KEYFRAME_APPLY_SOURCE } from "./keyframes-presets.js";
import { CHART_APPLY_SOURCE } from "./chart-presets.js";
// Task 7 (Video Motion & three.js, Fase 2e): fonte aplicadora three partilhada
// com o bloco persistido (three-presets.js). O preview materializa + dirige a
// cena 3D pela timeline seeked (proxy-tween no-clobber), espelhando ANIM.
import { THREE_APPLY_SOURCE } from "./three-presets.js";

/**
 * The inline helper script body (browser-only, ES5-compatible, no imports).
 * Self-contained: must never reference worker-side identifiers.
 */
export const PREVIEW_HELPER_SCRIPT = `(function () {
  if (window.__vpPreviewHelperLoaded) return;
  window.__vpPreviewHelperLoaded = true;

  // ── E01-B C2 R09: attest the served source identity to the parent ──────
  // The worker injects a source-identity meta element (name data-vp-source-
  // identity, attrs data-revision/data-content-hash) ONLY for publication-
  // staged previews. Report it BEFORE the runtime's ready handshake fires
  // (this inline script runs before DOMContentLoaded); the parent latches it
  // and merges it into the handshake correlation. A preview without the
  // marker stays identity-less — never claimed publication-synced.
  try {
    var vpSrcMeta = document.querySelector('meta[data-vp-source-identity]');
    if (vpSrcMeta) {
      var vpSrcRev = parseInt(vpSrcMeta.getAttribute('data-revision'), 10);
      var vpSrcHash = vpSrcMeta.getAttribute('data-content-hash');
      if (isFinite(vpSrcRev) && vpSrcRev > 0 && /^[a-f0-9]{64}$/.test(vpSrcHash)) {
        parent.postMessage({ source: 'hf-preview', type: 'source-identity', revision: vpSrcRev, contentHash: vpSrcHash }, '*');
      }
    }
  } catch (eSI) { /* identity-less — fail closed in the parent */ }

  // V5-P0B canonical table (prop-map.js) — geometry NEVER maps to left/top.
  var PROP_MAP = ${JSON.stringify(PROP_MAP)};
  var GEOM_CONSUMPTION = ${JSON.stringify(GEOM_CONSUMPTION)};
  // V5-P1A: UI-only flags are filtered (never become invalid CSS).
  var UI_ONLY_PROPS = ${JSON.stringify([...UI_ONLY_PROPS])};
  var NUMERIC_VALUE_RE = /^-?\\d+(\\.\\d+)?$/;
  var DECL_NUMERIC_PROPS = { 'font-size': 1, margin: 1, padding: 1, 'border-width': 1 };

  function addUnit(cssProp, value) {
    if (DECL_NUMERIC_PROPS[cssProp] && NUMERIC_VALUE_RE.test(value)) return value + 'px';
    return value;
  }

  // ── V5-P0B (AD-1): geometry via --el-* vars + individual transforms ──
  // x/y are absolute authored layout coordinates, independent of the animated
  // rect. Original margins and manual offsets share the persistence baseline.
  function geomBaseline(el) {
    function origin(axis, side) {
      var key = '--el-margin-' + axis;
      var margin = el.style.getPropertyValue(key) || (typeof getComputedStyle === 'function' ? getComputedStyle(el) : el.style).getPropertyValue('margin-' + side);
      return (parseFloat(el.style.getPropertyValue(side)) || 0) + (parseFloat(margin) || 0);
    }
    return { x: origin('x', 'left'), y: origin('y', 'top') };
  }

  function applyGeometryPatch(el, property, value) {
    var entry = PROP_MAP[property];
    if (!entry || entry.kind !== 'geom') return false;
    var out = value;
    if (NUMERIC_VALUE_RE.test(value)) {
      var num = parseFloat(value);
      if (property === 'x' || property === 'y') {
        for (var ai = 0; ai < 2; ai++) {
          var ax = ai === 0 ? 'x' : 'y';
          var sd = ai === 0 ? 'left' : 'top';
          var mk = '--el-margin-' + ax;
          if (!el.style.getPropertyValue(mk)) {
            el.style.setProperty(mk, (typeof getComputedStyle === 'function' ? getComputedStyle(el) : el.style).getPropertyValue('margin-' + sd) || '0px');
            if (el.style.getPropertyPriority && (el.style.getPropertyPriority('margin-' + sd) || el.style.getPropertyPriority('margin')) === 'important') el.style.setProperty('--el-margin-priority-' + ax, 'important');
          }
        }
        var b = geomBaseline(el);
        num = property === 'x' ? num - b.x : num - b.y;
      }
      out = num + entry.unit;
    }
    el.style.setProperty(entry.output, out);
    var consumption = GEOM_CONSUMPTION[property] || null;
    if (consumption) {
      var sep = consumption.indexOf(':');
      if (property === 'x' || property === 'y') el.style.removeProperty(consumption.slice(0, sep).trim());
      el.style.setProperty(consumption.slice(0, sep).trim(), consumption.slice(sep + 1).trim(), (property === 'x' || property === 'y') ? el.style.getPropertyValue('--el-margin-priority-' + property) : '');
    }
    return true;
  }

  // ── V4-04D §2.4: surface page errors as runtime diagnostics ──────────
  function reportDiagnostic(code, message) {
    try {
      parent.postMessage({ source: 'hf-preview', type: 'diagnostic', code: code, details: { message: message } }, '*');
    } catch (e) { /* never break the preview */ }
  }
  window.addEventListener('error', function (ev) {
    reportDiagnostic('page.error', ev && ev.message ? ev.message : 'unknown error');
  });
  window.addEventListener('unhandledrejection', function (ev) {
    reportDiagnostic('page.unhandledrejection', ev && ev.reason ? String(ev.reason) : 'unknown rejection');
  });

  // ── F06.02: leitores/validadores PARTILHADOS (click + element-bbox) ──
  // Envelope versionado com props REAIS por tipo: conteúdo textual authored
  // (textContent, nunca innerHTML), attrs authored de animação/áudio,
  // source/timing relevante e capacidade. Leitura PURA — nunca executa
  // mutation para obter propriedades. Ausente = unknown (o pai NÃO funde
  // defaults). Props animadas lidas no frame corrente NÃO sobrescrevem a
  // autoria GSAP (só attrs data-anim-*/data-kf; valores computados do
  // runtime nunca entram no saco authored).
  var SELECTION_ENVELOPE_VERSION = 1;

  function normalizeCssColor(raw) {
    if (typeof raw !== 'string') return null;
    var s = raw.trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
    var m3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s);
    if (m3) return ('#' + m3[1] + m3[1] + m3[2] + m3[2] + m3[3] + m3[3]).toLowerCase();
    var mRgb = /^rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/i.exec(s);
    if (mRgb) {
      var hexByte = function (n) {
        var x = Math.max(0, Math.min(255, parseInt(n, 10) || 0)).toString(16);
        return x.length < 2 ? '0' + x : x;
      };
      return '#' + hexByte(mRgb[1]) + hexByte(mRgb[2]) + hexByte(mRgb[3]);
    }
    return null;
  }

  var VIDEO_FONT_CSS = {
    montserrat: "'Montserrat', sans-serif",
    inter: "'Inter', sans-serif",
    'plus-jakarta-sans': "'Plus Jakarta Sans', sans-serif",
    poppins: "'Poppins', sans-serif",
    'bebas-neue': "'Bebas Neue', sans-serif",
    'playfair-display': "'Playfair Display', serif"
  };
  var VIDEO_FONT_BY_NAME = {
    montserrat: 'montserrat',
    inter: 'inter',
    'plus jakarta sans': 'plus-jakarta-sans',
    'plus-jakarta-sans': 'plus-jakarta-sans',
    poppins: 'poppins',
    'bebas neue': 'bebas-neue',
    'bebas-neue': 'bebas-neue',
    'playfair display': 'playfair-display',
    'playfair-display': 'playfair-display'
  };
  var GOOGLE_FONTS_HREF = 'https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700;800&family=Inter:wght@400;500;600;700;800&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=Poppins:wght@400;500;600;700&family=Bebas+Neue&family=Playfair+Display:wght@400;500;600;700;800&display=swap';

  function matchFontId(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    var first = raw.split(',')[0].replace(/['"]/g, '').trim().toLowerCase();
    return VIDEO_FONT_BY_NAME[first] || (VIDEO_FONT_CSS[first] ? first : null);
  }

  function resolveFontCssValue(val) {
    if (typeof val !== 'string') return val;
    var key = val.trim().toLowerCase();
    return VIDEO_FONT_CSS[key] || val;
  }

  function ensureVideoFontsLink(fontId) {
    try {
      if (!VIDEO_FONT_CSS[String(fontId || '').toLowerCase()]) return;
      if (document.getElementById('vp-video-fonts')) return;
      var head = document.head || (typeof document.getElementsByTagName === 'function' ? document.getElementsByTagName('head')[0] : null);
      if (!head) return;
      var link = document.createElement('link');
      link.id = 'vp-video-fonts';
      link.rel = 'stylesheet';
      link.href = GOOGLE_FONTS_HREF;
      head.appendChild(link);
    } catch (eFont) { /* best-effort */ }
  }

  // ── Task 7 (Video Motion 2e): cena 3D passiva/baked ──────────────────────
  // Um <canvas> com qualquer atributo data-three-* é uma cena 3D gerada pelo
  // LLM (Q3, LLM-only). Deteção attribute-based (espelho de
  // resolveElementTypeFromHtml da app e inferTypeV2 do registry). Nunca entra
  // em contenteditable nem expõe props editáveis.
  function isThreeSceneEl(el) {
    if (!el || String(el.tagName || '').toUpperCase() !== 'CANVAS') return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('data-three-preset') !== null) return true;
    var attrs = el.attributes;
    if (attrs && typeof attrs.length === 'number') {
      for (var ai = 0; ai < attrs.length; ai++) {
        var nm = attrs[ai] && attrs[ai].name;
        if (nm && /^data-three-/.test(nm)) return true;
      }
    }
    return false;
  }

  function readAuthoredAttrs(el) {
    var out = { props: {}, anim: {}, audio: null, keyframes: null, src: null, timing: null, capabilities: {} };
    try {
      // Task 7: cena 3D é passiva — tipo '3d', sem props editáveis, sem
      // geometria/texto/CSS. Só timing (janela da cena) como metadado de leitura.
      if (isThreeSceneEl(el)) {
        out.type = '3d';
        out.capabilities = { editableAsText: false, supportsTrim: false, supportsSpeed: false, supportsDucking: false };
        try {
          var host3 = el.closest ? el.closest('[data-start]') : null;
          if (host3) {
            var s3 = parseFloat(host3.getAttribute('data-start'));
            var d3 = parseFloat(host3.getAttribute('data-duration'));
            out.timing = { start: (isFinite(s3) && s3 >= 0) ? s3 : null, duration: (isFinite(d3) && d3 > 0) ? d3 : null };
          }
        } catch (eT3) { /* sem timing — unknown no pai */ }
        return out;
      }
      // E06: honor the explicit composition type first (catalog group roots
      // must never be treated as text or enter contenteditable).
      var explicitType = typeof el.getAttribute === 'function' ? el.getAttribute('data-element-type') : null;
      var type = (explicitType && /^(text|image|video|audio|group|shape)$/.test(explicitType))
        ? explicitType
        : inferElementTypeFromId(el.getAttribute('data-hf-id') || el.id);
      out.type = type;
      if (type !== 'audio' && type !== 'group' && type !== 'shape') {
        var gb = geomBaseline(el);
        var gx = parseFloat(el.style.getPropertyValue('--el-x')) || 0;
        var gy = parseFloat(el.style.getPropertyValue('--el-y')) || 0;
        out.props.x = gb.x + gx;
        out.props.y = gb.y + gy;
        if (typeof el.offsetWidth === 'number') out.props.width = el.offsetWidth;
        if (typeof el.offsetHeight === 'number') out.props.height = el.offsetHeight;
        if (typeof getComputedStyle === 'function' && typeof DOMMatrixReadOnly === 'function' && el.offsetWidth > 0 && el.offsetHeight > 0) {
          var gs = getComputedStyle(el);
          var gm = new DOMMatrixReadOnly(gs.transform === 'none' ? undefined : gs.transform);
          var go = gs.transformOrigin.split(' ');
          out.capabilities.layoutGeometry = { axisAligned: gm.is2D && Math.abs(gm.b) < 0.000001 && Math.abs(gm.c) < 0.000001 && gm.a > 0 && gm.d > 0, originX: parseFloat(go[0]) / el.offsetWidth, originY: parseFloat(go[1]) / el.offsetHeight };
        }
      }
      // Texto authored (textContent — nunca innerHTML de conteúdo do utilizador).
      if (type === 'text') {
        out.text = el.textContent == null ? '' : el.textContent;
      }
      // CSS / computed properties authored — hydrate Inspector reliably on selection.
      if (type !== 'audio') {
        var cStyle = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        var readDecl = function (prop) {
          var v = el.style && typeof el.style.getPropertyValue === 'function' ? el.style.getPropertyValue(prop) : '';
          return v ? String(v).trim() : '';
        };
        var stripUnit = function (v, unit) {
          if (!v) return '';
          var st = String(v).trim();
          if (unit && st.length > unit.length && st.slice(-unit.length).toLowerCase() === unit) {
            return st.slice(0, -unit.length).trim();
          }
          return st;
        };
        var opVal = readDecl('opacity') || (cStyle && cStyle.opacity ? String(cStyle.opacity) : '');
        if (opVal !== '') out.props.opacity = opVal;
        if (type === 'image' || type === 'video') {
          var fitVal = readDecl('object-fit') || (cStyle && cStyle.objectFit ? String(cStyle.objectFit) : '');
          if (fitVal) out.props.fit = fitVal;
        }
        var rotRaw = readDecl('--el-rot');
        if (rotRaw !== '') out.props.rotation = stripUnit(rotRaw, 'deg');
        var lsRaw = readDecl('letter-spacing') || (cStyle && cStyle.letterSpacing && cStyle.letterSpacing !== 'normal' ? cStyle.letterSpacing : '');
        if (lsRaw !== '' && lsRaw !== 'normal') out.props.letterSpacing = stripUnit(lsRaw, 'px');
        var lhInline = readDecl('line-height');
        if (lhInline !== '' && lhInline !== 'normal') {
          out.props.lineHeight = lhInline;
        } else if (cStyle && cStyle.lineHeight && cStyle.lineHeight !== 'normal') {
          var lhPx = parseFloat(cStyle.lineHeight);
          var fsPx = parseFloat(cStyle.fontSize);
          if (isFinite(lhPx) && isFinite(fsPx) && fsPx > 0) {
            out.props.lineHeight = String(Math.round((lhPx / fsPx) * 100) / 100);
          }
        }
        var radRaw = readDecl('border-radius') || (cStyle && cStyle.borderRadius ? cStyle.borderRadius : '');
        if (radRaw !== '') out.props.radius = stripUnit(radRaw, 'px');
        var bwRaw = readDecl('border-width') || (cStyle && cStyle.borderTopWidth ? cStyle.borderTopWidth : '');
        if (bwRaw !== '') out.props.borderWidth = stripUnit(bwRaw, 'px');
        var bcVal = normalizeCssColor(readDecl('border-color') || (cStyle && cStyle.borderTopColor ? cStyle.borderTopColor : ''));
        if (bcVal) out.props.borderColor = bcVal;
        if (type === 'text') {
          var famId = matchFontId(readDecl('font-family') || (cStyle && cStyle.fontFamily ? cStyle.fontFamily : ''));
          if (famId) out.props.font = famId;
          var fsRaw = readDecl('font-size') || (cStyle && cStyle.fontSize ? cStyle.fontSize : '');
          if (fsRaw !== '') out.props.size = stripUnit(fsRaw, 'px');
          var fwRaw = readDecl('font-weight') || (cStyle && cStyle.fontWeight ? String(cStyle.fontWeight) : '');
          if (fwRaw !== '') out.props.weight = fwRaw;
          var colVal = normalizeCssColor(readDecl('color') || (cStyle && cStyle.color ? cStyle.color : ''));
          if (colVal) out.props.color = colVal;
          var alignRaw = readDecl('text-align') || (cStyle && cStyle.textAlign ? cStyle.textAlign : '');
          if (alignRaw === 'start') alignRaw = 'left';
          else if (alignRaw === 'end') alignRaw = 'right';
          if (alignRaw === 'left' || alignRaw === 'center' || alignRaw === 'right' || alignRaw === 'justify') {
            out.props.align = alignRaw;
          }
        }
      }
      // Attrs authored de animação (data-anim-*).
      var animIn = el.getAttribute('data-anim-in');
      var animOut = el.getAttribute('data-anim-out');
      var animDur = el.getAttribute('data-anim-dur-ms');
      var animDelay = el.getAttribute('data-anim-delay-ms');
      if (animIn) out.anim.animIn = animIn;
      if (animOut) out.anim.animOut = animOut;
      if (animDur) out.anim.animDurMs = animDur;
      if (animDelay) out.anim.animDelayMs = animDelay;
      // Attrs authored de áudio (só em AUDIO — estado real das tracks).
      if (el.tagName === 'AUDIO') {
        out.audio = parseAudioAttrs(el);
      }
      // Keyframes authored (data-kf JSON).
      var kfRaw = typeof el.getAttribute === 'function' ? el.getAttribute('data-kf') : null;
      if (kfRaw) out.keyframes = kfRaw;
      // E06: chart authored JSON (a single root prop; the materializer derives
      // the static visual children from it).
      var chartRaw = typeof el.getAttribute === 'function' ? el.getAttribute('data-vp-chart') : null;
      if (chartRaw) out.props.chart = chartRaw;
      // Src vivo (media) — fora das props editáveis no pai.
      var liveSrc = typeof el.getAttribute === 'function' ? el.getAttribute('src') : null;
      if (liveSrc) out.src = liveSrc;
      // Source/timing relevante: host [data-start] mais próximo.
      try {
        var host = el.closest ? el.closest('[data-start]') : null;
        if (host) {
          var s0 = parseFloat(host.getAttribute('data-start'));
          var d0 = parseFloat(host.getAttribute('data-duration'));
          out.timing = {
            start: (isFinite(s0) && s0 >= 0) ? s0 : null,
            duration: (isFinite(d0) && d0 > 0) ? d0 : null
          };
        }
      } catch (eT) { /* sem timing — unknown no pai */ }
      // Capacidade declarada: trim/speed/ducking UNSUPPORTED até F07/worker
      // os suportarem (UI_ONLY_PROPS); só texto é editável como texto.
      var layoutGeometry = out.capabilities.layoutGeometry;
      out.capabilities = {
        editableAsText: type === 'text',
        supportsTrim: false,
        supportsSpeed: false,
        supportsDucking: false
      };
      if (layoutGeometry) out.capabilities.layoutGeometry = layoutGeometry;
    } catch (eR) { /* leitura best-effort — o pai degrada para unknown */ }
    return out;
  }

  function buildSelectEnvelope(el, action) {
    var id = el.getAttribute('data-hf-id') || el.id;
    var r = el.getBoundingClientRect();
    var authored = readAuthoredAttrs(el);
    var msg = {
      source: 'hf-preview',
      action: action,
      elementId: id,
      bbox: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      envelopeVersion: SELECTION_ENVELOPE_VERSION
    };
    if (authored.text !== undefined) msg.text = authored.text;
    var hasProps = false;
    for (var k in authored.props) { if (Object.prototype.hasOwnProperty.call(authored.props, k)) { hasProps = true; break; } }
    if (hasProps) msg.props = authored.props;
    var hasAnim = false;
    for (var a in authored.anim) { if (Object.prototype.hasOwnProperty.call(authored.anim, a)) { hasAnim = true; break; } }
    if (hasAnim) msg.anim = authored.anim;
    if (authored.audio) msg.audio = authored.audio;
    if (authored.keyframes) msg.keyframes = authored.keyframes;
    if (authored.src) msg.src = authored.src;
    if (authored.timing) msg.timing = authored.timing;
    msg.capabilities = authored.capabilities;
    // Task 7: declara o tipo passivo 3D ao pai (override da resolução por id).
    // Só '3d' é enviado — os restantes tipos mantêm a resolução por id do pai.
    if (authored.type === '3d') msg.elementType = '3d';
    return msg;
  }

  // ── iframe → parent: click selection (envelope versionado F06.02) ───
  document.addEventListener('click', function (ev) {
    try {
      var target = ev.target;
      var el = target && target.closest ? target.closest('[id],[data-hf-id]') : null;
      if (!el) {
        parent.postMessage({ action: 'deselect' }, '*');
        return;
      }
      parent.postMessage(buildSelectEnvelope(el, 'select'), '*');
    } catch (e) { /* never break the preview */ }
  }, true);

  // ── V5-P1B: inline text editing (double-click → contentEditable) ─────
  // The helper owns the edit session; the parent owns transport/persistence.
  // Text flows OUT as debounced 'text-input' envelopes and comes back as
  // ordinary hot-swap 'text' patches (echo — suppressed below while the
  // value equals the live editable content, so the caret is never clobbered).
  var EDIT_DEBOUNCE_MS = 300;
  var activeEditor = null;      // element being edited (or null)
  var originalText = '';        // textContent captured at edit-start (Esc restore)
  var inputTimer = null;

  function inferElementTypeFromId(id) {
    // V5-P3B: forma estavel scene-N-type-K (com cauda -copy-M da duplicacao)
    // tem prioridade — o token do tipo e o 3.o segmento; prefixos legados
    // mantem-se. NOTA: corpo embutido em PREVIEW_HELPER_SCRIPT (template
    // literal) — nunca usar backticks nem interpolacoes neste bloco
    // (backslashes de regex sao duplos, como em NUMERIC_VALUE_RE).
    var s = String(id || '');
    var m = s.match(/^scene-\\d+-([a-z]+)-\\d+(?:-copy-\\d+)*$/);
    var tok = m ? m[1] : String(s.split('-')[0] || '').toLowerCase();
    if (tok === 'img' || tok === 'image') return 'image';
    if (tok === 'audio' || tok === 'voice' || tok === 'music' || tok === 'sfx' || tok === 'bgm') return 'audio';
    if (tok === 'video' || tok === 'footage') return 'video';
    return 'text';
  }

  function sendToParent(msg) {
    try { parent.postMessage(msg, '*'); } catch (e) { /* never break the preview */ }
  }

  function elementEnvelope(el, action) {
    var id = el.getAttribute('data-hf-id') || el.id;
    var r = el.getBoundingClientRect();
    return {
      action: action,
      elementId: id,
      bbox: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
    };
  }

  function placeCaretAtEnd(el) {
    try {
      var sel = window.getSelection ? window.getSelection() : null;
      if (sel && document.createRange) {
        var range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      el.focus();
    } catch (e) {
      try { el.focus(); } catch (e2) { /* non-focusable env (tests) */ }
    }
  }

  function detachEditListeners(el) {
    el.removeEventListener('input', onEditInput);
    el.removeEventListener('keydown', onEditKeydown);
    el.removeEventListener('blur', onEditBlur);
    el.removeEventListener('paste', onEditPaste);
  }

  // F06.06: finishEdit(false) = confirmar (UMA mutation no pai);
  // finishEdit(true) = cancelar via Esc (restaura o original, sem persistir).
  // Conteúdo do utilizador viaja como textContent — NUNCA innerHTML.
  function finishEdit(cancelled) {
    var el = activeEditor;
    if (!el) return;
    if (inputTimer !== null) { clearTimeout(inputTimer); inputTimer = null; }
    detachEditListeners(el);
    el.removeAttribute('contenteditable');
    el.removeAttribute('spellcheck');
    activeEditor = null;
    var msg = elementEnvelope(el, 'edit-end');
    msg.text = el.textContent == null ? '' : el.textContent;
    msg.cancelled = cancelled === true;
    sendToParent(msg);
  }

  function enterEditMode(el) {
    if (activeEditor === el) return;
    if (activeEditor) finishEdit(false); // defensive: blur may not fire in every env
    activeEditor = el;
    originalText = el.textContent == null ? '' : el.textContent;
    el.setAttribute('contenteditable', 'true');
    el.setAttribute('spellcheck', 'false');
    el.addEventListener('input', onEditInput);
    el.addEventListener('keydown', onEditKeydown);
    el.addEventListener('blur', onEditBlur);
    el.addEventListener('paste', onEditPaste);
    sendToParent(elementEnvelope(el, 'edit-start'));
    placeCaretAtEnd(el);
  }

  function onEditInput() {
    if (!activeEditor) return;
    var el = activeEditor;
    if (inputTimer !== null) clearTimeout(inputTimer);
    inputTimer = setTimeout(function () {
      inputTimer = null;
      if (activeEditor !== el) return;
      var msg = elementEnvelope(el, 'text-input');
      msg.text = el.textContent == null ? '' : el.textContent;
      sendToParent(msg);
    }, EDIT_DEBOUNCE_MS);
  }

  function onEditKeydown(ev) {
    if (!activeEditor) return;
    if (ev.key === 'Escape') {
      // Esc cancela: restaura o original antes do commit; o pai descarta sem
      // persistir (cancelled:true) e restaura o preview.
      ev.preventDefault();
      activeEditor.textContent = originalText; // textContent — nunca innerHTML
      finishEdit(true);
    } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      // Ctrl/Cmd+Enter confirma (UMA mutation no pai); Enter sozinho insere
      // linha em campos multiline (comportamento nativo do contentEditable).
      ev.preventDefault();
      finishEdit(false);
    }
    // Enter sem modificador: insere linha (multiline suportado; textContent
    // preserva quebras de linha, IME e emoji).
  }

  // F06.06: paste preserva conteúdo como TEXTO PURO (emoji/IME/multiline),
  // sem HTML do clipboard (nunca innerHTML de conteúdo do utilizador).
  function onEditPaste(ev) {
    if (!activeEditor) return;
    try {
      ev.preventDefault();
      var text = '';
      if (ev.clipboardData && typeof ev.clipboardData.getData === 'function') {
        text = ev.clipboardData.getData('text/plain');
      }
      if (!text) return;
      if (document.queryCommandSupported && document.queryCommandSupported('insertText')) {
        document.execCommand('insertText', false, text);
      } else {
        // Fallback: anexa como nó de texto (textContent — nunca innerHTML).
        var sel = window.getSelection ? window.getSelection() : null;
        if (sel && sel.rangeCount > 0) {
          var range = sel.getRangeAt(0);
          range.deleteContents();
          range.insertNode(document.createTextNode(text));
          range.collapse(false);
        } else {
          activeEditor.textContent = (activeEditor.textContent || '') + text;
        }
      }
    } catch (eP) { /* paste nativo como fallback — nunca quebrar a edição */ }
  }

  function onEditBlur() {
    if (activeEditor) finishEdit(false);
  }

  document.addEventListener('dblclick', function (ev) {
    try {
      var target = ev.target;
      var el = target && target.closest ? target.closest('[id],[data-hf-id]') : null;
      if (!el) return;
      var id = el.getAttribute('data-hf-id') || el.id;
      // Task 7: cena 3D é passiva/baked — nunca entra em edição inline de texto.
      if (isThreeSceneEl(el)) return;
      if (inferElementTypeFromId(id) !== 'text') return;
      enterEditMode(el);
    } catch (e) { /* never break the preview */ }
  }, true);

  // ── V5-P1D §2.4: materialização local de presets de animação ─────────
  // Fonte partilhada com o bloco persistido (anim-presets.js). Um hot-swap
  // que toque data-anim-* reconstrói os tweens GSAP na timeline JÁ BINDADA
  // (children adicionados depois do bind continuam a ser conduzidos pelo
  // runtime) — sem reload do iframe.
  ${ANIM_APPLY_SOURCE}
  // ── V5-P8B §2.2: keyframes leves — mesma via S09/S23 ─────────────────
  ${KEYFRAME_APPLY_SOURCE}
  ${CHART_APPLY_SOURCE}
  // ── Task 7 (Video Motion 2e): materialização local de cenas 3D curadas ──
  // Fonte partilhada com o bloco persistido (three-presets.js). O proxy-tween
  // é ADICIONADO à timeline já registada (no-clobber) — seek da timeline = frame
  // exato da cena (preview ↔ render coerentes). Usa o THREE vendored da
  // composição (global THREE do data-URI 0.160.0), nunca uma dep da app.
  ${THREE_APPLY_SOURCE}
  // ── V5-P5C/P5B §10.3: materialização local de volume/fades de áudio ──
  // Fonte partilhada com o bloco persistido (audio-presets.js) — mesma
  // estratégia da S09: hot-swap re-corre o applier na timeline já bindada,
  // sem reload do iframe.
  ${AUDIO_APPLY_SOURCE}
  function patchTouchesAnim(patches) {
    for (var i = 0; i < patches.length; i++) {
      var p = patches[i];
      if (p && /^(animIn|animOut|animDurMs|animDelayMs)$/.test(String(p.property))) return true;
    }
    return false;
  }

  // V5-P5C §10.3: lote tocou props de áudio (volume/muted/fadeIn/fadeOut)?
  function patchTouchesAudio(patches) {
    for (var i = 0; i < patches.length; i++) {
      var pr = patches[i] && patches[i].property;
      if (pr === 'volume' || pr === 'muted' || pr === 'fadeIn' || pr === 'fadeOut') return true;
    }
    return false;
  }

  // V5-P8B §2.2: lote tocou keyframes?
  function patchTouchesKeyframes(patches) {
    for (var i = 0; i < patches.length; i++) {
      var pr2 = patches[i] && patches[i].property;
      if (pr2 === 'keyframes') return true;
    }
    return false;
  }

  // E06: lote tocou o transporte do gráfico?
  function patchTouchesChart(patches) {
    for (var i = 0; i < patches.length; i++) {
      var prC = patches[i] && patches[i].property;
      if (prC === 'chart') return true;
    }
    return false;
  }

  // Task 7 (Video Motion 2e): chave ordenada dos ids dos canvases 3D presentes.
  // Filtro CANVAS (consistente com isThreeSceneEl): um não-canvas com
  // data-three-preset NÃO conta como cena 3D e nunca deve disparar re-aplicação.
  // Comparada antes/depois de um lote de patches para detetar insert/remove
  // estrutural de uma cena 3D (gatilho da re-materialização). Props three num
  // canvas existente NÃO mudam a chave — o authoring 3D é LLM-only/passivo, pelo
  // que não há patches de props three no fluxo do editor; evitar recriar o
  // renderer sobre um canvas vivo é o que mantém o contexto WebGL saudável.
  function threeCanvasKey() {
    var els = document.querySelectorAll('canvas[data-three-preset]');
    var ids = [];
    for (var i = 0; i < els.length; i++) { if (els[i].id) ids.push(els[i].id); }
    ids.sort();
    return ids.join(',');
  }

  // V5-P5C: estado vivo IMEDIATO (volume/mute audíveis sem esperar seek;
  // os fades ficam a cargo do applier acima).
  function applyLiveAudioState() {
    try {
      var nodes = document.querySelectorAll('audio[data-volume],audio[data-muted]');
      Array.prototype.forEach.call(nodes, function (el) {
        var v = parseFloat(el.getAttribute('data-volume'));
        if (isFinite(v)) el.volume = Math.max(0, Math.min(1, v));
        el.muted = el.getAttribute('data-muted') === 'true';
      });
    } catch (e) { /* never break the preview */ }
  }

  // V5-P5C: props de áudio VIVAS para o envelope select (o inspector mostra
  // o estado real das tracks injetadas, não defaults).
  function parseAudioAttrs(el) {
    var out = {};
    var v = parseFloat(el.getAttribute('data-volume'));
    if (isFinite(v)) out.volume = v;
    out.muted = el.getAttribute('data-muted') === 'true';
    var fi = parseFloat(el.getAttribute('data-fade-in'));
    if (isFinite(fi)) out.fadeIn = fi;
    var fo = parseFloat(el.getAttribute('data-fade-out'));
    if (isFinite(fo)) out.fadeOut = fo;
    return out;
  }

  // ── V5-P1E §6.5 + E04: operações de nó no recetor patch ────────────────
  // Propriedade RESERVADA 'element' ('remove' | 'duplicate' | 'insert') —
  // mesma semântica dos motores de persistência (patchHtml.ts /
  // patch-engine.js): id determinístico base + '-copy-N' com N = menor
  // inteiro livre, clone inserido como irmão seguinte (mesma janela timed),
  // autostamp limpo, CENAS (.clip dono-da-raiz) recusadas — estruturais,
  // via /restructure. 'insert' restaura um fragmento serializado (inverso
  // de 'remove') com read-set: âncora presente e id do fragmento ausente.
  function nextCopyId(doc, baseId) {
    for (var n = 1; ; n++) {
      var candidate = baseId + '-copy-' + n;
      if (!doc.getElementById(candidate)) return candidate;
    }
  }

  function isRootOwnedSceneClip(el, doc) {
    var isClip = false;
    try { isClip = Boolean(el.classList && el.classList.contains('clip')); } catch (eC) { return false; }
    if (!isClip) return false;
    var rootEl = doc.querySelector('[data-composition-id]');
    if (!rootEl) return false;
    var ownerEl = el.closest ? el.closest('[data-composition-id]') : null;
    return ownerEl === null || ownerEl === rootEl;
  }

  /** Parse + validação de fragmento (paridade com os outros dois motores). */
  function parseInsertFragmentDoc(doc, fragment) {
    if (typeof fragment !== 'string' || fragment.trim() === '') return null;
    var holder = doc.createElement('div');
    holder.innerHTML = fragment;
    var node = holder.firstElementChild;
    if (!node) return null;
    if (String(node.tagName || '').toUpperCase() === 'SCRIPT' || node.querySelector('script')) return null;
    if (node.getAttribute('data-composition-id') || node.querySelector('[data-composition-id]')) return null;
    var isClip = false;
    try { isClip = Boolean(node.classList && node.classList.contains('clip')) || Boolean(node.querySelector('.clip')); } catch (eC) { isClip = false; }
    if (isClip) return null;
    var id = node.getAttribute('id');
    if (!id) return null;
    var fragmentIds = [id].concat(Array.prototype.map.call(node.querySelectorAll('[id]'), function (el) { return el.getAttribute('id'); }));
    var seenIds = {};
    for (var i = 0; i < fragmentIds.length; i++) {
      var candidateId = fragmentIds[i];
      if (!candidateId || seenIds[candidateId] || doc.getElementById(candidateId)) return null;
      seenIds[candidateId] = true;
    }
    return node;
  }

  function normalizeInsertPosition(value) {
    if (value === undefined || value === null) return 'after';
    return (value === 'before' || value === 'after' || value === 'first') ? value : null;
  }

  // ── parent → iframe: hot-swap receiver (patch / seek / playpause) ────
  window.addEventListener('message', function (ev) {
    var data = ev.data;
    if (!data || typeof data !== 'object' || typeof data.action !== 'string') return;

    if (data.action === 'patch' && Object.prototype.toString.call(data.patches) === '[object Array]') {
      var nodeOpTouched = false;
      // Task 7: snapshot do conjunto de canvases 3D ANTES do lote — a
      // re-materialização three só dispara quando o conjunto MUDA (insert/remove
      // estrutural de um canvas data-three-*). Re-aplicar sobre um canvas vivo
      // recriaria o WebGLRenderer no mesmo contexto (perda de contexto / uniforms
      // inválidos em browser real); node-ops noutros elementos não tocam o 3D.
      var threeKeyBefore = threeCanvasKey();
      for (var i = 0; i < data.patches.length; i++) {
        var p = data.patches[i];
        if (!p || typeof p.selector !== 'string' || typeof p.property !== 'string') continue;
        var el = null;
        try { el = document.querySelector(p.selector); } catch (e) { continue; }
        if (!el) continue;
        var value = String(p.value == null ? '' : p.value);
        if (p.property === 'textContent' || p.property === 'text') {
          // V5-P1A: 'text' é alias aceite de textContent (modelo §6.1).
          // V5-P1B: eco da própria edição inline — quando o valor é IGUAL ao
          // conteúdo vivo do editor ativo não reescreve o nó (reescrever
          // substituiria os child nodes e colapsaria o caret). Valor
          // diferente (ex.: undo) aplica-se mesmo em edição.
          if (el === activeEditor && (el.textContent == null ? '' : el.textContent) === value) {
            break;
          }
          el.textContent = value;
        } else if (p.property === 'element') {
          // V5-P1E §6.5: operações de nó na página viva (hot-swap, sem
          // reload). Cenas recusadas — a timeline é a dona da estrutura.
          if (isRootOwnedSceneClip(el, document)) continue;
          if (value === 'remove') {
            if (el.parentNode) el.parentNode.removeChild(el);
            nodeOpTouched = true;
          } else if (value === 'duplicate') {
            // E06: mirror the worker refusal for catalog roots.
            var isCatalogRootH =
              typeof el.getAttribute === 'function' &&
              (el.getAttribute('data-vp-template') || el.getAttribute('data-vp-chart'));
            if (isCatalogRootH || (el.id && el.id.indexOf('gfx-') === 0)) continue;
            var dupBase = el.id;
            if (dupBase) {
              var newId = nextCopyId(document, dupBase);
              var clone = el.cloneNode(true);
              clone.setAttribute('id', newId);
              try { clone.removeAttribute('data-hf-autostamped'); } catch (eA) {}
              if (el.parentNode) el.parentNode.insertBefore(clone, el.nextSibling);
              var r2 = typeof clone.getBoundingClientRect === 'function'
                ? clone.getBoundingClientRect()
                : { left: 0, top: 0, width: 0, height: 0 };
              sendToParent({
                source: 'hf-preview',
                action: 'element-duplicated',
                fromId: dupBase,
                newId: newId,
                bbox: { x: Math.round(r2.left), y: Math.round(r2.top), w: Math.round(r2.width), h: Math.round(r2.height) }
              });
              nodeOpTouched = true;
            }
          } else if (value === 'insert') {
            // E04: inverso de 'remove' — restaura o fragmento no anchor.
            var insertPos = normalizeInsertPosition(p.position);
            var restored = insertPos === null ? null : parseInsertFragmentDoc(document, p.fragment);
            if (restored) {
              if (insertPos === 'first') {
                el.insertBefore(restored, el.firstChild);
                nodeOpTouched = true;
              } else if (el.parentNode) {
                if (insertPos === 'before') el.parentNode.insertBefore(restored, el);
                else el.parentNode.insertBefore(restored, el.nextSibling);
                nodeOpTouched = true;
              }
            }
          } else if (value === 'move-up' || value === 'move-down' || value === 'move-top' || value === 'move-bottom') {
            // F05.06: reorder dentro do MESMO parent na página viva.
            var parent = el.parentNode;
            if (parent) {
              if (value === 'move-up' && el.previousElementSibling) parent.insertBefore(el, el.previousElementSibling);
              else if (value === 'move-down' && el.nextElementSibling) parent.insertBefore(el.nextElementSibling, el);
              else if (value === 'move-top') parent.appendChild(el);
              else if (value === 'move-bottom') parent.insertBefore(el, parent.firstChild);
              nodeOpTouched = true;
            }
          }
          // Valor desconhecido → sem efeito.
        } else if (p.property === 'label') {
          // F05.06: rename sem tocar texto/layout.
          if (value) el.setAttribute('data-label', value);
          else el.removeAttribute('data-label');
        } else if (p.property === 'hidden') {
          // F05.07: hidden visual persistido, sem sair do registry.
          var hide = (value === 'true' || value === '1');
          if (hide) { el.setAttribute('data-hidden', 'true'); el.style.setProperty('display', 'none'); }
          else { el.removeAttribute('data-hidden'); el.style.removeProperty('display'); }
        } else if (p.property === 'locked') {
          // F05.07: locked sem efeito visual.
          var lock = (value === 'true' || value === '1');
          if (lock) el.setAttribute('data-locked', 'true');
          else el.removeAttribute('data-locked');
        } else if (p.property === 'src') {
          el.setAttribute('src', value);
        } else if (p.property === 'background-image') {
          el.style.backgroundImage = value.indexOf('url(') === 0 ? value : ('url(' + value + ')');
        } else if (UI_ONLY_PROPS.indexOf(p.property) !== -1) {
          // V5-P1A (aceitação P1 #4): flag sem efeito render — filtrada.
        } else if (applyGeometryPatch(el, p.property, value)) {
          // V5-P0B: geometry via --el-* vars + individual transforms (AD-1).
        } else {
          var entry = PROP_MAP[p.property];
          if (entry && entry.kind === 'attr') {
            // V5-P1A §2.2: animação via atributos data-anim-* (nunca style).
            // V5-P8B §2.1: keyframes '' apaga o atributo (zero keys → bloco some).
            if (value === '' && entry.output === 'data-kf') el.removeAttribute(entry.output);
            else el.setAttribute(entry.output, value);
          } else if (entry && entry.kind === 'decl') {
            var rawOut = p.property === 'font' ? resolveFontCssValue(value) : value;
            if (p.property === 'font') ensureVideoFontsLink(value);
            var out = (entry.unit && NUMERIC_VALUE_RE.test(rawOut)) ? rawOut + entry.unit : rawOut;
            el.style.setProperty(entry.output, out);
            if (p.property === 'borderWidth') {
              var bwNum = parseFloat(value);
              el.style.setProperty('border-style', isFinite(bwNum) && bwNum > 0 ? 'solid' : 'none');
            }
          } else {
            // Desconhecida: verbatim (comportamento legado).
            var cssProp = p.property;
            el.style.setProperty(cssProp, addUnit(cssProp, value));
          }
        }
      }
      // V5-P1D §2.4: lote tocou animação → re-materializar localmente.
      // V5-P1E: ops de nó TAMBÉM re-materializam — specs derivadas do DOM
      // pós-op (clone animado ganha tweens; tweens de nós removidos morrem).
      if (nodeOpTouched || patchTouchesAnim(data.patches)) {
        try { __vpApplyAnimations(); } catch (eAnim) { /* nunca quebrar o preview */ }
      }
      // V5-P8B §2.2: lote tocou keyframes (ou node-op) → re-materializar.
      if (nodeOpTouched || patchTouchesKeyframes(data.patches)) {
        try { __vpApplyKeyframes(); } catch (eKf) { /* nunca quebrar o preview */ }
      }
      // E06: gráfico estático (sem timeline) — re-materializa após insert/remove
      // ou mudança do JSON authored.
      if (nodeOpTouched || patchTouchesChart(data.patches)) {
        try { __vpApplyCharts(); } catch (eChart) { /* nunca quebrar o preview */ }
      }
      // Task 7 (Video Motion 2e): cena 3D — re-materializa SÓ quando o conjunto
      // de canvases data-three-* mudou (insert/remove estrutural). O proxy-tween
      // volta à timeline JÁ bindada (no-clobber); seek da timeline move a cena.
      // Node-ops noutros elementos / props não-estruturais não recriam o renderer.
      if (threeCanvasKey() !== threeKeyBefore) {
        try { __vpApplyThree(); } catch (eThree) { /* nunca quebrar o preview */ }
      }
      // V5-P5C §10.3: lote tocou áudio → estado vivo imediato + fades.
      var audioTouched = patchTouchesAudio(data.patches);
      if (audioTouched) {
        try { applyLiveAudioState(); } catch (eAudio1) { /* nunca quebrar o preview */ }
        try { __vpApplyAudioProps(); } catch (eAudio2) { /* nunca quebrar o preview */ }
      }
    } else if (data.action === 'element-at-point' && typeof data.x === 'number' && typeof data.y === 'number') {
      // V5-P1C §2.3: hit-test para o drop de imagem mediado pelo pai.
      // Coordenadas NATIVAS da composição; responde com o elemento sob o
      // ponto (ou elementId:null). Ambientes sem layout (sem
      // elementFromPoint) respondem null — o pai simplesmente não destaca.
      try {
        var hp = typeof document.elementFromPoint === 'function'
          ? document.elementFromPoint(data.x, data.y)
          : null;
        var hitEl = hp && hp.closest ? hp.closest('[id],[data-hf-id]') : null;
        if (!hitEl) {
          sendToParent({ source: 'hf-preview', action: 'element-at-point', elementId: null });
        } else {
          var hitId = hitEl.getAttribute('data-hf-id') || hitEl.id;
          var hitR = hitEl.getBoundingClientRect();
          var hitMsg = {
            source: 'hf-preview',
            action: 'element-at-point',
            elementId: hitId,
            elementType: inferElementTypeFromId(hitId),
            bbox: { x: Math.round(hitR.left), y: Math.round(hitR.top), w: Math.round(hitR.width), h: Math.round(hitR.height) }
          };
          var hitSrc = typeof hitEl.getAttribute === 'function' ? hitEl.getAttribute('src') : null;
          if (hitSrc) hitMsg.src = hitSrc;
          sendToParent(hitMsg);
        }
      } catch (e) { /* never break the preview */ }
    } else if (data.action === 'element-scene' && typeof data.elementId === 'string') {
      // V5-P1D §2.5: janela timed do elemento para o replay de presets.
      // Host = [data-start] mais próximo (o próprio elemento incluído —
      // autostamp do runtime conta). Sem host: start 0, duração nula
      // (o pai ancora o out ao fim da composição).
      try {
        var sceneEl = document.getElementById(data.elementId);
        if (!sceneEl) {
          sendToParent({ source: 'hf-preview', action: 'element-scene', elementId: data.elementId, startSeconds: null, durationSeconds: null });
          return;
        }
        var host2 = sceneEl.closest ? sceneEl.closest('[data-start]') : null;
        var s0 = 0, d0 = null;
        if (host2) {
          var hStart = parseFloat(host2.getAttribute('data-start'));
          if (isFinite(hStart) && hStart >= 0) {
            s0 = hStart;
            var hDur = parseFloat(host2.getAttribute('data-duration'));
            if (isFinite(hDur) && hDur > 0) d0 = hDur;
          }
        }
        sendToParent({ source: 'hf-preview', action: 'element-scene', elementId: data.elementId, startSeconds: s0, durationSeconds: d0 });
      } catch (eS) { /* never break the preview */ }
    } else if (data.action === 'element-bbox' && typeof data.elementId === 'string') {
      // V5-P3C §2.5 + F06.02: bbox MEDIDA na página viva para o focus
      // programático — MESMO builder do click (leitores partilhados, envelope
      // versionado com props reais). Responde SEMPRE — bbox null quando o
      // elemento não existe (o pai degrada sem overlay mentiroso).
      try {
        var fbEl = document.getElementById(data.elementId);
        if (!fbEl) {
          try { fbEl = document.querySelector('[data-hf-id="' + data.elementId + '"]'); } catch (eQ) { fbEl = null; }
        }
        if (!fbEl) {
          sendToParent({ source: 'hf-preview', action: 'element-bbox', elementId: data.elementId, bbox: null, envelopeVersion: SELECTION_ENVELOPE_VERSION });
        } else {
          sendToParent(buildSelectEnvelope(fbEl, 'element-bbox'));
        }
      } catch (eB) { /* never break the preview */ }
    }
  });

  // E06: chart hosts are static; render them once at boot (idempotent).
  try { __vpApplyCharts(); } catch (eChartBoot) { /* nunca quebrar o preview */ }

  // ── Task 7 (Video Motion 2e): boot da cena 3D após o bind da timeline ──────
  // O bloco persistido (__vp-three-materialized__) já materializa em parse-time
  // (antes de </body>), criando a timeline + proxy-tween ANTES de o runtime
  // bindar. Aqui só (re-)aplicamos quando NADA está aplicado — re-aplicar sobre
  // um canvas vivo perderia o contexto WebGL (forceContextLoss no kill-previous)
  // e o novo renderer não o recupera no mesmo canvas. O retry limitado cobre
  // gsap/THREE/timeline ainda não prontos; idempotente. Usa o THREE vendored da
  // composição (global THREE do data-URI 0.160.0), nunca uma dep da app.
  function applyThreeWhenBound() {
    var tries = 0;
    function attempt() {
      tries += 1;
      if ((window.__vpThreeApplied || []).length > 0) return; // cena já viva — não matar
      var applied = [];
      try { applied = __vpApplyThree() || []; } catch (eThreeBoot) { /* nunca quebrar o preview */ }
      var hasCanvas = false;
      try { hasCanvas = !!document.querySelector('canvas[data-three-preset]'); } catch (eQ3) { /* sem DOM */ }
      if (applied.length > 0 || !hasCanvas || tries >= 20) return;
      setTimeout(attempt, 100);
    }
    attempt();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(applyThreeWhenBound, 0); });
  } else {
    setTimeout(applyThreeWhenBound, 0);
  }
})();`;

/**
 * Inject the click-to-edit helper script into a composition HTML string.
 * Idempotent (skips when the marker script is already present). Inserts
 * before `</body>` when present, otherwise appends at the end.
 *
 * @param {string} html Composition HTML served for preview.
 * @returns {string} HTML with the helper script injected.
 */
export function injectPreviewHelper(html) {
  if (typeof html !== 'string' || html.length === 0) return html;
  if (html.includes(`id="${HELPER_SCRIPT_ID}"`)) return html;

  const tag = `<script id="${HELPER_SCRIPT_ID}">${PREVIEW_HELPER_SCRIPT}</script>`;
  const bodyClose = html.search(/<\/body>/i);
  if (bodyClose === -1) {
    return html + '\n' + tag;
  }
  return html.slice(0, bodyClose) + tag + '\n' + html.slice(bodyClose);
}
