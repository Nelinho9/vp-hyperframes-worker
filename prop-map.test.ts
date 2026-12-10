// @vitest-environment node
/**
 * prop-map.test.ts — V5-P0B (AD-1) + V5-P1A (§6.1): tabela canónica de props
 * → geometria/CSS/atributos
 *
 * Espelho OBRIGATÓRIO de visttapro/src/video/v4/propMap.ts (repos separados
 * não partilham import): a string canónica abaixo é IDÊNTICA à do teste
 * frontend (src/video/v4/__tests__/propMap.test.ts) e qualquer deriva quebra
 * o CI num dos lados.
 *
 * Doc: docs/video-engine/V5_P0B_GEOMETRIA_TRANSFORM.md §2.2,
 *      docs/video-engine/V5_P1A_MODELO_PROPS.md §2.2
 */
import { describe, expect, it } from 'vitest';
import {
  PROP_MAP,
  PROP_MAP_CANONICAL_JSON,
  GEOM_CONSUMPTION,
  consumptionFor,
  computeGeomDelta,
  UI_ONLY_PROPS,
} from './prop-map.js';
import { applyPatchesLinkedom } from './patch-engine.js';

/** String-canónica do contrato — IDÊNTICA à copia no frontend. */
const CANONICAL_JSON =
  '{"font":{"output":"font-family","kind":"decl","unit":""},"size":{"output":"font-size","kind":"decl","unit":"px"},"weight":{"output":"font-weight","kind":"decl","unit":""},"color":{"output":"color","kind":"decl","unit":""},"opacity":{"output":"opacity","kind":"decl","unit":""},"x":{"output":"--el-x","kind":"geom","unit":"px"},"y":{"output":"--el-y","kind":"geom","unit":"px"},"width":{"output":"--el-w","kind":"geom","unit":"px"},"height":{"output":"--el-h","kind":"geom","unit":"px"},"rotation":{"output":"--el-rotate","kind":"geom","unit":"deg"},"align":{"output":"text-align","kind":"decl","unit":""},"letterSpacing":{"output":"letter-spacing","kind":"decl","unit":"px"},"lineHeight":{"output":"line-height","kind":"decl","unit":""},"z":{"output":"z-index","kind":"decl","unit":""},"fit":{"output":"object-fit","kind":"decl","unit":""},"radius":{"output":"border-radius","kind":"decl","unit":"px"},"borderWidth":{"output":"border-width","kind":"decl","unit":"px"},"borderColor":{"output":"border-color","kind":"decl","unit":""},"animIn":{"output":"data-anim-in","kind":"attr","unit":""},"animOut":{"output":"data-anim-out","kind":"attr","unit":""},"animDurMs":{"output":"data-anim-dur-ms","kind":"attr","unit":""},"animDelayMs":{"output":"data-anim-delay-ms","kind":"attr","unit":""},"volume":{"output":"data-volume","kind":"attr","unit":""},"muted":{"output":"data-muted","kind":"attr","unit":""},"fadeIn":{"output":"data-fade-in","kind":"attr","unit":""},"fadeOut":{"output":"data-fade-out","kind":"attr","unit":""},"keyframes":{"output":"data-kf","kind":"attr","unit":""},"chart":{"output":"data-vp-chart","kind":"attr","unit":""},"start":{"output":"data-start","kind":"attr","unit":""},"duration":{"output":"data-duration","kind":"attr","unit":""},"mediaStart":{"output":"data-media-start","kind":"attr","unit":""},"mediaOffset":{"output":"data-media-offset","kind":"attr","unit":""},"threePreset":{"output":"data-three-preset","kind":"attr","unit":""},"threeCount":{"output":"data-three-count","kind":"attr","unit":""},"threeSpeed":{"output":"data-three-speed","kind":"attr","unit":""},"threeScale":{"output":"data-three-scale","kind":"attr","unit":""},"threeColors":{"output":"data-three-colors","kind":"attr","unit":""}}';

describe('PROP_MAP — contrato partilhado V5-P0B (espelho do worker)', () => {
  it('coincide byte-a-byte com o contrato cross-repo', () => {
    expect(PROP_MAP_CANONICAL_JSON).toBe(CANONICAL_JSON);
    expect(JSON.stringify(PROP_MAP)).toBe(CANONICAL_JSON);
  });

  it('nunca mapeia geometria para propriedades de layout do runtime', () => {
    for (const entry of Object.values(PROP_MAP)) {
      expect(['left', 'top', 'right', 'bottom']).not.toContain(entry.output);
    }
    for (const key of ['x', 'y', 'width', 'height', 'rotation']) {
      expect(PROP_MAP[key].kind).toBe('geom');
      expect(PROP_MAP[key].output.startsWith('--el-')).toBe(true);
      expect(PROP_MAP[key].unit).not.toBe('');
    }
  });

  it('consumo geom usa individual transforms / vars auto-contidos', () => {
    expect(GEOM_CONSUMPTION.x).toBe('margin-left: calc(var(--el-margin-x, 0px) + var(--el-x, 0px))');
    expect(consumptionFor('y')).toBe('margin-top: calc(var(--el-margin-y, 0px) + var(--el-y, 0px))');
    expect(consumptionFor('width')).toBe('width: var(--el-w)');
    expect(consumptionFor('height')).toBe('height: var(--el-h)');
    expect(consumptionFor('rotation')).toBe('rotate: var(--el-rotate, 0deg)');
    expect(consumptionFor('color')).toBeNull();
    expect(consumptionFor('desconhecida')).toBeNull();
  });

  it('computeGeomDelta converte posição absoluta desejada em delta de translate', () => {
    expect(computeGeomDelta(340, 100)).toBe(-240);
    expect(computeGeomDelta(0, 100)).toBe(100);
    expect(computeGeomDelta(120, 120)).toBe(0);
  });
});

describe('PROP_MAP — extensão V5-P1A (espelho do worker)', () => {
  it('mapeia os novos decl props para CSS com unidades corretas', () => {
    expect(PROP_MAP.align).toEqual({ output: 'text-align', kind: 'decl', unit: '' });
    expect(PROP_MAP.letterSpacing).toEqual({ output: 'letter-spacing', kind: 'decl', unit: 'px' });
    expect(PROP_MAP.lineHeight).toEqual({ output: 'line-height', kind: 'decl', unit: '' });
    expect(PROP_MAP.z).toEqual({ output: 'z-index', kind: 'decl', unit: '' });
    expect(PROP_MAP.fit).toEqual({ output: 'object-fit', kind: 'decl', unit: '' });
    expect(PROP_MAP.radius).toEqual({ output: 'border-radius', kind: 'decl', unit: 'px' });
    expect(PROP_MAP.borderWidth).toEqual({ output: 'border-width', kind: 'decl', unit: 'px' });
    expect(PROP_MAP.borderColor).toEqual({ output: 'border-color', kind: 'decl', unit: '' });
  });

  it('transporta animação como atributos data-anim-* (nunca estilo)', () => {
    for (const [key, output] of [
      ['animIn', 'data-anim-in'],
      ['animOut', 'data-anim-out'],
      ['animDurMs', 'data-anim-dur-ms'],
      ['animDelayMs', 'data-anim-delay-ms'],
    ] as const) {
      expect(PROP_MAP[key]).toEqual({ output, kind: 'attr', unit: '' });
      expect(consumptionFor(key)).toBeNull();
    }
  });

  it('UI_ONLY_PROPS lista as flags sem efeito render (aceitação P1 #4)', () => {
    for (const prop of ['autoAspect', 'ducking', 'trimStart', 'trimEnd', 'speed']) {
      expect(UI_ONLY_PROPS.has(prop)).toBe(true);
      expect(PROP_MAP[prop]).toBeUndefined();
    }
    expect(UI_ONLY_PROPS.has('opacity')).toBe(false);
  });

  it('V5-P5C §10.3: volume/muted/fades são canal attr REAL (saíram de UI_ONLY)', () => {
    const expected: Array<[string, string]> = [
      ['volume', 'data-volume'],
      ['muted', 'data-muted'],
      ['fadeIn', 'data-fade-in'],
      ['fadeOut', 'data-fade-out'],
    ];
    for (const [key, output] of expected) {
      expect(PROP_MAP[key]).toEqual({ output, kind: 'attr', unit: '' });
      expect(UI_ONLY_PROPS.has(key)).toBe(false);
    }
    expect(UI_ONLY_PROPS.has('ducking')).toBe(true);
  });

  it('V5-P8B §2.1: keyframes é canal attr REAL (S30)', () => {
    expect(PROP_MAP.keyframes).toEqual({ output: 'data-kf', kind: 'attr', unit: '' });
  });
});

// ─── E04: timing de clips no canal attr (data-start/duration/media-start) ────

describe('E04 — clip timing no motor de patches do worker', () => {
  const HTML = `<div data-composition-id="main"><div id="s1" class="clip" data-start="0" data-duration="4"></div><audio id="vo1" src="a.wav" data-start="0.5" data-duration="2" data-media-start="0.25"></audio></div>`;

  it('a tabela mapeia os três atributos como kind attr', () => {
    expect(PROP_MAP.start).toEqual({ output: 'data-start', kind: 'attr', unit: '' });
    expect(PROP_MAP.duration).toEqual({ output: 'data-duration', kind: 'attr', unit: '' });
    expect(PROP_MAP.mediaStart).toEqual({ output: 'data-media-start', kind: 'attr', unit: '' });
    expect(PROP_MAP.mediaOffset).toEqual({ output: 'data-media-offset', kind: 'attr', unit: '' });
  });

  it('applyPatchesLinkedom escreve e é idempotente (trim-in move/duração/source)', () => {
    const patches = [
      { selector: '#vo1', property: 'start', value: '1.5' },
      { selector: '#vo1', property: 'duration', value: '1' },
      { selector: '#vo1', property: 'mediaStart', value: '0.5' },
      { selector: '#vo1', property: 'mediaOffset', value: '0.5' },
    ];
    const { html } = applyPatchesLinkedom(HTML, patches);
    expect(html).toContain('data-start="1.5"');
    expect(html).toContain('data-duration="1"');
    expect(html).toContain('data-media-start="0.5"');
    expect(html).toContain('data-media-offset="0.5"');
    // A cena não foi tocada.
    expect(html).toContain('id="s1" class="clip" data-start="0" data-duration="4"');
    const twice = applyPatchesLinkedom(html, patches).html;
    expect(twice).toBe(html);
  });
});
