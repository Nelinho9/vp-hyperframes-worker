/**
 * patch-engine — V4-04C: linkedom-backed HTML patch + timeline restructure
 *
 * Shared semantics with src/video/v4/patchHtml.ts via the V5-P0B/P1A canonical
 * table (`prop-map.js`, mirrored in the app as `src/video/v4/propMap.ts`;
 * parity enforced byte-a-byte by tests in BOTH repos):
 *   - `textContent` / `text` (V5-P1A alias) → textContent
 *   - `src`         → attribute
 *   - `background-image` → wrap `url(...)`
 *   - UI-only flags (autoAspect/volume/…) → FILTERED (no invalid CSS, P1 #4)
 *   - decl props (font/size/color/align/radius/…) → mapped CSS property with
 *     the unit from the table entry (V5-P1A)
 *   - attr props (animIn/out/dur/delay) → `data-anim-*` attributes (V5-P1A;
 *     visual materialization lands in S09)
 *   - GEOMETRY (x/y/width/height/rotation) → AD-1: `--el-*` custom properties
 *     consumed by individual transforms / layout vars on the same element.
 *     x/y values are ABSOLUTE composition coordinates converted to a translate
 *     DELTA against the authored inline `left/top` baseline — the engine never
 *     writes `left/top` literals (B1.3 fix).
 *
 * Patches target `#id` selectors ONLY (400 from the routes otherwise) —
 * arbitrary selectors would let an authenticated user rewrite the runtime
 * scripts of a composition.
 *
 * `applyTimelineRestructure` rewrites the composition deterministically from
 * an editor timeline: per-clip data-duration = durationFrames/fps, data-start
 * recomputed cumulatively, clips whose id vanished are removed, and the root
 * data-duration becomes the new total.
 *
 * V5-P0C (seek determinism): every window written here (and by
 * `normalizeClipWindows` at job staging) is quantized to the fps frame grid
 * with FLOAT-EXACT contiguous boundaries — for each integer frame tick,
 * exactly one clip window contains it (B2 fix). Builder-declared gaps are an
 * exception: staging preserves every authored window and emits a high-signal
 * warning rather than silently changing timeline intent. `window-lint.js`
 * validates the invariant after every write.
 */

import { parseHTML } from "linkedom";
import { prepareLayoutGeometry, readAuthoredMargin, setGeometryConsumption } from "./geometry-layout.js";
import { PROP_MAP, UI_ONLY_PROPS, GEOM_CONSUMPTION, computeGeomDelta } from "./prop-map.js";
import { collectAnimSpecs, upsertAnimBlock } from "./anim-presets.js";
import { collectKeyframeSpecs, upsertKeyframeBlock, touchesKeyframeProps } from "./keyframes-presets.js";
import { touchesChartProps, upsertChartBlock } from "./chart-presets.js";
import { collectThreeSpecs, upsertThreeBlock, touchesThreeProps } from "./three-presets.js";
import { touchesAudioProps, upsertAudioBlock } from "./audio-presets.js";
import {
  TRANSITION_TWEENS,
  parseTransitionAttr,
  collectTransitionSpecs,
  upsertTransitionBlock,
} from "./transition-presets.js";

/** Numeric CSS value (px/deg candidates) — integers, decimals and negatives. */
const NUMERIC_VALUE_RE = /^-?\d+(\.\d+)?$/;

/** Video studio font id -> CSS font-family stack & Google Fonts stylesheet. */
const VIDEO_FONT_CSS = {
  montserrat: "'Montserrat', sans-serif",
  inter: "'Inter', sans-serif",
  "plus-jakarta-sans": "'Plus Jakarta Sans', sans-serif",
  poppins: "'Poppins', sans-serif",
  "bebas-neue": "'Bebas Neue', sans-serif",
  "playfair-display": "'Playfair Display', serif",
};
const VIDEO_FONT_BY_NAME = {
  montserrat: "montserrat",
  inter: "inter",
  "plus jakarta sans": "plus-jakarta-sans",
  "plus-jakarta-sans": "plus-jakarta-sans",
  poppins: "poppins",
  "bebas neue": "bebas-neue",
  "bebas-neue": "bebas-neue",
  "playfair display": "playfair-display",
  "playfair-display": "playfair-display",
};
const VIDEO_GOOGLE_FONTS_HREF =
  "https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700;800&family=Inter:wght@400;500;600;700;800&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=Poppins:wght@400;500;600;700&family=Bebas+Neue&family=Playfair+Display:wght@400;500;600;700;800&display=swap";

function resolveFontCssValue(raw) {
  const key = String(raw ?? "").trim().toLowerCase();
  return VIDEO_FONT_CSS[key] || String(raw ?? "");
}

function fontIdFromCssFamily(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const first = raw.split(",")[0].replace(/['"]/g, "").trim().toLowerCase();
  return VIDEO_FONT_BY_NAME[first] || stripAuthoredUnit(raw);
}

function ensureVideoFontsLink(document, fontValue) {
  const key = String(fontValue ?? "").trim().toLowerCase();
  if (!VIDEO_FONT_CSS[key]) return;
  if (document.getElementById("vp-video-fonts")) return;
  const head = document.head || document.querySelector?.("head");
  if (!head) return;
  const link = document.createElement("link");
  link.setAttribute("id", "vp-video-fonts");
  link.setAttribute("rel", "stylesheet");
  link.setAttribute("href", VIDEO_GOOGLE_FONTS_HREF);
  head.appendChild(link);
}

/** Props de animação (V5-P1D): o lote que as toca regenera o bloco materializado. */
const ANIM_PROP_RE = /^anim(In|Out|DurMs|DelayMs)$/;

/**
 * V5-P1E (§6.5): propriedade RESERVADA para operações de nó no canal de
 * patches — valores 'remove' | 'duplicate' | 'insert'. Caso especial ao nível
 * de textContent/src (NÃO entra na PROP_MAP); espelhada nos três motores
 * (app patchHtml.ts, helper do preview, aqui) com paridade por marcadores.
 *
 * E04/remanescente (§ruling 1): 'insert' restaura um fragmento serializado.
 * O read-set é explícito: a âncora existe e o id do fragmento está AUSENTE.
 * Serve de inverso de 'remove' para a unidade COMPOSTA de delete (o journal
 * E01 continua a marcar node-ops como undoable:false).
 */
export const NODE_OP_PROPERTY = "element";

export const NODE_INSERT_POSITIONS = Object.freeze(["before", "after", "first"]);

/**
 * Estrutura de um fragmento de inserção + todos os ids que introduz (root e
 * descendentes). `null` quando o fragmento é inválido POR SI SÓ (script, .clip,
 * composition root, id ausente ou id repetido dentro do próprio fragmento) —
 * casos em que nenhum conjunto de ids do documento decide a classificação.
 * Partilhado por `parseInsertFragment` e pelas precondições para que a
 * validação e a auditoria da recusa nunca divirjam.
 */
function insertFragmentShape(document, fragment) {
  if (typeof fragment !== "string" || fragment.trim() === "") return null;
  const holder = document.createElement("div");
  holder.innerHTML = fragment;
  const node = holder.firstElementChild;
  if (!node) return null;
  const tag = String(node.tagName || "").toUpperCase();
  if (tag === "SCRIPT" || node.querySelector("script")) return null;
  if (node.getAttribute("data-composition-id") || node.querySelector("[data-composition-id]")) return null;
  let isSceneClip = false;
  try {
    isSceneClip = Boolean(node.classList && node.classList.contains("clip")) || Boolean(node.querySelector(".clip"));
  } catch {
    isSceneClip = false;
  }
  if (isSceneClip) return null;
  if (!node.getAttribute("id")) return null;
  const ids = [];
  for (const candidate of [node, ...Array.from(node.querySelectorAll("[id]"))]) {
    const candidateId = candidate.getAttribute("id");
    if (!candidateId) continue;
    if (ids.includes(candidateId)) return null;
    ids.push(candidateId);
  }
  return { node, ids };
}

/**
 * Parse + validação estrutural de um fragmento de inserção. Nunca aceita
 * scripts, .clip (estrutura de cenas) nem composition roots; exige um único
 * root com id e nenhum id (root ou descendente) ocupado no documento base.
 */
export function parseInsertFragment(document, fragment) {
  const shape = insertFragmentShape(document, fragment);
  if (!shape) return null;
  // O read-set de id vale para o root E para descendentes: um fragmento não
  // pode introduzir ids duplicados em lado nenhum do documento.
  for (const id of shape.ids) if (document.getElementById(id)) return null;
  return shape.node;
}

/** Normaliza/valida as posições de inserção (default 'after'). */
export function normalizeInsertPosition(value) {
  if (value === undefined || value === null) return "after";
  return NODE_INSERT_POSITIONS.includes(value) ? value : null;
}

/** Menor sufixo `-copy-N` livre para o id base (determinístico nos 3 motores). */
function nextCopyId(doc, baseId) {
  for (let n = 1; ; n += 1) {
    const candidate = `${baseId}-copy-${n}`;
    if (!doc.getElementById(candidate)) return candidate;
  }
}

/**
 * Guarda V5-P1E: apagar/duplicar CENA (clip dono-da-raiz — mesma definição
 * de ownership do normalizeClipWindows) é operação ESTRUTURAL da timeline
 * (/restructure), nunca do inspector; permitir quebraria a contiguidade
 * frame-exata das janelas (B2).
 */
function isRootOwnedSceneClip(el, doc) {
  let hasClipClass = false;
  try {
    hasClipClass = Boolean(el.classList && el.classList.contains("clip"));
  } catch {
    return false;
  }
  if (!hasClipClass) return false;
  const root = doc.querySelector("[data-composition-id]");
  if (!root) return false;
  const owner = typeof el.closest === "function" ? el.closest("[data-composition-id]") : null;
  return owner === null || owner === root;
}

/** Extract one authored declaration value from a style attribute string. */
export function parseInlineDecl(styleAttr, prop) {
  if (!styleAttr) return null;
  const re = new RegExp(`(^|;)\\s*${prop}\\s*:\\s*([^;]*)`, "i");
  const m = styleAttr.match(re);
  return m ? m[2].trim() : null;
}

/** Authored px baseline for translate deltas (missing/auto/non-numeric → 0). */
function authoredOffsetPx(styleAttr, prop) {
  const raw = parseInlineDecl(styleAttr, prop);
  if (!raw) return 0;
  const n = parseFloat(raw); // '340px' → 340 · 'auto'/'' → NaN → 0
  return Number.isFinite(n) ? n : 0;
}

/**
 * Apply one geometry patch (V5-P0B / AD-1): write the `--el-*` var (+ unit
 * for numeric values; non-numeric pass verbatim without delta math) plus its
 * consumption declaration on the SAME element. x/y deltas are computed
 * against the authored inline left/top so the persisted HTML reproduces the
 * preview exactly while keeping the authored origin untouched.
 */
function applyGeometryPatch(el, property, value) {
  const entry = PROP_MAP[property];
  if (property === 'x' || property === 'y') prepareLayoutGeometry(el);
  const existing = el.getAttribute("style");

  let out = value;
  if (NUMERIC_VALUE_RE.test(value)) {
    let num = Number(value);
    if (property === "x") num = computeGeomDelta(authoredOffsetPx(existing, "left") + (parseFloat(el.style.getPropertyValue('--el-margin-x')) || 0), num);
    if (property === "y") num = computeGeomDelta(authoredOffsetPx(existing, "top") + (parseFloat(el.style.getPropertyValue('--el-margin-y')) || 0), num);
    out = `${num}${entry.unit}`;
  }
  if (el.style.getPropertyValue(entry.output) !== out) el.setAttribute("style", mergeStyle(existing, entry.output, out));

  const consumption = GEOM_CONSUMPTION[property] || null;
  if (!consumption) return;
  if (property === 'x' || property === 'y') {
    setGeometryConsumption(el, property, consumption);
    return;
  }
  const sep = consumption.indexOf(":");
  el.setAttribute(
    "style",
    mergeStyle(el.getAttribute("style"), consumption.slice(0, sep).trim(), consumption.slice(sep + 1).trim()
      + ((property === 'x' || property === 'y') && el.style.getPropertyValue(`--el-margin-priority-${property}`) === 'important' ? ' !important' : '')),
  );
}

/** Only `#id` selectors are accepted for patch application. */
export function assertIdSelector(selector) {
  if (typeof selector !== "string" || !/^#[A-Za-z][\w-]*$/.test(selector)) {
    throw Object.assign(new Error(`unsupported selector: ${selector} (only #id allowed)`), {
      status: 400,
    });
  }
  return selector.slice(1);
}

/**
 * Apply `{selector, property, value}` patches to an HTML string via
 * linkedom. Returns the patched HTML. Missing elements are skipped.
 */
export function applyPatchesLinkedom(html, patches) {
  const { document } = parseHTML(html);
  let applied = 0;
  let touchedAnim = false;
  let touchedNode = false;
  /** V5-P1E: ids criados por ops `duplicate`, pela ordem de aplicação. */
  const created = [];
  for (const patch of patches) {
    const id = assertIdSelector(patch.selector);
    const el = document.getElementById(id);
    if (!el) continue;
    const property = String(patch.property);
    const value = String(patch.value ?? "");
    if (property === "textContent" || property === "text") {
      el.textContent = value;
    } else if (property === NODE_OP_PROPERTY) {
      // V5-P1E §6.5 + F05 + E04: operações de nó — remove/duplicate/insert/
      // move-*. Cenas recusadas e valores desconhecidos fazem `continue`.
      if (isRootOwnedSceneClip(el, document)) continue;
      if (value === "remove") {
        if (el.parentNode) el.parentNode.removeChild(el);
        touchedNode = true;
      } else if (value === "duplicate") {
        // E06: catalog roots carry child ids / authored chart JSON; the
        // generic duplicate only rekeys the root. Refuse (the UI offers the
        // catalog insertion path instead).
        const isCatalogRoot =
          (typeof el.hasAttribute === "function" &&
            (el.hasAttribute("data-vp-template") || el.hasAttribute("data-vp-chart"))) ||
          (el.id && el.id.indexOf("gfx-") === 0);
        if (isCatalogRoot) continue;
        const newId = nextCopyId(document, id);
        const clone = el.cloneNode(true);
        clone.setAttribute("id", newId);
        try {
          clone.removeAttribute("data-hf-autostamped");
        } catch {
          /* atributo opcional */
        }
        if (el.parentNode) el.parentNode.insertBefore(clone, el.nextSibling);
        created.push(newId);
        touchedNode = true;
      } else if (value === "insert") {
        // E04: inverso durável de `remove` (compensação da unidade composta).
        // Precondições do read-set: âncora existe (el), id do fragmento livre.
        const position = normalizeInsertPosition(patch.position);
        const node = position === null ? null : parseInsertFragment(document, patch.fragment);
        if (!node) continue;
        if (position === "first") {
          el.insertBefore(node, el.firstChild);
          touchedNode = true;
        } else {
          const parent = el.parentNode;
          if (!parent) continue;
          if (position === "before") parent.insertBefore(node, el);
          else parent.insertBefore(node, el.nextSibling);
          touchedNode = true;
        }
      } else if (value === "move-up" || value === "move-down" || value === "move-top" || value === "move-bottom") {
        // F05.06: reorder dentro do MESMO parent; recusa cross-container
        // (só move dentro do parent atual) e cenas (já recusadas acima).
        const parent = el.parentNode;
        if (!parent) continue;
        const siblings = Array.from(parent.children || []).filter(
          (s) => s !== el && s.getAttribute && (s.getAttribute("id") || s.getAttribute("data-hf-id")),
        );
        if (siblings.length === 0) continue;
        if (value === "move-up") {
          const prev = el.previousElementSibling;
          if (!prev) continue;
          parent.insertBefore(el, prev);
          touchedNode = true;
        } else if (value === "move-down") {
          const next = el.nextElementSibling;
          if (!next) continue;
          parent.insertBefore(next, el);
          touchedNode = true;
        } else if (value === "move-top") {
          parent.appendChild(el);
          touchedNode = true;
        } else if (value === "move-bottom") {
          parent.insertBefore(el, parent.firstChild);
          touchedNode = true;
        }
      } else {
        continue;
      }
    } else if (property === "label") {
      // F05.06: rename persiste como data-label (sem tocar texto/layout).
      if (value) el.setAttribute("data-label", value);
      else el.removeAttribute("data-label");
    } else if (property === "hidden") {
      // F05.07: hidden é alteração visual persistida (data-hidden + display),
      // sem sair do registry. "true" esconde; qualquer outro valor mostra.
      const hide = value === "true" || value === "1";
      if (hide) {
        el.setAttribute("data-hidden", "true");
        el.setAttribute("style", mergeStyle(el.getAttribute("style"), "display", "none"));
      } else {
        el.removeAttribute("data-hidden");
        el.setAttribute("style", removeStyleDecl(el.getAttribute("style"), "display"));
      }
    } else if (property === "locked") {
      // F05.07: locked é flag do editor SEM efeito visual no render.
      const lock = value === "true" || value === "1";
      if (lock) el.setAttribute("data-locked", "true");
      else el.removeAttribute("data-locked");
    } else if (property === "src") {
      el.setAttribute("src", value);
    } else if (property === "background-image") {
      el.setAttribute("style", mergeStyle(el.getAttribute("style"), "background-image", value.startsWith("url(") ? value : `url(${value})`));
    } else if (UI_ONLY_PROPS.has(property)) {
      // V5-P1A (aceitação P1 #4): flag sem efeito render — nada muda no HTML
      // e o patch NÃO conta como aplicado.
      continue;
    } else if (PROP_MAP[property]?.kind === "geom") {
      applyGeometryPatch(el, property, value);
    } else if (PROP_MAP[property]?.kind === "attr") {
      // V5-P1A §2.2: transporte de animação como atributo `data-anim-*`.
      // V5-P8B §2.1: `keyframes` removido ('' = sem keys) apaga o atributo.
      const attrOut = PROP_MAP[property].output;
      if (value === "" && attrOut === "data-kf") el.removeAttribute(attrOut);
      else el.setAttribute(attrOut, value);
      // V5-P1D §2.3: o lote que toca animação regenera o bloco materializado.
      touchedAnim = true;
    } else if (PROP_MAP[property]?.kind === "decl") {
      const entry = PROP_MAP[property];
      const rawOut = property === "font" ? resolveFontCssValue(value) : value;
      if (property === "font") ensureVideoFontsLink(document, value);
      const out = entry.unit && NUMERIC_VALUE_RE.test(rawOut) ? `${rawOut}${entry.unit}` : rawOut;
      let nextStyle = mergeStyle(el.getAttribute("style"), entry.output, out);
      if (property === "borderWidth") {
        const bw = parseFloat(value);
        nextStyle = mergeStyle(nextStyle, "border-style", Number.isFinite(bw) && bw > 0 ? "solid" : "none");
      }
      el.setAttribute("style", nextStyle);
    } else {
      // Unknown property: pass through verbatim (legacy behaviour).
      el.setAttribute("style", mergeStyle(el.getAttribute("style"), property, value));
    }
    applied += 1;
  }
  // V5-P1D §2.3 + V5-P1E: materialização dos presets de animação — UM bloco
  // `<script id="__vp-anim-materialized__">` regenerado a partir do DOM
  // (determinístico → convergência byte-exata; zero specs remove o bloco).
  // Lotes com ops de nó TAMBÉM regeneram: specs derivadas do DOM pós-op
  // (clone de elemento animado ganha spec; specs de nós removidos somem).
  // V5-P5C §10.3: lotes que tocam props de áudio (volume/muted/fades) também
  // regeneram o bloco `__vp-audio-materialized__` (tweens de volume/fades).
  let outHtml =
    touchedAnim || touchedNode
      ? upsertAnimBlock(document.toString(), collectAnimSpecs(document))
      : document.toString();
  let touchedKf = false;
  try {
    touchedKf = touchesKeyframeProps(patches);
  } catch {}
  if (touchedKf || touchedNode) outHtml = upsertKeyframeBlock(outHtml, collectKeyframeSpecs(document));
  if (touchesAudioProps(patches)) outHtml = upsertAudioBlock(outHtml);
  // E06: charts are static DOM derived from `data-vp-chart`; a node op can
  // insert/remove a host and a chart prop changes it. Refresh/remove the single
  // block accordingly (no timeline work).
  if (touchedNode || touchesChartProps(patches)) outHtml = upsertChartBlock(outHtml);
  // Video Motion & three.js (Task 6): cenas 3D curadas — bloco estático
  // __vp-three-materialized__ dirigido pela timeline seeked (proxy-tween). Um
  // node-op pode inserir/remover um canvas data-three; uma prop three muda-o.
  if (touchedNode || touchesThreeProps(patches)) outHtml = upsertThreeBlock(outHtml, collectThreeSpecs(document));
  return { html: outHtml, applied, created };
}

// ─── E01-B read-set: authored values and scene structure ─────────────────────
//
// Durable undo needs the CURRENT value of each write-set target (precondition
// before applying an inverse) and the value BEFORE an edit (journal delta).
// Both read the same authored surface the write paths above produce, so the
// round-trip write→read is value-stable for every supported property kind.

/** Strip a write-path unit so a read-back value matches the patch value form. */
function stripAuthoredUnit(raw) {
  if (typeof raw !== "string") return "";
  const m = /^(-?\d+(?:\.\d+)?)(px|deg)$/.exec(raw.trim());
  return m ? m[1] : raw.trim();
}

/**
 * Read the authored value of each `{selector, property}` patch target.
 * Mirrors the write path per property kind:
 *  - textContent/text → textContent; src → attribute;
 *  - background-image/decl/geom → inline declaration (unit stripped);
 *  - x/y → delta var + authored left/top baseline recomposed to composition
 *    coordinates (the inverse of the delta math in applyGeometryPatch);
 *  - attr → data-* attribute; label/hidden/locked → data-* markers;
 *  - node ops (property === 'element') are NOT invertible by attributes:
 *    value null, EXCETO `insert`, cujo read-set é a ausência do id
 *    ('absent' quando a precondição se verifica; null quando conflitua).
 * A missing element yields value null (removed target → precondition conflict).
 */
export function readPatchTargetValues(html, patches) {
  const { document } = parseHTML(html);
  const out = [];
  for (const patch of patches) {
    const selector = String(patch.selector);
    const property = String(patch.property);
    let value = null;
    if (property === NODE_OP_PROPERTY && String(patch.value) === "insert") {
      // Read-set da inserção: âncora presente + id do fragmento ausente.
      let anchor = null;
      try { anchor = document.getElementById(assertIdSelector(selector)); } catch { anchor = null; }
      const position = normalizeInsertPosition(patch.position);
      const node = anchor && position !== null ? parseInsertFragment(document, patch.fragment) : null;
      value = node ? "absent" : null;
    } else if (property !== NODE_OP_PROPERTY) {
      let el = null;
      try {
        const id = assertIdSelector(selector);
        el = document.getElementById(id) || null;
      } catch {
        el = null;
      }
      if (el) {
        const style = el.getAttribute("style");
        if (property === "textContent" || property === "text") value = String(el.textContent ?? "");
        else if (property === "src") value = el.getAttribute("src") ?? "";
        else if (property === "background-image") {
          const raw = parseInlineDecl(style, "background-image") ?? "";
          const wrapped = /^url\((.*)\)$/.exec(raw.trim());
          value = wrapped ? wrapped[1] : raw;
        }
        else if (property === "label") value = el.getAttribute("data-label") ?? "";
        else if (property === "hidden") value = el.getAttribute("data-hidden") === "true" ? "true" : "false";
        else if (property === "locked") value = el.getAttribute("data-locked") === "true" ? "true" : "false";
        else {
          const entry = PROP_MAP[property];
          if (entry?.kind === "geom") {
            const raw = parseInlineDecl(style, entry.output);
            if (raw !== null) {
              if (property === "x" || property === "y") {
                const delta = parseFloat(stripAuthoredUnit(raw));
                const axis = property === 'x' ? 'x' : 'y';
                const side = property === 'x' ? 'left' : 'top';
                const margin = el.style.getPropertyValue(`--el-margin-${axis}`);
                const pixels = margin ? readAuthoredMargin(`margin-${side}:${margin}`, side).pixels : readAuthoredMargin(style, side).pixels;
                const baseline = authoredOffsetPx(style, side) + (pixels ?? 0);
                value = pixels !== null && Number.isFinite(delta) ? String(delta + baseline) : null;
              } else {
                value = stripAuthoredUnit(raw);
              }
            } else value = "";
          } else if (entry?.kind === "attr") value = el.getAttribute(entry.output) ?? "";
          else if (entry?.kind === "decl") {
            const rawDecl = parseInlineDecl(style, entry.output) ?? "";
            value = property === "font" ? fontIdFromCssFamily(rawDecl) : stripAuthoredUnit(rawDecl);
          }
          else value = stripAuthoredUnit(parseInlineDecl(style, property) ?? "");
        }
      }
    }
    out.push({ selector, property, value });
  }
  return out;
}

/**
 * Precondições EXPLÍCITAS das inserções antes de qualquer mutação
 * (`/prepare-patch`). Falha com 409/400 determinístico em vez de deixar o
 * lote aplicar parcialmente (o `expectedApplied` do publisher também recusa).
 */
export function assertInsertPreconditions(html, patches) {
  if (!Array.isArray(patches)) return;
  const { document } = parseHTML(html);
  // O read-set de id é do LOTE, não do patch: o catálogo de tools do chat pode
  // enviar vários inserts e dois deles não podem reivindicar o mesmo id — o
  // segundo seria ignorado em silêncio (`applied` menor que o declarado).
  const claimed = new Set();
  for (const patch of patches) {
    if (!patch || String(patch.property) !== NODE_OP_PROPERTY || String(patch.value) !== "insert") continue;
    const anchorId = assertIdSelector(String(patch.selector));
    const anchor = document.getElementById(anchorId);
    if (!anchor) {
      throw Object.assign(new Error("INSERT_ANCHOR_MISSING"), {
        code: "INSERT_ANCHOR_MISSING", status: 409,
      });
    }
    const position = normalizeInsertPosition(patch.position);
    if (position === null) {
      throw Object.assign(new Error("INVALID_INSERT_POSITION"), { code: "INVALID_INSERT_POSITION", status: 400 });
    }
    // Estrutura inválida (por si só) vs colisão de id (auditoria honesta): a
    // colisão vale para ids do documento E para ids já reivindicados no lote.
    const shape = insertFragmentShape(document, patch.fragment);
    if (!shape) {
      throw Object.assign(new Error("INVALID_INSERT_FRAGMENT"), { code: "INVALID_INSERT_FRAGMENT", status: 400 });
    }
    if (shape.ids.some((id) => document.getElementById(id) || claimed.has(id))) {
      throw Object.assign(new Error("INSERT_ID_CONFLICT"), { code: "INSERT_ID_CONFLICT", status: 409 });
    }
    for (const id of shape.ids) claimed.add(id);
  }
}

/**
 * Numeric compare with float tolerance: x/y coordinates round-trip through a
 * delta against the authored baseline, so exact string equality would false-
 * conflict on representable floats. Non-numeric values compare exactly.
 */
export function patchValueMatches(current, expected) {
  if (typeof current !== "string" || typeof expected !== "string") return current === expected;
  if (current === expected) return true;
  const a = Number(current);
  const b = Number(expected);
  if (Number.isFinite(a) && Number.isFinite(b)) return Math.abs(a - b) < 1e-6;
  return false;
}

/**
 * Read the current scene structure (root-owned clips) as the restructure
 * write-set: ordered scenes + boundary transitions. Mirrors the app's
 * parseCompositionHtml/parseCompositionTransitions semantics on the same
 * authored attributes applyTimelineRestructure writes.
 */
export function readSceneStructure(html) {
  const { document } = parseHTML(html);
  const root = document.querySelector("[data-composition-id]");
  const scenes = [];
  const transitions = [];
  for (const clip of Array.from(document.querySelectorAll(".clip"))) {
    const owner = clip.closest("[data-composition-id]");
    if (owner !== null && owner !== root) continue;
    const id = clip.id || clip.getAttribute("data-hf-id");
    const durationRaw = clip.getAttribute("data-duration");
    if (!id || durationRaw === null) continue;
    const durationSec = parseFloat(durationRaw);
    if (!Number.isFinite(durationSec) || durationSec <= 0) continue;
    const outgoing = parseTransitionAttr(clip.getAttribute("data-transition-out"));
    const overlapFrames = outgoing ? Math.round(outgoing.durationMs / 1000 * 30) : 0;
    scenes.push({ id, durationFrames: Math.max(1, Math.round(durationSec * 30) - overlapFrames) });
    const rawIn = clip.getAttribute("data-transition-in");
    if (rawIn) {
      const m = /^([A-Za-z]\w*)@(\d+(?:\.\d+)?)$/.exec(rawIn);
      if (m) transitions.push({ id, kind: m[1], durationMs: Number(m[2]) });
    }
  }
  return { scenes, transitions };
}

/** Remove one declaration from a style attribute (F05 hidden→show). */
function removeStyleDecl(existing, prop) {
  if (!existing) return "";
  const re = new RegExp(`(^|;)\\s*${prop}\\s*:\\s*[^;]*;?`, "i");
  const out = existing.replace(re, (_m, sep) => (sep ? ";" : "")).replace(/^\s*;\s*/, "").replace(/\s*;\s*$/, "").trim();
  return out;
}

/** Merge one `prop: value` declaration into an existing style attribute.
 * Canonical form (single spaces, no trailing `;`) guarantees re-applying the
 * same geometry patches converges byte-exactly (idempotent persists). */
function mergeStyle(existing, prop, value) {
  const decl = `${prop}: ${value}`;
  if (!existing) return decl;
  const re = new RegExp(`(^|;)\\s*${prop}\\s*:\\s*[^;]*;?`, "i");
  const m = existing.match(re);
  if (m) {
    const sep = m[1];
    const atEnd = m.index + m[0].length >= existing.length;
    return existing.replace(re, () => `${sep ? `${sep} ` : ""}${decl}${atEnd ? "" : ";"}`);
  }
  return `${existing.replace(/;\s*$/, "")}; ${decl}`;
}

// ── V5-P0C: frame-exact window serialization (seek determinism) ─────────────
// The runtime evaluates visibility per element as
//   t >= parseFloat(data-start) && t < parseFloat(data-start) + parseFloat(data-duration)
// with t on the frame grid (f/fps). Decimal rounding of the attributes makes
// `start + duration` overshoot the next written start by rounding noise and
// TWO scenes render at boundary ticks (B2). The helpers below guarantee the
// float-exact invariant: for every integer frame f,
// exactly one clip window contains fl(f/fps).

/** Bit-decrement for positive finite doubles → previous representable value. */
const f64Scratch = new Float64Array(1);
const u64Scratch = new BigUint64Array(f64Scratch.buffer);
function nextDownDouble(v) {
  f64Scratch[0] = v;
  u64Scratch[0] -= 1n;
  return f64Scratch[0];
}

/**
 * Serialize the duration of the window [a, b) such that the runtime-computed
 * end `parse(a) + parse(d)` never exceeds the next boundary double `b`.
 * Candidate is the exact double difference; if summation still overshoots
 * (double-rounding), step down by 1 ULP — leaving at most a femtosecond-scale
 * gap that frame-grid seeks can never land in.
 */
export function exactWindowDuration(a, b) {
  let d = b - a;
  let guard = 0;
  while (a + d > b && guard < 8) {
    d = nextDownDouble(d);
    guard += 1;
  }
  return d;
}

/**
 * V5-P0C §2.1 (V5-P2C §2.4, V5_16.2 Fase B): quantize top-level clip windows
 * to the frame grid with contiguous BOUNDARIES. Deliberate transition
 * overlaps declared via `data-transition-out` on the OUTGOING clip are
 * preserved: the boundary grid k stays cumulative, but the outgoing window
 * is re-extended by its declared overlap frames — normalize(restructured) is
 * byte-stable. A declared gap greater than one frame is builder intent, not
 * rounding drift: no window in that composition is rewritten and the first
 * gap is returned as CLIP_WINDOWS_NON_CONTIGUOUS.
 *
 * Only clips OWNED BY THE COMPOSITION ROOT are rewritten; nested composition
 * internals keep their own timeline. Clips without a usable data-duration
 * pass through untouched.
 *
 * @param {string} html Composition HTML.
 * @param {number} fps Frame grid (default 30).
 * @returns {{ html: string, adjusted: Array<{id: string|null, from: {start: string, duration: string}, to: {start: string, duration: string}}>, warning: null|{code: string, previous_id: string|null, next_id: string|null, declared_start: number, expected_start: number, tolerance_seconds: number} }}
 */
export function normalizeClipWindows(html, fps = 30) {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw Object.assign(new Error("fps must be a positive number"), { status: 400 });
  }
  const { document } = parseHTML(html);
  const rootEl = document.querySelector("[data-composition-id]");
  const clips = Array.from(document.querySelectorAll(".clip")).filter((el) => {
    const owner = el.closest("[data-composition-id]");
    return owner === null || owner === rootEl;
  });

  /** @type {Array<{el, core: number, ovFrames: number, declaredStart: number}>} */
  const infos = [];
  for (const el of clips) {
    const rawDuration = parseFloat(el.getAttribute("data-duration"));
    if (!Number.isFinite(rawDuration) || rawDuration <= 0) continue;
    // sec*fps → round → /fps (master plan §5.2.1): the grid is integer frames.
    // V5-P2C: the outgoing clip's raw duration INCLUDES its transition
    // overlap — subtract it to recover the core frames on the grid.
    const framesRaw = Math.max(1, Math.round(rawDuration * fps));
    const tr = parseTransitionAttr(el.getAttribute("data-transition-out"));
    const ovFrames = tr ? Math.round((tr.durationMs / 1000) * fps) : 0;
    const declaredStart = parseFloat(el.getAttribute("data-start"));
    infos.push({ el, core: Math.max(1, framesRaw - ovFrames), ovFrames, declaredStart });
  }

  const toleranceSeconds = 1 / fps;
  let expectedFrames = 0;
  for (let i = 0; i < infos.length; i++) {
    const info = infos[i];
    const expectedStart = expectedFrames / fps;
    const declaredStartFrames = info.declaredStart * fps;
    const frameComparisonEpsilon = Number.EPSILON * Math.max(
      1,
      Math.abs(declaredStartFrames),
      Math.abs(expectedFrames),
    ) * 8;
    if (
      i > 0 &&
      Number.isFinite(info.declaredStart) &&
      declaredStartFrames - expectedFrames > 1 + frameComparisonEpsilon
    ) {
      const previous = infos[i - 1].el;
      return {
        html,
        adjusted: [],
        warning: {
          code: "CLIP_WINDOWS_NON_CONTIGUOUS",
          previous_id: previous.id || previous.getAttribute("data-hf-id") || null,
          next_id: info.el.id || info.el.getAttribute("data-hf-id") || null,
          declared_start: info.declaredStart,
          expected_start: expectedStart,
          tolerance_seconds: toleranceSeconds,
        },
      };
    }
    expectedFrames += info.core;
  }

  const adjusted = [];
  let cursorFrames = 0;
  let prevOvFrames = 0;
  let prevTrack = null;
  for (const { el, core, ovFrames } of infos) {
    const startSec = cursorFrames / fps;
    cursorFrames += core;
    const nextSec = cursorFrames / fps;
    // The outgoing window extends back over the overlap it declares; the
    // incoming neighbor keeps starting exactly at the boundary.
    const endSec = nextSec + ovFrames / fps;
    const durSec = exactWindowDuration(startSec, endSec);
    const from = {
      start: el.getAttribute("data-start") ?? "",
      duration: el.getAttribute("data-duration") ?? "",
    };
    const to = { start: String(startSec), duration: String(durSec) };
    let changed = from.start !== to.start || from.duration !== to.duration;
    if (changed) {
      el.setAttribute("data-start", to.start);
      el.setAttribute("data-duration", to.duration);
    }
    const rawTrack = el.getAttribute("data-track-index");
    let effectiveTrack = rawTrack;
    if (rawTrack !== null && prevOvFrames > 0 && prevTrack !== null && rawTrack === prevTrack) {
      effectiveTrack = prevTrack === "0" ? "1" : "0";
      el.setAttribute("data-track-index", effectiveTrack);
      from.track = rawTrack;
      to.track = effectiveTrack;
      changed = true;
    }
    if (changed) {
      adjusted.push({ id: el.id || el.getAttribute("data-hf-id") || null, from, to });
    }
    prevOvFrames = ovFrames;
    prevTrack = effectiveTrack;
  }

  return { html: document.toString(), adjusted, warning: null };
}

/**
 * V5-P2C §2.4: normalize the transitions payload — keyed by the INCOMING
 * clip id; unknown ids/kinds and non-finite durations are ignored, durations
 * are clamped to the canonical [200, 800] ms range.
 *
 * @param {unknown} transitions Raw payload array.
 * @returns {Map<string, { kind: string, durationMs: number }>}
 */
function normalizeTransitionsPayload(transitions) {
  /** @type {Map<string, { kind: string, durationMs: number }>} */
  const map = new Map();
  if (!Array.isArray(transitions)) return map;
  for (const t of transitions) {
    if (!t || typeof t.id !== "string" || !t.id) continue;
    const kind = typeof t.kind === "string" ? t.kind : "";
    const ms = Number(t.durationMs);
    if (!TRANSITION_TWEENS[kind] || !Number.isFinite(ms)) continue;
    map.set(t.id, {
      kind,
      durationMs: Math.min(800, Math.max(200, Math.round(ms))),
    });
  }
  return map;
}

/**
 * V4-04C §2.3 (V5-P2C §2.4): rewrite the composition timeline from editor
 * scenes + boundary transitions.
 *
 * Transition semantics: the OUTGOING clip's window is EXTENDED by the overlap
 * frames past the shared boundary; the INCOMING clip starts intact at k_{i+1}
 * and the root data-duration stays the cumulative total — every frame tick is
 * covered by exactly one clip, except exactly two inside a declared overlap.
 * Both sides get their self-describing attribute (`data-transition-out` on A,
 * `data-transition-in` on B) and the materialization block is regenerated.
 * Stale transition attributes are stripped first so removal converges
 * byte-exactly to the clean apply.
 *
 * @param {string} html Composition HTML.
 * @param {Array<{id: string, durationFrames: number}>} scenes Ordered scenes.
 * @param {number} fps Timeline fps (default 30).
 * @param {Array<{id: string, kind: string, durationMs: number}>} [transitions]
 *        Boundary transitions keyed by incoming scene id.
 * @returns {{ html: string, applied: number, removed: string[] }}
 */
export function applyTimelineRestructure(html, scenes, fps = 30, transitions = [], replaceScene = null) {
  if (!Array.isArray(scenes) || scenes.length === 0) {
    throw Object.assign(new Error("scenes must be a non-empty array"), { status: 400 });
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    throw Object.assign(new Error("fps must be a positive number"), { status: 400 });
  }

  // V5-P4B (S19 §2.1): optional scene content replacement. The fragment is
  // probed for structural violations BEFORE any mutation — scenes are owned
  // by the timeline (B2 invariant) and scripts never enter through this
  // channel (animations ride the data-anim-* attribute channel instead).
  let replacedId = null;
  if (replaceScene !== null && replaceScene !== undefined) {
    if (
      !replaceScene ||
      typeof replaceScene !== "object" ||
      typeof replaceScene.id !== "string" ||
      replaceScene.id.length === 0
    ) {
      throw Object.assign(new Error("replace_scene_html must be {id, html}"), { status: 400 });
    }
    assertReplaceableFragment(replaceScene.html);
    replacedId = replaceScene.id;
  }

  const { document } = parseHTML(html);
  const root = document.querySelector('[data-composition-id]');
  // V5-P0C: only clips owned by THE composition root are scene clips —
  // nested composition internals keep their own timeline.
  const allClips = Array.from(document.querySelectorAll(".clip")).filter((el) => {
    const owner = el.closest("[data-composition-id]");
    return owner === null || owner === root;
  });

  const keepIds = new Set(scenes.map((s) => String(s.id)));
  const removed = [];
  for (const clip of allClips) {
    const id = clip.id || clip.getAttribute("data-hf-id");
    if (id && !keepIds.has(id)) {
      removed.push(id);
      clip.remove();
    }
  }

  // V5-P0C §2.1: quantize to the frame grid (integer boundaries) and
  // serialize with float-exact contiguity — the runtime must never see
  // two windows covering the same frame tick outside a declared overlap (B2).
  const entries = [];
  for (const scene of scenes) {
    const el = document.getElementById(String(scene.id));
    if (!el) continue; // scene not present in the composition — skip
    const frames = Number(scene.durationFrames);
    if (!Number.isFinite(frames) || frames <= 0) {
      throw Object.assign(new Error(`scene ${scene.id} has invalid durationFrames`), { status: 400 });
    }
    entries.push({ el, frames: Math.round(frames) });
  }

  // V5-P4B (S19 §2.1): swap the target scene's CONTENT — the clip element
  // itself (id, window attrs, track index, transition attrs) stays untouched,
  // so timing survives by construction, not by LLM discipline.
  if (replacedId !== null) {
    const entry = entries.find((e) => String(e.el.id) === replacedId);
    if (!entry) {
      throw Object.assign(new Error(`scene ${replacedId} not found`), { status: 404 });
    }
    entry.el.innerHTML = replaceScene.html;
  }

  // V5-P2C: stale attributes first — deterministic convergence when a
  // transition is later removed (byte-equal to a clean apply).
  for (const { el } of entries) {
    el.removeAttribute("data-transition-out");
    el.removeAttribute("data-transition-in");
  }
  const transMap = normalizeTransitionsPayload(transitions);

  let cursorFrames = 0;
  let applied = 0;
  let prevExtendFrames = 0;
  let currentTrack = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const { el, frames } = entries[i];
    const startSec = cursorFrames / fps;
    cursorFrames += frames;
    const nextSec = cursorFrames / fps;

    // A/B roll across transition overlaps so CLI `overlapping_clips_same_track`
    // never rejects valid transition overlaps on the same track.
    const track = i === 0 ? 0 : (prevExtendFrames > 0 ? (currentTrack === 0 ? 1 : 0) : 0);
    if (el.hasAttribute("data-track-index")) {
      el.setAttribute("data-track-index", String(track));
    }
    currentTrack = track;

    // Overlap of the boundary AFTER this clip (declared by its incoming
    // neighbor), clamped to the frames actually available on both sides.
    let extendFrames = 0;
    const nextEntry = entries[i + 1];
    if (nextEntry) {
      const tr = transMap.get(String(nextEntry.el.id));
      if (tr) {
        extendFrames = Math.min(
          Math.round((tr.durationMs / 1000) * fps),
          frames,
          nextEntry.frames,
        );
        const effectiveDurationMs = (extendFrames / fps) * 1000;
        el.setAttribute("data-transition-out", `${tr.kind}@${effectiveDurationMs}`);
        nextEntry.el.setAttribute("data-transition-in", `${tr.kind}@${effectiveDurationMs}`);
      }
    }

    const endSec = (cursorFrames + extendFrames) / fps;
    el.setAttribute("data-start", String(startSec));
    el.setAttribute("data-duration", String(exactWindowDuration(startSec, endSec)));
    applied += 1;
    prevExtendFrames = extendFrames;
  }
  // The overlap lives INSIDE the total: root duration unchanged.
  const totalSec = cursorFrames / fps;

  if (root && entries.length > 0) {
    root.setAttribute("data-duration", String(totalSec));
  }

  // V5-P2C §2.5: materialize the GSAP crossfade tweens in the persisted HTML
  // (single static block; zero specs → block stripped).
  let outHtml = upsertTransitionBlock(
    document.toString(),
    collectTransitionSpecs(document),
  );

  // V5-P4B (S19 §2.1): after a content swap, refresh the animation block so
  // the fragment's data-anim-* specs ride the same materialized channel as
  // inspector presets (V5-P1D). Without a swap the output is byte-identical
  // to the pre-P4B endpoint.
  if (replacedId !== null) {
    outHtml = upsertAnimBlock(outHtml, collectAnimSpecs(document));
    // Task 6: o fragmento pode transportar um canvas data-three-* — refresca o
    // bloco three pela mesma via estática (specs derivadas do DOM pós-swap).
    outHtml = upsertThreeBlock(outHtml, collectThreeSpecs(document));
  }

  return { html: outHtml, applied, removed, replaced: replacedId };
}

/** Cap for a replace_scene_html fragment (defense in depth against abuse). */
export const SCENE_FRAGMENT_MAX_CHARS = 200_000;

/**
 * V5-P4B (S19 §2.1): structural probe of a scene-content fragment BEFORE any
 * mutation. Forbidden: <script> of any kind, .clip elements (scene structure
 * belongs to the timeline payload — B2 invariant) and nested composition
 * roots. Empty/oversized fragments are rejected as well.
 */
function assertReplaceableFragment(fragment) {
  if (typeof fragment !== "string" || fragment.trim().length === 0) {
    throw Object.assign(new Error("replace_scene_html.html must be a non-empty string"), { status: 400 });
  }
  if (fragment.length > SCENE_FRAGMENT_MAX_CHARS) {
    throw Object.assign(
      new Error(`replace_scene_html.html exceeds ${SCENE_FRAGMENT_MAX_CHARS} chars`),
      { status: 400 },
    );
  }
  const { document } = parseHTML(`<body>${fragment}</body>`);
  if (document.querySelector("script")) {
    throw Object.assign(new Error("scene fragment must not contain script elements"), { status: 400 });
  }
  if (document.querySelector(".clip")) {
    throw Object.assign(new Error("scene fragment must not contain clip elements"), { status: 400 });
  }
  if (document.querySelector("[data-composition-id]")) {
    throw Object.assign(new Error("scene fragment must not contain a composition root"), { status: 400 });
  }
}
