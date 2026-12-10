import { fixtureFetch as fetch, fixtureId } from "./test-http-fixture";
// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { app } from './server.js';
import { loadVendoredRuntimeBundles, sanitizeCompositionForOffline } from './runtime-vendor.js';

describe('three.js vendoring', () => {
  it('loadVendoredRuntimeBundles expõe three a partir de three/build/three.min.js', () => {
    const b = loadVendoredRuntimeBundles();
    expect(typeof b.three).toBe('string');
    expect(b.three.length).toBeGreaterThan(1000);
    expect(b.threePath).toContain('three');
  });
  it('sanitize injeta three como data-URI src (não inline, não asset __vp_)', () => {
    const html = '<html><head><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script></head><body></body></html>';
    const out = sanitizeCompositionForOffline(html, { threeRuntime: '/*three*/' });
    expect(out).toContain('data-vp-vendored="three"');
    expect(out).toContain('name=three.min.js');
    expect(out).not.toContain('cdn.jsdelivr.net/npm/three');
  });
});

// Task 2 (Video Motion & three.js): render-path wiring. The unit tests above
// prove sanitizeCompositionForOffline CAN inject three; these prove the worker
// actually passes the vendored bundle through the real staging path
// (POST /job → stageJob → sanitize → jobDir/index.html → GET /preview/:id),
// exactly parallel to the GSAP render-path assertions in
// preview-injection.test.ts ("injeta <base> tag…", data-vp-vendored="gsap").
const THREE_COMPOSITION_HTML = `<!doctype html>
<html><head><title>three spike</title>
<script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script>
</head>
<body>
<div id="root" class="composition" data-composition-id="main" data-start="0" data-duration="15" data-width="1080" data-height="1920">
  <canvas id="gl-canvas" class="clip" data-start="0" data-duration="15" data-track-index="0" width="1080" height="1920"></canvas>
</div>
<script>
window.__timelines = window.__timelines || {};
window.__timelines["main"] = gsap.timeline({ paused: true });
</script>
</body>
</html>`;

describe('three.js render-path wiring (POST /job → staged preview)', () => {
  let server: http.Server;
  let base: string;
  const workerApp = app as unknown as {
    listen: (port: number, host: string) => http.Server;
  };
  function post(path: string, body: unknown) {
    return fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  beforeAll(async () => {
    server = workerApp.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
  });

  it('injects the vendored three.js data-URI into the staged composition (parallel to GSAP)', async () => {
    const projectId = fixtureId('three-render-path-project');
    const res = await post('/job', {
      job_id: fixtureId('three-render-path-job'),
      project_id: projectId,
      mode: 'preview',
      step: 'build',
      index_html: THREE_COMPOSITION_HTML,
    });
    expect([200, 202]).toContain(res.status);

    const preview = await fetch(`${base}/preview/${projectId}`);
    expect(preview.status).toBe(200);
    const html = await preview.text();

    // The CDN three.js tag is stripped and replaced by the vendored data-URI
    // script — the same offline strategy as GSAP (V4-3f.13/V4-3f.14).
    expect(html).not.toContain('cdn.jsdelivr.net/npm/three');
    expect(html).toContain('data-vp-vendored="three"');
    expect(html).toContain('src="data:text/javascript;name=three.min.js;base64,');
    // GSAP wiring is unchanged by the three.js addition.
    expect(html).toContain('data-vp-vendored="gsap"');
    expect(html).toContain('src="data:text/javascript;name=gsap.min.js;base64,');
    // three loads AFTER gsap so 3D scenes can be tweened (Task 1 ordering).
    expect(html.indexOf('data-vp-vendored="gsap"')).toBeLessThan(html.indexOf('data-vp-vendored="three"'));

    // The payload is the REAL vendored bundle the render path loaded — not a
    // stub, not an empty string: decode the data-URI and compare byte-for-byte
    // with loadVendoredRuntimeBundles().three.
    const src = html.match(/data-vp-vendored="three" src="([^"]+)"/)?.[1] ?? "";
    expect(src.startsWith('data:text/javascript;name=three.min.js;base64,')).toBe(true);
    const payload = Buffer.from(src.slice(src.indexOf(',') + 1), 'base64').toString('utf8');
    expect(payload.length).toBeGreaterThan(1000);
    expect(payload).toBe(loadVendoredRuntimeBundles().three);
  });
});