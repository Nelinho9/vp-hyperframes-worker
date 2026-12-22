/**
 * Cloudflare R2 Storage Adapter (Web Crypto AWS SigV4) for vp-hyperframes-worker.
 * Zero external dependencies — Node 22+ native crypto.subtle + fetch.
 * Included automatically by Dockerfile `COPY package.json *.js ./`.
 */

export const PUBLIC_BUCKETS = new Set([
  'avatars',
  'clean-images',
  'creative-inputs',
  'creative-outputs',
  'public-assets',
  'videos',
  'video-thumbs',
]);

export const PRIVATE_BUCKETS = new Set([
  'creative-uploads',
  'video-artifacts',
  'video-assets',
  'video-drafts',
  'video-finals',
  'video-screenshots',
  'video-uploads',
]);

export const KNOWN_BUCKETS = new Set([...PUBLIC_BUCKETS, ...PRIVATE_BUCKETS]);

const textEncoder = new TextEncoder();

export function readR2Config(env = process.env) {
  const rawBackend = (env.STORAGE_BACKEND || 'supabase').trim().toLowerCase();
  return {
    backend: rawBackend === 'r2' ? 'r2' : 'supabase',
    accessKeyId: (env.R2_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: (env.R2_SECRET_ACCESS_KEY || '').trim(),
    endpoint: (env.R2_ENDPOINT || '').trim().replace(/\/+$/, ''),
    publicBucket: (env.R2_PUBLIC_BUCKET || 'visttapro-public').trim(),
    privateBucket: (env.R2_PRIVATE_BUCKET || 'visttapro-private').trim(),
    publicBaseUrl: (env.R2_PUBLIC_BASE_URL || 'https://cdn.visttapro.com').trim().replace(/\/+$/, ''),
    region: 'auto',
  };
}

export function isR2BackendEnabled(env = process.env) {
  return (env.STORAGE_BACKEND || '').trim().toLowerCase() === 'r2';
}

export function resolveR2Bucket(bucket, config) {
  if (!KNOWN_BUCKETS.has(bucket)) throw new Error(`Unknown storage bucket: ${bucket}`);
  return PUBLIC_BUCKETS.has(bucket) ? config.publicBucket : config.privateBucket;
}

export function resolveR2ControlPlaneOrigins(env = process.env) {
  const origins = new Set();
  for (const raw of (env.WORKER_CONTROL_PLANE_ORIGINS ?? '').split(',')) {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (trimmed) origins.add(trimmed);
  }
  for (const raw of [env.R2_ENDPOINT, env.R2_PUBLIC_BASE_URL]) {
    if (!raw) continue;
    try {
      origins.add(new URL(raw).origin);
    } catch {
      // ignore invalid origin
    }
  }
  return [...origins];
}

export function resolveAllowedStorageHosts(env = process.env) {
  const hosts = new Set();
  for (const raw of [env.SUPABASE_URL, env.R2_ENDPOINT, env.R2_PUBLIC_BASE_URL]) {
    if (!raw) continue;
    try {
      hosts.add(new URL(raw).host.toLowerCase());
    } catch {
      // ignore invalid url
    }
  }
  return [...hosts];
}

function normalizeObjectPath(rawPath) {
  return String(rawPath || '').replace(/^\/+/, '').replace(/\/+$/, '');
}

function rfc3986Encode(input) {
  return encodeURIComponent(input).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3Key(key) {
  return key.split('/').map((seg) => rfc3986Encode(seg)).join('/');
}

function toHex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < view.length; i += 1) out += view[i].toString(16).padStart(2, '0');
  return out;
}

async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? textEncoder.encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return toHex(await globalThis.crypto.subtle.digest('SHA-256', copy.buffer));
}

async function hmacSha256(key, data) {
  const keyBytes = typeof key === 'string' ? textEncoder.encode(key) : key;
  const keyCopy = new Uint8Array(keyBytes.byteLength);
  keyCopy.set(keyBytes);
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'raw',
    keyCopy.buffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const dataCopy = new Uint8Array(textEncoder.encode(data));
  return new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', cryptoKey, dataCopy.buffer));
}

async function deriveSigningKey(secretAccessKey, dateStamp, region) {
  const kDate = await hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, 's3');
  return await hmacSha256(kService, 'aws4_request');
}

function formatAmzDate(date) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

function assertR2Credentials(config) {
  if (!config.accessKeyId || !config.secretAccessKey || !config.endpoint) {
    throw new Error('R2 storage is enabled but R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, or R2_ENDPOINT is missing');
  }
}

function buildCanonicalQueryString(query) {
  if (!query) return '';
  return Object.entries(query)
    .sort(([aKey, aVal], [bKey, bVal]) => (aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey)))
    .map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`)
    .join('&');
}

export async function signedS3Fetch({
  method,
  r2Bucket,
  key = '',
  query,
  headers = {},
  body,
  config,
  fetchImpl = fetch,
  now = new Date(),
}) {
  assertR2Credentials(config);
  const upperMethod = method.toUpperCase();
  const cleanKey = key ? key.replace(/^\/+/, '') : '';
  const canonicalPath = cleanKey
    ? `/${rfc3986Encode(r2Bucket)}/${encodeS3Key(cleanKey)}`
    : `/${rfc3986Encode(r2Bucket)}`;
  const canonicalQuery = buildCanonicalQueryString(query);
  const url = `${config.endpoint}${canonicalPath}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  const parsed = new URL(url);

  const payload = body ?? new Uint8Array(0);
  const payloadHash = await sha256Hex(payload);
  const { amzDate, dateStamp } = formatAmzDate(now);

  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== '') lowerHeaders[k.toLowerCase()] = String(v).trim();
  }
  lowerHeaders.host = parsed.host;
  lowerHeaders['x-amz-date'] = amzDate;
  lowerHeaders['x-amz-content-sha256'] = payloadHash;

  const sortedKeys = Object.keys(lowerHeaders).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${lowerHeaders[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    upperMethod,
    canonicalPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = await deriveSigningKey(config.secretAccessKey, dateStamp, config.region);
  const signature = toHex(await hmacSha256(signingKey, stringToSign));

  const requestHeaders = {};
  for (const [k, v] of Object.entries(lowerHeaders)) {
    if (k === 'host') continue;
    requestHeaders[k] = v;
  }
  requestHeaders.Authorization =
    `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const hasBody = upperMethod === 'PUT' || upperMethod === 'POST';
  const bodyInit = hasBody ? (() => {
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    return copy.buffer;
  })() : undefined;

  return await fetchImpl(url, { method: upperMethod, headers: requestHeaders, body: bodyInit });
}

export async function presignS3Url({
  method,
  r2Bucket,
  key,
  expiresIn,
  contentType,
  cacheControl,
  ifNoneMatch,
  config,
  now = new Date(),
}) {
  assertR2Credentials(config);
  const ttl = Math.max(1, Math.min(604_800, Math.floor(expiresIn || 3600)));
  const cleanKey = key.replace(/^\/+/, '');
  const canonicalPath = `/${rfc3986Encode(r2Bucket)}/${encodeS3Key(cleanKey)}`;
  const endpointUrl = new URL(config.endpoint);
  const { amzDate, dateStamp } = formatAmzDate(now);
  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const signedHeaderMap = { host: endpointUrl.host };
  if (contentType) signedHeaderMap['content-type'] = contentType.trim();
  if (cacheControl) signedHeaderMap['cache-control'] = cacheControl.trim();
  if (ifNoneMatch) signedHeaderMap['if-none-match'] = ifNoneMatch.trim();

  const sortedKeys = Object.keys(signedHeaderMap).sort();
  const signedHeaders = sortedKeys.join(';');
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${signedHeaderMap[k]}\n`).join('');

  const queryParams = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${config.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(ttl),
    'X-Amz-SignedHeaders': signedHeaders,
  };
  const canonicalQuery = buildCanonicalQueryString(queryParams);

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = await deriveSigningKey(config.secretAccessKey, dateStamp, config.region);
  const signature = toHex(await hmacSha256(signingKey, stringToSign));

  return `${config.endpoint}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export function parseDualStorageUrl(rawUrl, options = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  const supaMatch = /\/storage\/v1\/object\/(sign|public|authenticated)\/([^/?#]+)\/([^?#]*)/i.exec(rawUrl);
  if (supaMatch) {
    try {
      const bucket = decodeURIComponent(supaMatch[2]);
      const path = decodeURIComponent(supaMatch[3]);
      if (!bucket || !path) return null;
      return {
        bucket,
        path,
        kind: supaMatch[1].toLowerCase() === 'public' ? 'public' : 'sign',
        format: 'supabase',
      };
    } catch {
      return null;
    }
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.host.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.replace(/^\/+/, '').split('/');

  let endpointHost = options.r2EndpointHost?.toLowerCase();
  if (!endpointHost && process.env.R2_ENDPOINT) {
    try { endpointHost = new URL(process.env.R2_ENDPOINT).host.toLowerCase(); } catch { /* ignore */ }
  }
  if (
    (hostname.endsWith('.r2.cloudflarestorage.com') || (endpointHost && host === endpointHost)) &&
    segments.length >= 3
  ) {
    try {
      const bucket = decodeURIComponent(segments[1]);
      const path = decodeURIComponent(segments.slice(2).join('/'));
      if (KNOWN_BUCKETS.has(bucket) && path) {
        return { bucket, path, kind: 'sign', format: 'r2-presigned' };
      }
    } catch {
      return null;
    }
  }

  let publicHost = options.r2PublicHost?.toLowerCase();
  if (!publicHost && process.env.R2_PUBLIC_BASE_URL) {
    try { publicHost = new URL(process.env.R2_PUBLIC_BASE_URL).host.toLowerCase(); } catch { /* ignore */ }
  }
  if ((hostname === 'cdn.visttapro.com' || (publicHost && host === publicHost)) && segments.length >= 2) {
    try {
      const bucket = decodeURIComponent(segments[0]);
      const path = decodeURIComponent(segments.slice(1).join('/'));
      if (KNOWN_BUCKETS.has(bucket) && path) {
        return { bucket, path, kind: 'public', format: 'r2-public' };
      }
    } catch {
      return null;
    }
  }

  return null;
}

function xmlUnescape(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTag(block, tag) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return match ? xmlUnescape(match[1].trim()) : null;
}

export function parseListObjectsV2Xml(xml, bucketPrefix, listPrefix) {
  const entries = [];
  const fullPrefix = listPrefix ? `${bucketPrefix}${listPrefix}` : bucketPrefix;

  for (const match of xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)) {
    const rawPrefix = extractXmlTag(match[1], 'Prefix');
    if (!rawPrefix || !rawPrefix.startsWith(fullPrefix)) continue;
    const rel = rawPrefix.slice(fullPrefix.length).replace(/\/+$/, '');
    if (!rel) continue;
    entries.push({
      name: rel,
      id: null,
      updated_at: null,
      created_at: null,
      last_accessed_at: null,
      metadata: null,
    });
  }

  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = match[1];
    const key = extractXmlTag(block, 'Key');
    if (!key || !key.startsWith(fullPrefix)) continue;
    const rel = key.slice(fullPrefix.length);
    if (!rel || rel === '/') continue;
    const lastModified = extractXmlTag(block, 'LastModified');
    const etag = (extractXmlTag(block, 'ETag') || '').replace(/^"|"$/g, '') || null;
    const sizeRaw = extractXmlTag(block, 'Size');
    const size = sizeRaw !== null && /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : undefined;
    entries.push({
      name: rel,
      id: key,
      updated_at: lastModified,
      created_at: lastModified,
      last_accessed_at: lastModified,
      metadata: {
        ...(size !== undefined ? { size } : {}),
        ...(etag ? { eTag: etag } : {}),
        ...(lastModified ? { lastModified } : {}),
      },
    });
  }

  return {
    entries,
    isTruncated: extractXmlTag(xml, 'IsTruncated') === 'true',
    nextContinuationToken: extractXmlTag(xml, 'NextContinuationToken'),
  };
}

async function bodyToBytes(fileBody) {
  if (fileBody === null || fileBody === undefined) return { bytes: new Uint8Array(0) };
  if (typeof fileBody === 'string') {
    return { bytes: textEncoder.encode(fileBody), detectedType: 'text/plain;charset=UTF-8' };
  }
  if (Buffer.isBuffer(fileBody)) {
    return { bytes: new Uint8Array(fileBody.buffer, fileBody.byteOffset, fileBody.byteLength) };
  }
  if (fileBody instanceof ArrayBuffer) {
    return { bytes: new Uint8Array(fileBody.slice(0)) };
  }
  if (ArrayBuffer.isView(fileBody)) {
    const view = new Uint8Array(fileBody.buffer, fileBody.byteOffset, fileBody.byteLength);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return { bytes: copy };
  }
  if (typeof Blob !== 'undefined' && fileBody instanceof Blob) {
    const ab = await fileBody.arrayBuffer();
    return { bytes: new Uint8Array(ab), detectedType: fileBody.type || undefined };
  }
  return { bytes: textEncoder.encode(String(fileBody)) };
}

function makeError(message, status, errorCode) {
  return { message, status, statusCode: String(status), ...(errorCode ? { error: errorCode } : {}) };
}

function normalizeCacheControl(raw, isPublic) {
  if (!raw) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  return /^\d+$/.test(trimmed) ? `${isPublic ? 'public' : 'private'}, max-age=${trimmed}` : trimmed;
}

export function createR2Storage(config, fetchImpl = fetch) {
  function from(bucket) {
    const isPublic = PUBLIC_BUCKETS.has(bucket);
    const r2Bucket = resolveR2Bucket(bucket, config);
    const toKey = (objectPath) => `${bucket}/${normalizeObjectPath(objectPath)}`;

    return {
      async upload(path, fileBody, options = {}) {
        try {
          const cleanPath = normalizeObjectPath(path);
          const key = `${bucket}/${cleanPath}`;
          const { bytes, detectedType } = await bodyToBytes(fileBody);
          const contentType = options.contentType || detectedType || 'application/octet-stream';
          const cacheControl = normalizeCacheControl(options.cacheControl, isPublic);
          const headers = { 'content-type': contentType };
          if (cacheControl) headers['cache-control'] = cacheControl;
          if (options.upsert === false) headers['if-none-match'] = '*';

          const res = await signedS3Fetch({
            method: 'PUT',
            r2Bucket,
            key,
            headers,
            body: bytes,
            config,
            fetchImpl,
          });
          if (res.status === 412) {
            return { data: null, error: makeError('The resource already exists', 409, 'Duplicate') };
          }
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            return { data: null, error: makeError(text.slice(0, 300) || `Upload failed (${res.status})`, res.status) };
          }
          return { data: { id: key, path: cleanPath, fullPath: key }, error: null };
        } catch (err) {
          return { data: null, error: makeError(err?.message ?? String(err), 500) };
        }
      },

      async download(path) {
        try {
          const cleanPath = normalizeObjectPath(path);
          const res = await signedS3Fetch({
            method: 'GET',
            r2Bucket,
            key: `${bucket}/${cleanPath}`,
            config,
            fetchImpl,
          });
          if (res.status === 404) {
            return { data: null, error: makeError('Object not found', 404, 'NoSuchKey') };
          }
          if (!res.ok) {
            return { data: null, error: makeError(`Download failed (${res.status})`, res.status) };
          }
          const ab = await res.arrayBuffer();
          const contentType = res.headers.get('content-type') || 'application/octet-stream';
          return { data: new Blob([ab], { type: contentType }), error: null };
        } catch (err) {
          return { data: null, error: makeError(err?.message ?? String(err), 500) };
        }
      },

      async remove(paths) {
        try {
          const list = Array.isArray(paths) ? paths : [];
          const removed = [];
          let firstError = null;
          for (let i = 0; i < list.length; i += 8) {
            const batch = list.slice(i, i + 8);
            await Promise.all(
              batch.map(async (rawPath) => {
                const cleanPath = normalizeObjectPath(rawPath);
                if (!cleanPath) return;
                const res = await signedS3Fetch({
                  method: 'DELETE',
                  r2Bucket,
                  key: `${bucket}/${cleanPath}`,
                  config,
                  fetchImpl,
                });
                if (res.ok || res.status === 204 || res.status === 404) {
                  removed.push({ name: cleanPath, bucket_id: bucket });
                } else if (!firstError) {
                  firstError = makeError(`Delete failed (${res.status})`, res.status);
                }
              }),
            );
          }
          return firstError ? { data: removed, error: firstError } : { data: removed, error: null };
        } catch (err) {
          return { data: null, error: makeError(err?.message ?? String(err), 500) };
        }
      },

      async list(prefix = '', options = {}) {
        try {
          const cleanPrefix = normalizeObjectPath(prefix);
          const listPrefix = cleanPrefix ? `${cleanPrefix}/` : '';
          const bucketPrefix = `${bucket}/`;
          const fullPrefix = `${bucketPrefix}${listPrefix}`;
          const limit = Math.max(1, Math.min(1000, options.limit ?? 100));
          const offset = Math.max(0, options.offset ?? 0);
          const search = options.search?.trim().toLowerCase() || '';
          const targetCount = search || options.sortBy?.column ? 1000 : limit + offset;

          const allEntries = [];
          let continuationToken = null;
          for (let page = 0; page < 10; page += 1) {
            const query = {
              'list-type': '2',
              delimiter: '/',
              prefix: fullPrefix,
              'max-keys': String(Math.min(1000, Math.max(100, targetCount))),
            };
            if (continuationToken) query['continuation-token'] = continuationToken;
            const res = await signedS3Fetch({ method: 'GET', r2Bucket, query, config, fetchImpl });
            if (!res.ok) return { data: null, error: makeError(`List failed (${res.status})`, res.status) };
            const parsed = parseListObjectsV2Xml(await res.text(), bucketPrefix, listPrefix);
            allEntries.push(...parsed.entries);
            if (!parsed.isTruncated || !parsed.nextContinuationToken || allEntries.length >= targetCount) break;
            continuationToken = parsed.nextContinuationToken;
          }

          let filtered = search ? allEntries.filter((e) => e.name.toLowerCase().includes(search)) : allEntries;
          const sortCol = options.sortBy?.column ?? 'name';
          const sortDir = options.sortBy?.order === 'desc' ? -1 : 1;
          filtered = [...filtered].sort((a, b) => {
            if (sortCol === 'created_at' || sortCol === 'updated_at') {
              return String(a[sortCol] ?? '').localeCompare(String(b[sortCol] ?? '')) * sortDir;
            }
            return a.name.localeCompare(b.name) * sortDir;
          });
          return { data: filtered.slice(offset, offset + limit), error: null };
        } catch (err) {
          return { data: null, error: makeError(err?.message ?? String(err), 500) };
        }
      },

      async info(path) {
        try {
          const cleanPath = normalizeObjectPath(path);
          const key = `${bucket}/${cleanPath}`;
          const res = await signedS3Fetch({ method: 'HEAD', r2Bucket, key, config, fetchImpl });
          if (res.status === 404) return { data: null, error: makeError('Object not found', 404, 'NoSuchKey') };
          if (!res.ok) return { data: null, error: makeError(`Info failed (${res.status})`, res.status) };
          const sizeRaw = res.headers.get('content-length');
          const size = sizeRaw && /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : undefined;
          const contentType = res.headers.get('content-type') || 'application/octet-stream';
          const etag = (res.headers.get('etag') || '').replace(/^"|"$/g, '') || undefined;
          const lastModified = res.headers.get('last-modified') || undefined;
          return {
            data: {
              id: key,
              name: cleanPath.split('/').pop() || cleanPath,
              size,
              contentType,
              etag,
              lastModified,
              last_modified: lastModified,
              updatedAt: lastModified,
              updated_at: lastModified,
              createdAt: lastModified,
              created_at: lastModified,
              metadata: {
                ...(size !== undefined ? { size } : {}),
                mimetype: contentType,
                ...(etag ? { eTag: etag } : {}),
                ...(lastModified ? { lastModified } : {}),
              },
            },
            error: null,
          };
        } catch (err) {
          return { data: null, error: makeError(err?.message ?? String(err), 500) };
        }
      },

      getPublicUrl(path) {
        const cleanPath = normalizeObjectPath(path);
        return { data: { publicUrl: `${config.publicBaseUrl}/${bucket}/${encodeS3Key(cleanPath)}` } };
      },

      async createSignedUrl(path, expiresIn) {
        try {
          const signedUrl = await presignS3Url({ method: 'GET', r2Bucket, key: toKey(path), expiresIn, config });
          return { data: { signedUrl }, error: null };
        } catch (err) {
          return { data: null, error: makeError(err?.message ?? String(err), 500) };
        }
      },

      async createSignedUrls(paths, expiresIn) {
        try {
          const data = await Promise.all(
            (Array.isArray(paths) ? paths : []).map(async (rawPath) => {
              try {
                const signedUrl = await presignS3Url({ method: 'GET', r2Bucket, key: toKey(rawPath), expiresIn, config });
                return { path: rawPath, signedUrl, error: null };
              } catch (err) {
                return { path: rawPath, signedUrl: '', error: err?.message ?? String(err) };
              }
            }),
          );
          return { data, error: null };
        } catch (err) {
          return { data: null, error: makeError(err?.message ?? String(err), 500) };
        }
      },

      async createSignedUploadUrl(path) {
        try {
          const cleanPath = normalizeObjectPath(path);
          const signedUrl = await presignS3Url({ method: 'PUT', r2Bucket, key: `${bucket}/${cleanPath}`, expiresIn: 7200, config });
          return { data: { signedUrl, path: cleanPath, token: '' }, error: null };
        } catch (err) {
          return { data: null, error: makeError(err?.message ?? String(err), 500) };
        }
      },

      async uploadToSignedUrl(path, token, fileBody, options = {}) {
        try {
          const cleanPath = normalizeObjectPath(path);
          const key = `${bucket}/${cleanPath}`;
          const { bytes, detectedType } = await bodyToBytes(fileBody);
          const contentType = options.contentType || detectedType || 'application/octet-stream';
          const targetUrl = /^https:\/\//i.test(token)
            ? token
            : await presignS3Url({ method: 'PUT', r2Bucket, key, expiresIn: 7200, config });
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          const res = await fetchImpl(targetUrl, {
            method: 'PUT',
            headers: { 'Content-Type': contentType },
            body: copy.buffer,
          });
          if (!res.ok) return { data: null, error: makeError(`Signed upload failed (${res.status})`, res.status) };
          return { data: { path: cleanPath, fullPath: key }, error: null };
        } catch (err) {
          return { data: null, error: makeError(err?.message ?? String(err), 500) };
        }
      },
    };
  }

  return { from };
}

export function withR2StorageAdapter(client, env = process.env, fetchImpl = fetch) {
  const config = readR2Config(env);
  if (config.backend !== 'r2') return client;
  const r2Storage = createR2Storage(config, fetchImpl);
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'storage') return r2Storage;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
