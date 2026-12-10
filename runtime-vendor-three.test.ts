import { describe, expect, it } from 'vitest';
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