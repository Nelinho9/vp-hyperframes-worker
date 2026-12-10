// @vitest-environment node
/**
 * three-presets.test.ts — Video Motion & three.js (Task 6): tabela canónica de
 * presets 3D/partículas + bloco materializado seek-safe no HTML persistido.
 *
 * Cobre (espelho do padrão anim-presets.test.ts):
 * 1. String canónica da tabela (paridade byte-a-byte com o espelho do app) +
 *    digest sha256 da fonte aplicadora (paridade byte-exata cross-repo).
 * 2. Fonte aplicadora (`THREE_APPLY_SOURCE`) executada em sandbox vm com
 *    linkedom + gsap/THREE mockados: proxy-tween ADICIONADO à timeline
 *    existente (no-clobber), seek → renderAt(t) → renderer.render, kill
 *    determinístico dos próprios tweens anteriores, no-op sem gsap/THREE.
 * 3. collectThreeSpecs / upsertThreeBlock: specs derivadas do DOM, bloco único,
 *    idempotência, remoção quando não há specs.
 */
import { describe, expect, it } from 'vitest';
import { parseHTML } from 'linkedom';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import {
  THREE_PRESETS,
  THREE_PRESETS_CANONICAL_JSON,
  THREE_APPLY_SOURCE,
  THREE_APPLY_FN_NAME,
  THREE_BLOCK_ID,
  THREE_MAX_PARTICLES,
  collectThreeSpecs,
  buildThreeBlock,
  upsertThreeBlock,
} from './three-presets.js';
import { materializeThreeBlock } from './composition-sanitizer.js';
import { normalizeClipWindows } from './patch-engine.js';

const require = createRequire(import.meta.url);

/** String canónica — hardcode idêntico ao teste do app (paridade CI). */
const EXPECTED_CANONICAL =
  '{"particleField":{"kind":"points","count":1200,"size":4,"speed":0.32,"scale":1,"colors":["#7fc4ff","#ffd9a8"],"background":"#05060a"},"logoReveal3D":{"kind":"logo","speed":0.85,"scale":1,"colors":["#dfe6f2","#8fb7ff"],"background":"#05060a"},"productPedestal":{"kind":"pedestal","speed":0.6,"scale":1,"colors":["#cfd8e6","#8fb7ff"],"background":"#0a0c12"},"gradientBlob":{"kind":"blob","speed":0.4,"scale":1,"colors":["#6fa8ff","#ff8fc4"],"background":"#05060a"}}';

/** sha256 da fonte aplicadora — idêntico ao teste do app (paridade byte-exata). */
const EXPECTED_APPLY_SHA256 = '04bad80ca96b06ee03dbad933ad622d4d17312a4ef170d0f90881d21053eec89';

describe('THREE_PRESETS — tabela canónica (Task 6)', () => {
  it('serialização idêntica nos DOIS repos', () => {
    expect(THREE_PRESETS_CANONICAL_JSON).toBe(EXPECTED_CANONICAL);
    expect(JSON.stringify(THREE_PRESETS)).toBe(EXPECTED_CANONICAL);
  });

  it('catálogo curado cobre exatamente os quatro presets', () => {
    expect(Object.keys(THREE_PRESETS)).toEqual([
      'particleField', 'logoReveal3D', 'productPedestal', 'gradientBlob',
    ]);
    expect(THREE_MAX_PARTICLES).toBeLessThanOrEqual(2000);
    expect(THREE_PRESETS.particleField.count).toBeLessThanOrEqual(THREE_MAX_PARTICLES);
    for (const preset of Object.values(THREE_PRESETS)) {
      expect(typeof preset.speed).toBe('number');
      expect(typeof preset.scale).toBe('number');
      expect(Array.isArray(preset.colors)).toBe(true);
      expect(typeof preset.background).toBe('string');
    }
  });

  it('fonte aplicadora embute a tabela e os marcadores de contrato', () => {
    expect(THREE_APPLY_SOURCE.startsWith('function __vpApplyThree')).toBe(true);
    expect(THREE_APPLY_FN_NAME).toBe('__vpApplyThree');
    expect(THREE_BLOCK_ID).toBe('__vp-three-materialized__');
    expect(THREE_APPLY_SOURCE).toContain('[data-three-');
    expect(THREE_APPLY_SOURCE).toContain('renderer.render');
    expect(THREE_APPLY_SOURCE).toContain('__vpThreeApplied');
    expect(THREE_APPLY_SOURCE).toContain('[data-start]');
    expect(THREE_APPLY_SOURCE).toContain('preserveDrawingBuffer');
    expect(THREE_APPLY_SOURCE).toContain('__timelines');
    expect(THREE_APPLY_SOURCE).not.toContain('Math.random');
    expect(THREE_APPLY_SOURCE).not.toContain('Date.now');
    expect(THREE_APPLY_SOURCE).not.toContain('requestAnimationFrame');
    expect(THREE_APPLY_SOURCE).not.toContain('setAnimationLoop');
    expect(() => new vm.Script(THREE_APPLY_SOURCE)).not.toThrow();
  });

  it('fonte aplicadora é byte-exata entre repos (digest sha256)', () => {
    const digest = createHash('sha256').update(THREE_APPLY_SOURCE, 'utf8').digest('hex');
    expect(digest).toBe(EXPECTED_APPLY_SHA256);
  });
});

// ─── Mocks: gsap (com seek de proxy) + THREE (auto-vivify) ───────────────────

interface MockTween {
  vars: Record<string, unknown>;
  targets: () => unknown[];
  pos: number;
  killed: boolean;
  kill(): void;
}

interface MockTimeline {
  calls: Array<{ m: string; target: unknown; to?: Record<string, unknown>; pos?: number }>;
  children: MockTween[];
  times: number[];
  paused?: boolean;
  time(v?: number): number;
  to(target: unknown, to: Record<string, unknown>, pos: number): MockTween;
  fromTo(target: unknown, from: unknown, to: Record<string, unknown>, pos: number): MockTween;
  getChildren(): MockTween[];
}

function makeMockGsap() {
  const timelines: MockTimeline[] = [];
  const gsap = {
    timeline(cfg: { paused?: boolean }) {
      const tl = {} as MockTimeline;
      tl.calls = [];
      tl.children = [];
      tl.times = [];
      tl.paused = cfg?.paused;
      let cur = 0;
      tl.time = (v?: number) => {
        if (v !== undefined) {
          cur = v;
          tl.times.push(v);
          // Simula o seek do runtime: cada proxy-tween vivo mapeia o tempo
          // global para t local e dispara onUpdate (→ renderAt(t)).
          for (const ch of tl.children) {
            if (ch.killed) continue;
            const vars = ch.vars as { t?: number; duration?: number; onUpdate?: () => void };
            const target = ch.targets()[0] as { t?: number } | undefined;
            if (
              vars && typeof vars.onUpdate === 'function' &&
              typeof vars.t === 'number' && typeof vars.duration === 'number' &&
              target && typeof target.t === 'number'
            ) {
              target.t = Math.max(0, Math.min(vars.duration, v - ch.pos));
              vars.onUpdate();
            }
          }
        }
        return cur;
      };
      const track = (vars: Record<string, unknown>, target: unknown, pos: number): MockTween => {
        const tw: MockTween = { vars, targets: () => [target], pos, killed: false };
        tw.kill = () => { tw.killed = true; };
        return tw;
      };
      tl.to = (target, to, pos) => {
        tl.calls.push({ m: 'to', target, to, pos });
        const tw = track({ ...to }, target, pos);
        tl.children.push(tw);
        return tw;
      };
      tl.fromTo = (target, from, to, pos) => {
        tl.calls.push({ m: 'to', target, to, pos });
        const tw = track({ ...to, startAt: { ...(from as object) } }, target, pos);
        tl.children.push(tw);
        return tw;
      };
      tl.getChildren = () => tl.children.slice();
      timelines.push(tl);
      return tl as unknown as Record<string, unknown>;
    },
  };
  return { gsap, timelines };
}

function makeMockThree() {
  const constructed: Array<{ type: string; args: unknown[] }> = [];
  const renders: Array<{ scene: unknown; camera: unknown }> = [];
  function makeNode(type: string): Record<string, unknown> {
    const node: Record<string, unknown> = {
      __type: type,
      __disposed: false,
      rotation: { x: 0, y: 0, z: 0 },
      position: { x: 0, y: 0, z: 0, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } },
      scale: { x: 1, y: 1, z: 1, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } },
      r: 1, g: 1, b: 1,
      color: { r: 1, g: 1, b: 1, copy() { return this; }, lerp() { return this; }, set() { return this; } },
      add() {},
      traverse(fn: (n: unknown) => void) { fn(node); },
      setAttribute() {},
      getAttribute() { return { array: new Float32Array(0), count: 0 }; },
      dispose() { node.__disposed = true; },
      lookAt() {},
      setPixelRatio() {},
      setSize() {},
      render(scene: unknown, camera: unknown) { renders.push({ scene, camera }); },
      clone() { return makeNode(type); },
      copy() { return node; },
      lerp() { return node; },
      lerpColors() { return node; },
      getHex() { return 0xffffff; },
    };
    return node;
  }
  const THREE = new Proxy({} as Record<string, unknown>, {
    get(target, prop) {
      if (prop === 'AdditiveBlending') return 2;
      if (typeof prop !== 'string') return undefined;
      if (!(prop in target)) {
        target[prop] = function (...args: unknown[]) {
          constructed.push({ type: prop, args });
          return makeNode(prop);
        };
      }
      return target[prop];
    },
  });
  return { THREE, constructed, renders };
}

const FIXTURE = `<!doctype html>
<html><head><title>t</title></head>
<body>
<div id="main" data-composition-id="main" data-duration="15" data-width="1080" data-height="1920">
  <div id="sc1" class="clip" data-start="2" data-duration="6">
    <canvas id="gl-canvas" class="clip" data-start="2" data-duration="6" data-track-index="0"
            width="1080" height="1920" data-three-preset="particleField" data-three-count="900"></canvas>
  </div>
  <h1 id="text-headline-1">H</h1>
</div>
</body>
</html>`;

function runApply(html: string, opts: { withGsap?: boolean; withThree?: boolean; preTimeline?: boolean } = {}) {
  const { document } = parseHTML(html);
  const mock = makeMockGsap();
  const three = makeMockThree();
  const w: Record<string, unknown> = { __timelines: {} };
  let authored: MockTween | null = null;
  let pre: MockTimeline | null = null;
  if (opts.preTimeline) {
    pre = mock.gsap.timeline({ paused: true }) as unknown as MockTimeline;
    const headline = document.querySelector('#text-headline-1');
    authored = pre.to(headline, { opacity: 1, duration: 1, ease: 'power2.out' }, 0);
    w.__timelines = { main: pre };
  }
  const sandbox: Record<string, unknown> = { window: w, document, isFinite, parseFloat };
  if (opts.withGsap !== false) sandbox.gsap = mock.gsap;
  if (opts.withThree !== false) sandbox.THREE = three.THREE;
  vm.createContext(sandbox);
  vm.runInContext(THREE_APPLY_SOURCE, sandbox, { filename: 'vp-three-apply.js' });
  const applied = vm.runInContext('__vpApplyThree()', sandbox, { filename: 'vp-three-run.js' }) as unknown[];
  return { document, mock, three, w, applied, authored, pre, sandbox };
}

describe('__vpApplyThree — execução seek-safe (sandbox vm + gsap/THREE mock)', () => {
  it('fluxo completo: canvas data-three → proxy-tween na timeline "main" + render', () => {
    const { mock, three, w, applied } = runApply(FIXTURE);
    expect(applied.length).toBe(1);
    expect(mock.timelines.length).toBe(1);
    const tl = mock.timelines[0];
    expect(tl.paused).toBe(true);
    expect((w.__timelines as Record<string, unknown>).main).toBeTruthy();
    // Um proxy-tween posicionado na janela timed (start 2, dur 6).
    expect(tl.calls.length).toBe(1);
    const call = tl.calls[0];
    expect(call.m).toBe('to');
    expect(call.pos).toBe(2);
    expect(call.to).toMatchObject({ t: 6, duration: 6, ease: 'none' });
    expect(typeof call.to!.onUpdate).toBe('function');
    // renderAt(0) no setup + nudge da timeline → pelo menos um render.
    expect(three.renders.length).toBeGreaterThanOrEqual(1);
    // Renderer criado com preserveDrawingBuffer:true (captura de frame).
    const rendererCtor = three.constructed.find((c) => c.type === 'WebGLRenderer');
    expect(rendererCtor).toBeTruthy();
    expect((rendererCtor!.args[0] as Record<string, unknown>).preserveDrawingBuffer).toBe(true);
    expect((w.__vpThreeApplied as unknown[]).length).toBe(1);
  });

  it('NO-CLOBBER: timeline DOM existente é REUTILIZADA, tween authored sobrevive', () => {
    const { mock, w, applied, authored, pre } = runApply(FIXTURE, { preTimeline: true });
    expect(applied.length).toBe(1);
    // Nenhuma timeline nova foi criada — a aplicadora adicionou à existente.
    expect(mock.timelines.length).toBe(1);
    expect((w.__timelines as Record<string, unknown>).main).toBe(pre);
    // O tween DOM authored NÃO foi morto.
    expect(authored!.killed).toBe(false);
    // O proxy-tween foi ADICIONADO à mesma timeline (2 children agora).
    expect(pre!.children.length).toBe(2);
    const proxy = pre!.children.find((c) => typeof (c.vars as { t?: number }).t === 'number');
    expect(proxy).toBeTruthy();
    expect(proxy!.killed).toBe(false);
  });

  it('SEEK-SAFE: seek da timeline mapeia t local e dispara renderer.render', () => {
    const { mock, three, w } = runApply(FIXTURE, { preTimeline: true });
    const tl = (w.__timelines as Record<string, unknown>).main as unknown as MockTimeline;
    const proxy = tl.children.find((c) => typeof (c.vars as { t?: number }).t === 'number')!;
    const target = proxy.targets()[0] as { t: number };
    const before = three.renders.length;
    // Seek para o tempo global 5 → t local = 5 - start(2) = 3.
    tl.time(5);
    expect(target.t).toBeCloseTo(3, 5);
    expect(three.renders.length).toBeGreaterThan(before);
    // Seek de volta para 2 → t local 0 (determinístico, sem estado acumulado).
    const mid = three.renders.length;
    tl.time(2);
    expect(target.t).toBeCloseTo(0, 5);
    expect(three.renders.length).toBeGreaterThan(mid);
    // Clamp ao fim da janela: seek 20 → t local = dur(6).
    tl.time(20);
    expect(target.t).toBeCloseTo(6, 5);
  });

  it('re-execução mata os PRÓPRIOS tweens anteriores e dispose dos renderers', () => {
    const { document } = parseHTML(FIXTURE);
    const mock = makeMockGsap();
    const three = makeMockThree();
    const w: Record<string, unknown> = { __timelines: {} };
    const sandbox = { window: w, document, gsap: mock.gsap, THREE: three.THREE, isFinite, parseFloat };
    vm.createContext(sandbox);
    vm.runInContext(THREE_APPLY_SOURCE, sandbox, { filename: 'vp-three-apply.js' });
    const first = vm.runInContext('__vpApplyThree()', sandbox, { filename: 'r1.js' }) as Array<{ tween: MockTween; dispose: () => void }>;
    expect(first.length).toBe(1);
    const firstTween = first[0].tween;
    const rendererNode = three.constructed.find((c) => c.type === 'WebGLRenderer');
    expect(rendererNode).toBeTruthy();
    vm.runInContext('__vpApplyThree()', sandbox, { filename: 'r2.js' });
    // O tween da primeira execução foi morto; só o novo permanece vivo.
    expect(firstTween.killed).toBe(true);
    const alive = mock.timelines[0].children.filter((c) => !c.killed);
    expect(alive.length).toBe(1);
    expect(alive[0]).not.toBe(firstTween);
    expect((w.__vpThreeApplied as unknown[]).length).toBe(1);
  });

  it('sem gsap OU sem THREE global: no-op silencioso', () => {
    expect(runApply(FIXTURE, { withGsap: false }).applied).toEqual([]);
    expect(runApply(FIXTURE, { withThree: false }).applied).toEqual([]);
  });

  it('preset inválido / canvas sem id é ignorado', () => {
    const html = `<div id="m" data-composition-id="m" data-duration="4">
      <canvas id="gl-bad" data-three-preset="nope"></canvas>
      <canvas data-three-preset="particleField"></canvas>
    </div>`;
    expect(runApply(html).applied).toEqual([]);
  });

  it('cada preset do catálogo constrói cena + proxy-tween e renderiza sem erro', () => {
    for (const name of Object.keys(THREE_PRESETS)) {
      const html = `<div id="m" data-composition-id="m" data-duration="6" data-width="1080" data-height="1920">
        <canvas id="gl-x" class="clip" data-start="0" data-duration="6" width="1080" height="1920" data-three-preset="${name}"></canvas>
      </div>`;
      const { applied, three, mock } = runApply(html);
      expect(applied.length).toBe(1);
      expect(three.renders.length).toBeGreaterThanOrEqual(1);
      expect(mock.timelines[0].calls.length).toBe(1);
      expect(mock.timelines[0].calls[0].to).toMatchObject({ t: 6, duration: 6, ease: 'none' });
    }
  });

  it('Minor 3: host sem data-duration → duração do proxy clampada à janela da composição', () => {
    // canvas com data-start=4 mas SEM data-duration (nem ancestral timed):
    // durS cairia na duração whole da composição (10) e overrunaria o clip.
    const html = `<div id="m" data-composition-id="m" data-duration="10" data-width="1080" data-height="1920">
      <canvas id="gl-x" data-start="4" width="1080" height="1920" data-three-preset="particleField"></canvas>
    </div>`;
    const { applied, mock } = runApply(html);
    expect(applied.length).toBe(1);
    const call = mock.timelines[0].calls[0];
    expect(call.pos).toBe(4);
    // durS = rootDur - ws = 10 - 4 = 6 (não 10).
    expect(call.to).toMatchObject({ t: 6, duration: 6, ease: 'none' });
  });

  it('Minor 4: preset de cadeia de protótipo (constructor/toString) é ignorado', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const html = `<div id="m" data-composition-id="m" data-duration="6">
        <canvas id="gl-x" data-start="0" data-duration="6" width="1080" height="1920" data-three-preset="${name}"></canvas>
      </div>`;
      expect(runApply(html).applied).toEqual([]);
    }
  });
});

// ─── collectThreeSpecs / upsertThreeBlock ───────────────────────────────────

function specsFromHtml(html: string) {
  const { document } = parseHTML(html);
  return collectThreeSpecs(document);
}

describe('collectThreeSpecs — coleta determinística do DOM', () => {
  it('deriva specs com chaves em ordem fixa; ignora inválidos/sem id', () => {
    const html = `<div id="main" data-composition-id="main" data-duration="9">
      <canvas id="gl-1" data-three-preset="particleField" data-three-count="800" data-three-speed="0.5"></canvas>
      <canvas id="gl-2" data-three-preset="logoReveal3D" data-three-scale="1.2" data-three-colors="#ffffff,#8fb7ff"></canvas>
      <canvas id="gl-3" data-three-preset="fakePreset"></canvas>
      <canvas data-three-preset="particleField"></canvas>
    </div>`;
    expect(specsFromHtml(html)).toEqual([
      { sel: '#gl-1', preset: 'particleField', count: 800, speed: 0.5 },
      { sel: '#gl-2', preset: 'logoReveal3D', scale: 1.2, colors: '#ffffff,#8fb7ff' },
    ]);
  });

  it('lista vazia quando nada tem preset ativo', () => {
    expect(specsFromHtml(`<div><canvas id="a"></canvas></div>`)).toEqual([]);
    expect(specsFromHtml(`<div><canvas id="a" data-three-preset="none"></canvas></div>`)).toEqual([]);
  });

  it('Minor 4: coletor ignora presets da cadeia de protótipo (Object.hasOwn)', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(specsFromHtml(`<div><canvas id="a" data-three-preset="${name}"></canvas></div>`)).toEqual([]);
    }
  });
});

describe('upsertThreeBlock — bloco único, estático, idempotente, removível', () => {
  const SPECS = [{ sel: '#gl-1', preset: 'particleField' }];
  const HTML = `<html><body><canvas id="gl-1"></canvas></body></html>`;

  it('insere UM bloco (conteúdo ESTÁTICO) antes de </body>', () => {
    const out = upsertThreeBlock(HTML, SPECS);
    expect(out.match(new RegExp(`id="${THREE_BLOCK_ID}"`, 'g'))?.length).toBe(1);
    expect(out.indexOf(THREE_BLOCK_ID)).toBeLessThan(out.search(/<\/body>/i));
    expect(out).not.toContain('__vpThreeSpecs');
    expect(out).toContain('__vpApplyThree()');
  });

  it('re-aplicação converge byte-exato (idempotente)', () => {
    const once = upsertThreeBlock(HTML, SPECS);
    expect(upsertThreeBlock(once, SPECS)).toBe(once);
  });

  it('bloco anterior é SUBSTITUÍDO (nunca duplicado)', () => {
    const once = upsertThreeBlock(HTML, SPECS);
    const updated = upsertThreeBlock(once, [{ sel: '#gl-1', preset: 'gradientBlob' }]);
    expect(updated.match(new RegExp(`id="${THREE_BLOCK_ID}"`, 'g'))?.length).toBe(1);
    expect(updated).toBe(once); // conteúdo estático: mesmas bytes
  });

  it('zero specs remove o bloco existente (HTML limpo)', () => {
    const withBlock = upsertThreeBlock(HTML, SPECS);
    const cleaned = upsertThreeBlock(withBlock, []);
    expect(cleaned).not.toContain(THREE_BLOCK_ID);
    expect(cleaned).not.toContain('__vpApplyThree');
    expect(upsertThreeBlock(cleaned, [])).toBe(cleaned);
  });

  it('bloco é JavaScript válido (compila sem executar)', () => {
    const block = buildThreeBlock(SPECS);
    const body = block.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
    expect(() => new vm.Script(body)).not.toThrow();
  });
});

// ─── C1 regression: real pinned CLI lint over the materialized block ───────
// The worker stages the __vp-three-materialized__ block and THEN runs the
// pinned `hyperframes lint` (server.js runRender → buildF04LintArgv). The
// applier creates a timeline in its fallback path, so its registration MUST
// be the literal `window.__timelines[...] = tl` form the CLI's
// gsap_timeline_not_registered rule recognises (a `reg[tlKey] = tl` alias
// fails lint and hard-blocks every catalog composition).
const HYPERFRAMES_PIN = '0.7.109';
const CLI_PKG_PATH = require.resolve('hyperframes/package.json');
const CLI_PKG = JSON.parse(readFileSync(CLI_PKG_PATH, 'utf8')) as { version: string };
const CLI_ENTRY = join(dirname(CLI_PKG_PATH), 'bin', 'hyperframes.mjs');

/** Post-sanitize staged 3D composition (vendored data-URI runtime tags in head). */
const STAGED_3D = `<!doctype html>
<html><head><title>t</title>
<script data-vp-vendored="gsap" src="data:text/javascript;name=gsap.min.js;base64,AAAA"></script>
<script data-vp-vendored="three" src="data:text/javascript;name=three.min.js;base64,BBBB"></script>
</head>
<body>
<div id="scene-root" class="composition" data-composition-id="main" data-start="0" data-duration="10" data-width="1080" data-height="1920">
  <div id="scene-1" class="clip" data-start="0" data-duration="5" data-track-index="0">
    <canvas id="scene-1-three-1" width="1080" height="1920" data-three-preset="particleField"></canvas>
  </div>
  <div id="scene-2" class="clip" data-start="5" data-duration="5" data-track-index="0">
    <h1 id="scene-2-text-1">H</h1>
  </div>
</div>
<script>
window.__timelines = window.__timelines || {};
window.__timelines["main"] = gsap.timeline({ paused: true });
window.__timelines["main"].fromTo("#scene-2-text-1", { opacity: 0 }, { opacity: 1, duration: 0.6, ease: "power2.out" }, 5.2);
</script>
</body></html>`;

describe('C1 regression — materialized catalog block passes the pinned lint', () => {
  it('usa a registração literal window.__timelines[tlKey] = tl', () => {
    expect(THREE_APPLY_SOURCE).toContain('window.__timelines[tlKey] = tl;');
    expect(THREE_APPLY_SOURCE).not.toContain('reg[tlKey] = tl;');
  });

  it(`hyperframes ${HYPERFRAMES_PIN} lint → ok:true over materializeThreeBlock(<data-three-preset>)`, () => {
    // The installed CLI IS the pin (package.json dependency) — a silent
    // upgrade must fail here, not in production renders.
    expect(CLI_PKG.version).toBe(HYPERFRAMES_PIN);
    const dir = mkdtempSync(join(tmpdir(), 'vp-three-lint-'));
    try {
      writeFileSync(join(dir, 'index.html'), materializeThreeBlock(STAGED_3D));
      // Mirrors buildLintArgv(): `hyperframes lint --json <jobDir>`, argv-only.
      const res = spawnSync(process.execPath, [CLI_ENTRY, 'lint', '--json', dir], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      const json = JSON.parse(String(res.stdout ?? '{}')) as {
        ok?: boolean;
        findings?: Array<{ code?: string; severity?: string }>;
        _meta?: { version?: string };
      };
      expect(json._meta?.version).toBe(HYPERFRAMES_PIN);
      expect(json.findings ?? []).toEqual([]);
      expect(json.ok).toBe(true);
      expect(res.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 150_000);
});

// ─── C2 regression: taught canvas shape survives normalizeClipWindows ──────
// The digest/buildStep teach a PLAIN <canvas> nested inside the scene's clip
// (no class="clip", no data-start/duration/track). normalizeClipWindows
// relocates every ROOT-owned `.clip` into a contiguous sequence — a canvas
// that declared its own clip window got moved OUT of its scene (invisible).
const DIGEST_SHAPE = `<!doctype html><html><body>
<div id="scene-root" data-composition-id="main" data-duration="10" data-width="1080" data-height="1920">
  <div id="scene-1" class="clip" data-start="0" data-duration="5" data-track-index="0">
    <canvas id="scene-1-three-1" width="1080" height="1920" data-three-preset="particleField"></canvas>
  </div>
  <div id="scene-2" class="clip" data-start="5" data-duration="5" data-track-index="0">
    <h1 id="scene-2-text-1">H</h1>
  </div>
</div>
</body></html>`;

describe('C2 regression — canvas shape taught in the digest survives normalization', () => {
  it('canvas aninhado SEM atributos clip não é relocado (janela vem da cena)', () => {
    const { html, adjusted } = normalizeClipWindows(DIGEST_SHAPE, 30);
    const { document } = parseHTML(html);
    const canvas = document.querySelector('#scene-1-three-1');
    expect(canvas).toBeTruthy();
    // linkedom returns '' for a missing class, so assert attribute PRESENCE.
    expect(canvas!.hasAttribute('class')).toBe(false);
    expect(canvas!.hasAttribute('data-start')).toBe(false);
    expect(canvas!.hasAttribute('data-duration')).toBe(false);
    expect(canvas!.hasAttribute('data-track-index')).toBe(false);
    expect(adjusted.some((a) => a.id === 'scene-1-three-1')).toBe(false);
    // Só as cenas são normalizadas (e já estavam na grelha — byte-estável).
    const scenes = Array.from(document.querySelectorAll('.clip')).map((el) => [
      (el as HTMLElement).id,
      el.getAttribute('data-start'),
      el.getAttribute('data-duration'),
    ]);
    expect(scenes).toEqual([['scene-1', '0', '5'], ['scene-2', '5', '5']]);
  });

  it('a forma ANTIGA (canvas class="clip" + data-start) é relocada — razão da correção', () => {
    const bad = DIGEST_SHAPE.replace(
      '<canvas id="scene-1-three-1"',
      '<canvas id="scene-1-three-1" class="clip" data-start="0" data-duration="5" data-track-index="0"',
    );
    const { html } = normalizeClipWindows(bad, 30);
    const { document } = parseHTML(html);
    const canvas = document.querySelector('#scene-1-three-1');
    // 0 → 5: empurrado para fora da janela da sua cena (invisível no render).
    expect(canvas!.getAttribute('data-start')).toBe('5');
  });
});
