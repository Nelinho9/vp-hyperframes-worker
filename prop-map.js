/**
 * prop-map — V5-P0B (AD-1) + V5-P1A (§6.1): tabela canónica de props do
 * inspector → CSS/atributos/geometria
 *
 * Espelho OBRIGATÓRIO de `visttapro/src/video/v4/propMap.ts` (repos separados
 * não partilham import; a paridade é garantida por PROP_MAP_CANONICAL_JSON,
 * testada byte-a-byte nos dois repos).
 *
 * Regra AD-1: a geometria do editor NUNCA escreve left/top/right/bottom em
 * elementos geridos pelo runtime. Escreve CSS custom properties (`--el-*`)
 * consumidas no próprio elemento por individual transforms / layout vars.
 *
 * V5-P1A: kind 'attr' transporta as props de animação como atributos
 * `data-anim-*` (materialização visual é S09) e UI_ONLY_PROPS lista as flags
 * sem efeito render que os motores FILTRAM (aceitação P1 #4).
 *
 * Doc: docs/video-engine/V5_P0B_GEOMETRIA_TRANSFORM.md §2,
 *      docs/video-engine/V5_P1A_MODELO_PROPS.md §2.2
 */

/** @type {Record<string, {output: string, kind: 'decl'|'geom'|'attr', unit: string}>} */
export const PROP_MAP = {
  font: { output: "font-family", kind: "decl", unit: "" },
  size: { output: "font-size", kind: "decl", unit: "px" },
  weight: { output: "font-weight", kind: "decl", unit: "" },
  color: { output: "color", kind: "decl", unit: "" },
  opacity: { output: "opacity", kind: "decl", unit: "" },
  x: { output: "--el-x", kind: "geom", unit: "px" },
  y: { output: "--el-y", kind: "geom", unit: "px" },
  width: { output: "--el-w", kind: "geom", unit: "px" },
  height: { output: "--el-h", kind: "geom", unit: "px" },
  rotation: { output: "--el-rotate", kind: "geom", unit: "deg" },
  align: { output: "text-align", kind: "decl", unit: "" },
  letterSpacing: { output: "letter-spacing", kind: "decl", unit: "px" },
  lineHeight: { output: "line-height", kind: "decl", unit: "" },
  z: { output: "z-index", kind: "decl", unit: "" },
  fit: { output: "object-fit", kind: "decl", unit: "" },
  radius: { output: "border-radius", kind: "decl", unit: "px" },
  borderWidth: { output: "border-width", kind: "decl", unit: "px" },
  borderColor: { output: "border-color", kind: "decl", unit: "" },
  animIn: { output: "data-anim-in", kind: "attr", unit: "" },
  animOut: { output: "data-anim-out", kind: "attr", unit: "" },
  animDurMs: { output: "data-anim-dur-ms", kind: "attr", unit: "" },
  animDelayMs: { output: "data-anim-delay-ms", kind: "attr", unit: "" },
  // V5-P5C (§10.3): áudio funcional — materialização em tweens é o bloco
  // __vp-audio-materialized__ (P5B/S23).
  volume: { output: "data-volume", kind: "attr", unit: "" },
  muted: { output: "data-muted", kind: "attr", unit: "" },
  fadeIn: { output: "data-fade-in", kind: "attr", unit: "" },
  fadeOut: { output: "data-fade-out", kind: "attr", unit: "" },
  keyframes: { output: "data-kf", kind: "attr", unit: "" },
  // E06: gráfico declarativo (JSON completo num só atributo) — materialização
  // estática __vp-chart-materialized__; um único alvo #id, duplicate-safe.
  chart: { output: "data-vp-chart", kind: "attr", unit: "" },
  // E04: timing de clips — atributos consumidos pelo runtime 0.7.109
  // (data-media-start = playback offset/trim point; docs bundled).
  start: { output: "data-start", kind: "attr", unit: "" },
  duration: { output: "data-duration", kind: "attr", unit: "" },
  mediaStart: { output: "data-media-start", kind: "attr", unit: "" },
  mediaOffset: { output: "data-media-offset", kind: "attr", unit: "" },
  // Video Motion & three.js (Task 6): transporte declarativo dos presets 3D
  // curados — materialização seek-safe __vp-three-materialized__ (three-presets).
  threePreset: { output: "data-three-preset", kind: "attr", unit: "" },
  threeCount: { output: "data-three-count", kind: "attr", unit: "" },
  threeSpeed: { output: "data-three-speed", kind: "attr", unit: "" },
  threeScale: { output: "data-three-scale", kind: "attr", unit: "" },
  threeColors: { output: "data-three-colors", kind: "attr", unit: "" },
};

/** Serialização canónica — espelhada num teste do frontend (paridade CI). */
export const PROP_MAP_CANONICAL_JSON = JSON.stringify(PROP_MAP);

/**
 * V5-P1A (aceitação P1 #4) / V5-P5C: flags sem efeito render que os motores
 * FILTRAM. Áudio (volume/muted/fades) saiu daqui na P5C (canal attr real);
 * `ducking` fino permanece UI-only até P8.
 * @type {ReadonlySet<string>}
 */
export const UI_ONLY_PROPS = new Set([
  "autoAspect",
  "ducking",
  "trimStart",
  "trimEnd",
  "speed",
]);

/** Declarações de consumo, por prop de geometria (x/y usam margens de layout independentes do GSAP). */
export const GEOM_CONSUMPTION = {
  x: "margin-left: calc(var(--el-margin-x, 0px) + var(--el-x, 0px))",
  y: "margin-top: calc(var(--el-margin-y, 0px) + var(--el-y, 0px))",
  width: "width: var(--el-w)",
  height: "height: var(--el-h)",
  rotation: "rotate: var(--el-rotate, 0deg)",
};

/**
 * Declaração de consumo que deve acompanhar a escrita da var de uma prop de
 * geometria (ou `null` para props decl/desconhecidas).
 * @param {string} property
 * @returns {string | null}
 */
export function consumptionFor(property) {
  return Object.prototype.hasOwnProperty.call(GEOM_CONSUMPTION, property)
    ? GEOM_CONSUMPTION[property]
    : null;
}

/**
 * Converte a posição absoluta desejada num delta de translate relativamente ao
 * baseline authored (rect no helper; `left/top` inline no worker).
 * @param {number} baseline
 * @param {number} desired
 * @returns {number}
 */
export function computeGeomDelta(baseline, desired) {
  return desired - baseline;
}
