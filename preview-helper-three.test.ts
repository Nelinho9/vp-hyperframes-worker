// @vitest-environment node
/**
 * preview-helper-three.test.ts — Task 7 (Video Motion & three.js, Fase 2e):
 * o preview helper embute THREE_APPLY_SOURCE (espelho de ANIM_APPLY_SOURCE) e
 * invoca __vpApplyThree explicitamente (boot após bind da timeline + hot-swap),
 * tolera o canvas data-three-* como cena passiva (sem edição inline) e declara
 * elementType '3d' no envelope select. Seek-accurate: o proxy-tween vive na
 * timeline JÁ registada (no-clobber), pelo que o scrub da timeline move a cena.
 */
import { describe, expect, it } from "vitest";
import { PREVIEW_HELPER_SCRIPT } from "./preview-helper.js";
import { THREE_APPLY_SOURCE, THREE_APPLY_FN_NAME } from "./three-presets.js";
import { deriveElements } from "./elements-registry.js";

describe("PREVIEW_HELPER_SCRIPT x three (Task 7)", () => {
  it("embute a fonte aplicadora three (espelho de ANIM_APPLY_SOURCE)", () => {
    expect(PREVIEW_HELPER_SCRIPT).toContain(THREE_APPLY_SOURCE);
    expect(PREVIEW_HELPER_SCRIPT).toContain("function __vpApplyThree()");
  });

  it("invoca __vpApplyThree explicitamente (boot + hot-swap), nunca via innerHTML", () => {
    // boot (após a timeline bindar) + re-materialização no recetor patch
    const calls = PREVIEW_HELPER_SCRIPT.split(`${THREE_APPLY_FN_NAME}()`).length - 1;
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("o boot three espera o DOMContentLoaded (runtime binda a timeline primeiro)", () => {
    expect(PREVIEW_HELPER_SCRIPT).toContain("DOMContentLoaded");
    expect(PREVIEW_HELPER_SCRIPT).toContain("__vpApplyThree");
  });

  it("hot-swap: re-materializa SÓ quando o conjunto de canvases 3D muda (insert/remove)", () => {
    // Gatilho estrutural (threeCanvasKey antes/depois) — node-ops noutros
    // elementos não recriam o renderer (contexto WebGL saudável em browser real).
    expect(PREVIEW_HELPER_SCRIPT).toContain("threeCanvasKey");
    expect(PREVIEW_HELPER_SCRIPT).toContain("threeKeyBefore");
    expect(PREVIEW_HELPER_SCRIPT).toContain("threeCanvasKey() !== threeKeyBefore");
    // Filtro CANVAS consistente com isThreeSceneEl (Minor 4): um não-canvas com
    // data-three-preset não dispara re-aplicação.
    expect(PREVIEW_HELPER_SCRIPT).toContain("querySelectorAll('canvas[data-three-preset]')");
  });

  it("canvas data-three-* é cena passiva: sem edição inline (dblclick) e elementType 3d", () => {
    expect(PREVIEW_HELPER_SCRIPT).toContain("isThreeSceneEl");
    expect(PREVIEW_HELPER_SCRIPT).toContain("data-three-");
    expect(PREVIEW_HELPER_SCRIPT).toContain("elementType");
    expect(PREVIEW_HELPER_SCRIPT).toContain("'3d'");
  });

  it("usa o THREE vendored da composição (global THREE), nunca import/dep da app", () => {
    // O aplicador guarda em typeof THREE === 'undefined' — o global é o bundle
    // data-URI vendored (0.160.0) injetado no head da composição servida.
    expect(PREVIEW_HELPER_SCRIPT).toContain("typeof THREE === 'undefined'");
    expect(PREVIEW_HELPER_SCRIPT).not.toContain("from 'three'");
    expect(PREVIEW_HELPER_SCRIPT).not.toContain('require("three")');
  });
});

describe("elements-registry: canvas data-three-* é tipo passivo 3d", () => {
  const HTML = `<!doctype html><html><head><title>t</title></head><body>
<div id="main" data-composition-id="main" data-start="0" data-duration="5" data-width="1080" data-height="1920">
  <div id="scene-1" class="clip" data-start="0" data-duration="5" data-track-index="0">
    <canvas id="scene-1-canvas-1" data-three-preset="particleField" data-start="0" data-duration="5" width="1080" height="1920"></canvas>
    <h1 id="text-headline-1">Olá</h1>
  </div>
</div></body></html>`;

  it("canvas com data-three-preset resolve para type 3d (não text)", () => {
    const reg = deriveElements(HTML);
    const canvas = reg.elements.find((e) => e.id === "scene-1-canvas-1");
    expect(canvas).toBeTruthy();
    expect(canvas.type).toBe("3d");
    expect(canvas.typeProvenance).toBe("three");
  });

  it("cena 3D é passiva: sem duplicar/remover/editar como texto", () => {
    const reg = deriveElements(HTML);
    const canvas = reg.elements.find((e) => e.id === "scene-1-canvas-1");
    expect(canvas.capabilities.duplicable).toBe(false);
    expect(canvas.capabilities.removable).toBe(false);
    expect(canvas.capabilities.editableAsText).toBe(false);
  });

  it("canvas SEM data-three-* mantém o fallback legacy (não é 3d)", () => {
    const plain = HTML.replace(' data-three-preset="particleField"', "");
    const reg = deriveElements(plain);
    const canvas = reg.elements.find((e) => e.id === "scene-1-canvas-1");
    expect(canvas.type).not.toBe("3d");
  });
});
