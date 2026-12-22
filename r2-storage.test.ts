// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  KNOWN_BUCKETS,
  parseDualStorageUrl,
  presignS3Url,
  resolveAllowedStorageHosts,
  resolveR2ControlPlaneOrigins,
  withR2StorageAdapter,
} from './r2-storage.js';
import { storageIdentity } from './audio-prepare.js';

describe('worker r2-storage adapter & dual-format helpers', () => {
  it('merges WORKER_CONTROL_PLANE_ORIGINS with R2 endpoint and public CDN origins', () => {
    const origins = resolveR2ControlPlaneOrigins({
      WORKER_CONTROL_PLANE_ORIGINS: 'https://orch.example.com, https://api.visttapro.com/',
      R2_ENDPOINT: 'https://acct.r2.cloudflarestorage.com/',
      R2_PUBLIC_BASE_URL: 'https://cdn.visttapro.com/',
    });
    expect(origins).toEqual([
      'https://orch.example.com',
      'https://api.visttapro.com',
      'https://acct.r2.cloudflarestorage.com',
      'https://cdn.visttapro.com',
    ]);
  });

  it('collects allowed storage hosts for build-html canonicalization', () => {
    expect(resolveAllowedStorageHosts({
      SUPABASE_URL: 'https://proj.supabase.co',
      R2_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
      R2_PUBLIC_BASE_URL: 'https://cdn.visttapro.com',
    })).toEqual([
      'proj.supabase.co',
      'acct.r2.cloudflarestorage.com',
      'cdn.visttapro.com',
    ]);
  });

  it('parses dual-format URLs and matches all 14 buckets', () => {
    expect(KNOWN_BUCKETS.size).toBe(14);
    expect(parseDualStorageUrl('https://cdn.visttapro.com/video-assets/captures/c1/a.png'))
      .toEqual({ bucket: 'video-assets', path: 'captures/c1/a.png', kind: 'public', format: 'r2-public' });
    expect(parseDualStorageUrl('https://acct.r2.cloudflarestorage.com/visttapro-private/video-artifacts/projects/p1/a.mp3?X-Amz-Signature=1'))
      .toEqual({ bucket: 'video-artifacts', path: 'projects/p1/a.mp3', kind: 'sign', format: 'r2-presigned' });
  });

  it('leaves Supabase client untouched when STORAGE_BACKEND != r2 and wraps storage when r2', async () => {
    const fake = { storage: { tag: 'supa' }, from: () => 'db' };
    expect(withR2StorageAdapter(fake, {})).toBe(fake);

    const wrapped = withR2StorageAdapter(fake, {
      STORAGE_BACKEND: 'r2',
      R2_ACCESS_KEY_ID: 'ak',
      R2_SECRET_ACCESS_KEY: 'sk',
      R2_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
    });
    expect(wrapped).not.toBe(fake);
    expect(wrapped.storage.from('creative-outputs').getPublicUrl('u1/x.png').data.publicUrl)
      .toBe('https://cdn.visttapro.com/creative-outputs/u1/x.png');

    const signed = await presignS3Url({
      method: 'PUT',
      r2Bucket: 'visttapro-private',
      key: 'video-artifacts/projects/p1/renders/out.mp4',
      expiresIn: 3600,
      config: {
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
        endpoint: 'https://acct.r2.cloudflarestorage.com',
        region: 'auto',
      },
    });
    expect(signed).toContain('X-Amz-Signature=');
  });

  it('audio-prepare storageIdentity matches raw journal path with R2 presigned URL', () => {
    const raw = 'projects/11111111-1111-4111-8111-111111111111/composition-revisions/22222222-2222-4222-8222-222222222222/audio/voice.mp3';
    const r2 = `https://acct.r2.cloudflarestorage.com/visttapro-private/video-artifacts/${raw}?X-Amz-Signature=deadbeef`;
    const supaUrl = 'https://proj.supabase.co';
    expect(storageIdentity(raw, supaUrl)).toBe(storageIdentity(r2, supaUrl));
  });
});
