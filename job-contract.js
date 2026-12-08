import { createHash, timingSafeEqual } from 'node:crypto';
import { resolve, sep, isAbsolute } from 'node:path';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function secureEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const first = Buffer.from(a), second = Buffer.from(b);
  return first.length === second.length && timingSafeEqual(first, second);
}
export function confinedPath(root, name) {
  if (typeof name !== 'string' || isAbsolute(name) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name) || name.includes('..')) throw new Error('INVALID_PATH');
  const base = resolve(root), target = resolve(base, name);
  if (!target.startsWith(base + sep)) throw new Error('INVALID_PATH');
  return target;
}
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
export function logicalInputHash(body) {
  return createHash('sha256').update(JSON.stringify(canonical({ inputs: body.inputs, options: body.options, artifact_paths: body.artifact_paths, project_id: body.project_id, step: body.step, mode: body.mode, revision: body.revision, published_content_hash: body.published_content_hash }))).digest('hex');
}
function fail(code) { throw new Error(code); }
function https(value) { try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } }
export function parseRenderJob(value, workerSecret) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_JOB');
  const body = structuredClone(value);
  for (const key of ['job_id', 'project_id']) if (!UUID_RE.test(body[key] || '')) fail('INVALID_UUID');
  // UUID identity is case insensitive, including on a Windows persistence volume.
  body.job_id = body.job_id.toLowerCase(); body.project_id = body.project_id.toLowerCase();
  if (!['preview', 'build', 'render', 'finalize', 'design', 'storyboard', 'audio', 'visual', 'quality'].includes(body.step) || !['preview', 'render', 'build-html', 'llm-step'].includes(body.mode)) fail('INVALID_STEP_MODE');
  // F1 (plano v2): build-html é um job de GERAÇÃO (LLM no worker) — só existe
  // como step 'build'. O HTML é produzido, não transportado.
  if (body.mode === 'build-html' && body.step !== 'build') fail('INVALID_STEP_MODE');
  // F2 (plano v2): llm-step só existe para os steps com runner portado
  // (allowlist espelho do orchestrator).
  if (body.mode === 'llm-step' && !['design', 'storyboard', 'audio', 'visual', 'quality'].includes(body.step)) fail('INVALID_STEP_MODE');
  if (body.contract_version !== undefined && body.contract_version !== 1) fail('UNSUPPORTED_CONTRACT');
  if (body.contract_version === 1) {
    if (!UUID_RE.test(body.request_id || '') || !Number.isSafeInteger(body.revision) || body.revision < 1 || !/^[a-f0-9]{64}$/.test(body.input_hash || '')) fail('INVALID_REVISION');
    if (logicalInputHash(body) !== body.input_hash) fail('INPUT_HASH_MISMATCH');
    // V1 execution bytes belong to the hashed inputs object. These aliases
    // exist only in authenticated N-1 jobs, never as unhashed V1 overrides.
    if (body.index_html !== undefined || body.assets !== undefined) fail('INVALID_V1_INPUT_ALIAS');
  }
  const html = body.index_html ?? body.inputs?.index_html;
  if (html !== undefined && (typeof html !== 'string' || Buffer.byteLength(html) > 8 * 1024 * 1024)) fail('INVALID_HTML');
  if (!html && body.step !== 'finalize' && body.mode !== 'build-html' && body.mode !== 'llm-step') fail('HTML_REQUIRED');
  // F1 (plano v2, emenda C): o job build-html transporta APENAS o endpoint JIT
  // de credenciais (https) + brief/aspect — nunca keys. O worker pede a config
  // LLM ao orchestrator no momento de executar; nada de secrets no payload
  // durável da fila.
  if (body.mode === 'build-html') {
    if (html !== undefined) fail('INVALID_BUILD_INPUTS');
    const credentialsUrl = body.inputs?.credentials_url;
    if (typeof credentialsUrl !== 'string' || !https(credentialsUrl)) fail('INVALID_CREDENTIALS_URL');
    if (body.inputs?.brief !== undefined && (typeof body.inputs.brief !== 'string' || body.inputs.brief.length > 20000)) fail('INVALID_BUILD_INPUTS');
    if (body.inputs?.aspect_ratio !== undefined && (typeof body.inputs.aspect_ratio !== 'string' || body.inputs.aspect_ratio.length > 32)) fail('INVALID_BUILD_INPUTS');
  }
  // F2 (plano v2, emenda C): o job llm-step transporta APENAS o endpoint JIT
  // de credenciais (https) + o nome do step — nunca keys nem HTML. Allowlist
  // estrita dos inputs: qualquer campo extra é rejeitado (sem smuggle).
  if (body.mode === 'llm-step') {
    if (html !== undefined) fail('INVALID_LLM_STEP_INPUTS');
    const credentialsUrl = body.inputs?.credentials_url;
    if (typeof credentialsUrl !== 'string' || !https(credentialsUrl)) fail('INVALID_CREDENTIALS_URL');
    if (body.inputs?.step !== body.step) fail('INVALID_LLM_STEP_INPUTS');
    // F2: o quality aceita a revisão esperada (opcional, inteira >= 1) e capture_evidence booleano.
    if (body.inputs?.expected_revision !== undefined
      && (!Number.isSafeInteger(body.inputs.expected_revision) || body.inputs.expected_revision < 1)) fail('INVALID_LLM_STEP_INPUTS');
    if (body.inputs?.capture_evidence !== undefined
      && (body.step !== 'quality' || typeof body.inputs.capture_evidence !== 'boolean')) fail('INVALID_LLM_STEP_INPUTS');
    for (const key of Object.keys(body.inputs ?? {})) {
      if (!['credentials_url', 'step', 'expected_revision', 'capture_evidence'].includes(key)) fail('INVALID_LLM_STEP_INPUTS');
    }
  }
  if (html) {
    for (const match of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
      const ref = match[1];
      if (/^(?:https?:|data:|blob:|#)/i.test(ref)) continue;
      if (!/^assets\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(ref) || ref.includes('..')) fail('INVALID_COMPOSITION_PATH');
    }
  }
  if (body.assets !== undefined) {
    if (!body.assets || typeof body.assets !== 'object' || Array.isArray(body.assets) || Object.keys(body.assets).length > 128) fail('ASSET_LIMIT');
    let bytes = 0;
    for (const [name, data] of Object.entries(body.assets)) {
      confinedPath('/job/assets', name);
      if (name.startsWith('__vp_') || typeof data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) fail('INVALID_ASSET');
      bytes += Buffer.byteLength(data, 'base64');
      if (bytes > 32 * 1024 * 1024) fail('ASSET_BYTES_LIMIT');
    }
  }
  if (body.options !== undefined) {
    if (!body.options || typeof body.options !== 'object' || Array.isArray(body.options)) fail('INVALID_OPTIONS');
    for (const [key, min, max] of [['width', 16, 7680], ['height', 16, 7680], ['fps', 1, 120], ['duration', 0.1, 600], ['duration_target_seconds', 0.1, 600]]) {
      if (body.options[key] !== undefined && (typeof body.options[key] !== 'number' || !Number.isFinite(body.options[key]) || body.options[key] < min || body.options[key] > max)) fail('INVALID_OPTIONS');
    }
    if (body.options.format !== undefined && !['mp4', 'webm', 'gif', 'png'].includes(body.options.format)) fail('INVALID_OPTIONS');
    if (body.options.quality !== undefined && !['low', 'medium', 'high'].includes(body.options.quality)) fail('INVALID_OPTIONS');
    // F04-T02: unknown/invalid nunca viram defaults silenciosos — chaves fora do contrato falham.
    const allowedOptions = new Set(['width', 'height', 'fps', 'duration', 'duration_target_seconds', 'format', 'quality', 'aspect_ratio', 'pngAtSeconds', 'gifSeconds', 'effective_config_revision', 'effective_config_hash', 'composition_revision', 'composition_hash']);
    for (const key of Object.keys(body.options)) {
      if (!allowedOptions.has(key)) fail('INVALID_OPTIONS');
    }
  }
  // F04-T03: fonte de composição imutável (union discriminada inline-vs-ref) + hashes.
  // Opcionais para N-1; quando presentes, validados. Tokens/URLs efémeros nunca são identidade.
  if (body.composition_revision !== undefined && (!Number.isSafeInteger(body.composition_revision) || body.composition_revision < 1)) fail('INVALID_REVISION');
  if (body.composition_hash !== undefined && (typeof body.composition_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(body.composition_hash))) fail('INVALID_REVISION');
  if (body.published_content_hash !== undefined && (typeof body.published_content_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(body.published_content_hash))) fail('INVALID_REVISION');
  if (body.effective_config_revision !== undefined && (!Number.isSafeInteger(body.effective_config_revision) || body.effective_config_revision < 0)) fail('INVALID_REVISION');
  if (body.effective_config_hash !== undefined && (typeof body.effective_config_hash !== 'string' || (body.effective_config_hash !== '' && !/^[a-f0-9]{64}$/i.test(body.effective_config_hash)))) fail('INVALID_REVISION');
  if (body.composition_source !== undefined) {
    const src = body.composition_source;
    if (!src || typeof src !== 'object' || (src.kind !== 'inline' && src.kind !== 'ref')) fail('INVALID_COMPOSITION_SOURCE');
    if (src.kind === 'ref') {
      try { const u = new URL(src.url); if (u.protocol !== 'https:') fail('INVALID_COMPOSITION_SOURCE'); } catch { fail('INVALID_COMPOSITION_SOURCE'); }
    }
  }
  if (body.options_provenance !== undefined && body.options_provenance !== 'fresh' && body.options_provenance !== 'legacy-fallback') fail('INVALID_OPTIONS');
  if (body.artifact_paths !== undefined) {
    if (!body.artifact_paths || typeof body.artifact_paths !== 'object' || Array.isArray(body.artifact_paths)) fail('INVALID_ARTIFACT_PATH');
    for (const [key, path] of Object.entries(body.artifact_paths)) {
      if (!['mp4', 'contact_sheet'].includes(key)) fail('INVALID_ARTIFACT_PATH');
      if (path === null) continue; // Preview producer intentionally has no MP4 artifact.
      if (typeof path !== 'string' || !path.startsWith(`projects/${body.project_id}/`) || path.includes('..') || !/^[a-zA-Z0-9_./-]+$/.test(path) || path.length > 512) fail('INVALID_ARTIFACT_PATH');
    }
  }
  if (body.outputs !== undefined) for (const [key, url] of Object.entries(body.outputs)) if (!key.endsWith('_upload_url') || !https(url)) fail('INVALID_OUTPUT');
  if (body.callback !== undefined) {
    const cb = body.callback;
    if (!https(cb?.url) || typeof cb.secret !== 'string' || !cb.secret || secureEqual(cb.secret, workerSecret)) fail('INVALID_CALLBACK');
    if (body.contract_version === 1 && (!UUID_RE.test(cb.nonce || '') || !Number.isFinite(Date.parse(cb.expires_at)) || Date.parse(cb.expires_at) <= Date.now())) fail('INVALID_CALLBACK_BINDING');
  }
  // Transport credentials expire independently; dedupe compares immutable execution input.
  const hash = createHash('sha256').update(JSON.stringify(canonical({ ...body, callback: body.callback ? { url: body.callback.url, nonce: body.callback.nonce } : undefined, outputs: undefined }))).digest('hex');
  return { body, hash };
}

export function publicJob(job) {
  const keys = ['id', 'project_id', 'request_id', 'step', 'mode', 'status', 'revision', 'input_hash', 'created_at', 'started_at', 'completed_at', 'total_ms'];
  const out = Object.fromEntries(keys.filter(key => job[key] !== undefined).map(key => [key, job[key]]));
  if (job.timings) out.timings = Object.fromEntries(Object.entries(job.timings).filter(([key, value]) => /^[a-z0-9_]+$/i.test(key) && Number.isFinite(value)));
  const storageRef = value => typeof value === 'string' && value.startsWith(`projects/${job.project_id}/`) && /^[a-zA-Z0-9_./-]+$/.test(value) && !value.includes('..');
  if (job.error) { out.error_code = job.error_code || 'WORKER_JOB_FAILED'; out.error = out.error_code; }
  if (job.callback_status) out.callback_status = { ok: Boolean(job.callback_status.ok), status: job.callback_status.status, attempts: job.callback_status.attempts, at: job.callback_status.at };
  if (job.window_normalization_warning) out.window_normalization_warning = {
    code: job.window_normalization_warning.code,
    previous_id: job.window_normalization_warning.previous_id,
    next_id: job.window_normalization_warning.next_id,
  };
  if (job.uploaded) out.uploaded = Object.fromEntries(Object.entries(job.uploaded).filter(([key, value]) => ['mp4', 'contact_sheet', 'snapshots', 'composition_html', 'composition_elements'].includes(key) && (typeof value === 'boolean' || storageRef(value))));
  // F1 (plano v2): resultado público do build-html — allowlist estrita, sem
  // credenciais nem URLs de transporte (o HTML vive na Storage, não aqui).
  if (job.build_result && typeof job.build_result === 'object') {
    const br = job.build_result;
    const num = (v) => typeof v === 'number' && Number.isFinite(v);
    out.build_result = {
      ...(storageRef(br.html_path) ? { html_path: br.html_path } : {}),
      ...(typeof br.sha256 === 'string' && /^[a-f0-9]{64}$/.test(br.sha256) ? { sha256: br.sha256 } : {}),
      ...(num(br.retries) ? { retries: br.retries } : {}),
      ...(num(br.duration_seconds) ? { duration_seconds: br.duration_seconds } : {}),
      ...(typeof br.fallback === 'boolean' ? { fallback: br.fallback } : {}),
      ...(typeof br.fallback_reason === 'string' ? { fallback_reason: br.fallback_reason.slice(0, 64) } : {}),
      ...(br.tokens && num(br.tokens.input) && num(br.tokens.output) ? { tokens: { input: br.tokens.input, output: br.tokens.output } } : {}),
    };
  }
  if (job.output) out.output = {
    ...(storageRef(job.output.mp4_url) ? { mp4_url: job.output.mp4_url } : {}),
    ...(Number.isFinite(job.output.mp4_size_bytes) ? { mp4_size_bytes: job.output.mp4_size_bytes } : {}),
  };
  // F2 (plano v2): resultado público do llm-step — allowlist estrita
  // (artifacts/tokens/duração/telemetria quality+audio; sem credenciais nem conteúdo LLM cru).
  if (job.step_result && typeof job.step_result === 'object') {
    const sr = job.step_result;
    const num = (v) => typeof v === 'number' && Number.isFinite(v);
    const vfFailures = Array.isArray(sr.voice_fit_failures)
      ? sr.voice_fit_failures.slice(0, 32).map((f) => ({
        ...(typeof f?.frame_number === 'number' ? { frame_number: f.frame_number } : {}),
        ...(typeof f?.code === 'string' ? { code: f.code.slice(0, 64) } : {}),
        ...(typeof f?.detail === 'string' ? { detail: f.detail.slice(0, 200) } : {}),
      }))
      : null;
    out.step_result = {
      ...(Array.isArray(sr.artifacts) ? { artifacts: sr.artifacts.filter((a) => storageRef(a)).slice(0, 32) } : {}),
      ...(sr.tokens && num(sr.tokens.input) && num(sr.tokens.output) ? { tokens: { input: sr.tokens.input, output: sr.tokens.output } } : {}),
      ...(num(sr.duration_seconds) ? { duration_seconds: sr.duration_seconds } : {}),
      ...(num(sr.score) ? { score: Math.min(10, Math.max(0, sr.score)) } : {}),
      ...(typeof sr.needs_attention === 'boolean' ? { needs_attention: sr.needs_attention } : {}),
      ...(sr.timing_source === 'acoustic' || sr.timing_source === 'estimated' ? { timing_source: sr.timing_source } : {}),
      ...(sr.caption_style === 'hormozi' || sr.caption_style === 'editorial' || sr.caption_style === 'karaoke' ? { caption_style: sr.caption_style } : {}),
      ...(vfFailures && vfFailures.length > 0 ? { voice_fit_failures: vfFailures } : {}),
    };
  }
  return out;
}
