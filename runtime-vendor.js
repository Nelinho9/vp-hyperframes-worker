import { createRequire } from "module";
import { createHash } from "crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from "fs";
import { join, basename, dirname } from "path";

const require = createRequire(import.meta.url);

const RUNTIME_SCRIPT_RE = /(?:@heygen\/hyperframes|@hyperframes\/core|cdn\.hyperframes\.io|hyperframe(?:s)?(?:[.-]runtime|\.min)?\.js)/i;
const GSAP_SCRIPT_RE = /(?:^|[\/@])gsap(?:@|[.\/-]|$)/i;
const THREE_SCRIPT_RE = /(?:^|[\/@])three(?:@|[.\/-]|$)/i;
// Matches fonts.googleapis.com / fonts.gstatic.com references including
// preconnect links (no path) — the trailing slash is optional.
const GOOGLE_FONTS_RE = /https?:\/\/fonts\.(?:googleapis|gstatic)\.com(?:[\/"'\s>]|$)/i;
export const VENDORED_GSAP_ASSET_PATH = "assets/__vp_gsap.min.js";

// Previously injected vendored runtime tags (`data-vp-vendored="gsap|three"`).
// Matched without trusting the src payload so a re-sanitize strips its own
// output instead of stacking duplicate data-URI copies (I2 idempotency). The
// trailing line break belongs to the injected block, so it is consumed too —
// repeated passes then converge byte-exactly.
const VENDORED_SCRIPT_TAG_RE = /<script\b[^>]*\bdata-vp-vendored\s*=\s*["']?(?:gsap|three)["']?[^>]*>[\s\S]*?<\/script\s*>\r?\n?/gi;

function resolvePackageFile(specifier) {
  try {
    return require.resolve(specifier);
  } catch {
    return null;
  }
}

// three@0.160.0 ships the UMD `build/three.min.js` on disk, but its
// package.json `exports` map only exposes "." (→ build/three.cjs) — every
// `build/*` subpath throws ERR_PACKAGE_PATH_NOT_EXPORTED, so
// require.resolve("three/build/three.min.js") fails (unlike gsap, whose
// exports expose ./dist/gsap.min.js). Try the direct specifier first
// (future-proof if three ever re-exports it), then derive the sibling UMD
// file from the resolvable package entry. The global UMD build is required:
// the ESM three.module.js exposes no `window.THREE` for composition <script>s.
function resolveThreeBuildFile(filename) {
  const direct = resolvePackageFile(`three/build/${filename}`);
  if (direct) return direct;
  const entry = resolvePackageFile("three");
  return entry ? join(dirname(entry), filename) : null;
}

function firstExisting(paths) {
  for (const candidate of paths) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Defer WebAudio AudioContext creation in served previews until a user gesture
 * (first decode/playback) and signal parent via `media-autoplay-blocked` if
 * `AudioContext.resume()` remains suspended. Prevents Chrome's boot-time
 * "The AudioContext was not allowed to start" warning in `__vp_runtime.js`.
 * Safe and idempotent: returns input unchanged if pattern is absent.
 */
export function patchPreviewRuntimeAudio(bundle) {
  if (typeof bundle !== "string" || !bundle) return bundle;
  if (bundle.includes("_ensureContext()")) return bundle;

  const INIT_TARGET =
    'ge(this,"_playGeneration",0)}async init(){try{return this._ctx=new AudioContext,this._masterGain=this._ctx.createGain(),this._masterGain.connect(this._ctx.destination),!0}catch{return!1}}';
  const INIT_REPLACEMENT =
    'ge(this,"_playGeneration",0);ge(this,"_desiredMuted",!1);ge(this,"_desiredVolume",1)}async init(){return typeof AudioContext==="function"||typeof webkitAudioContext==="function"}_ensureContext(){if(this._ctx)return!0;try{let C=typeof AudioContext==="function"?AudioContext:webkitAudioContext;return this._ctx=new C,this._masterGain=this._ctx.createGain(),this._masterGain.gain.value=this._desiredMuted?0:this._desiredVolume,this._masterGain.connect(this._ctx.destination),!0}catch{return!1}}';

  const DECODE_TARGET =
    'async decodeAudioElement(t){let n=t.currentSrc||t.getAttribute("src");if(!n)return null;if(this._bufferCache.has(n))return this._bufferCache.get(n);if(this._failedSrcs.has(n)||!this._ctx)return null;';
  const DECODE_REPLACEMENT =
    'async decodeAudioElement(t){let n=t.currentSrc||t.getAttribute("src");if(!n)return null;if(this._bufferCache.has(n))return this._bufferCache.get(n);if(this._failedSrcs.has(n)||!this._ensureContext()||!this._ctx)return null;';

  const SCHEDULE_TARGET =
    'async schedulePlayback(t,n,r,i,o,a,l,s=1,u=Number.POSITIVE_INFINITY){if(!this._ctx||!this._masterGain||l!==this._playGeneration)return null;try{if(this._ctx.state==="suspended"&&await this._ctx.resume(),l!==this._playGeneration)return null;';
  const SCHEDULE_REPLACEMENT =
    'async schedulePlayback(t,n,r,i,o,a,l,s=1,u=Number.POSITIVE_INFINITY){if(!this._ensureContext()||!this._ctx||!this._masterGain||l!==this._playGeneration)return null;try{if(this._ctx.state==="suspended"&&(await this._ctx.resume().catch(()=>{}),this._ctx.state==="suspended")){try{window.parent&&window.parent!==window&&window.parent.postMessage({source:"hf-preview",type:"media-autoplay-blocked"},"*")}catch{}return null}if(l!==this._playGeneration)return null;';

  const VOLUME_MUTED_TARGET =
    'setVolume(t){this._masterGain&&(this._masterGain.gain.value=Math.max(0,Math.min(1,t)))}setElementVolume(t,n){let r=Math.max(0,Math.min(1,n));for(let i of this._activeSources)if(i.el===t)try{i.gainNode.gain.value=r}catch(o){M("webAudioTransport.setElementVolume",o)}}setMuted(t){this._masterGain&&(this._masterGain.gain.value=t?0:1)}';
  const VOLUME_MUTED_REPLACEMENT =
    'setVolume(t){let v=Math.max(0,Math.min(1,t));this._desiredVolume=v;this._masterGain&&(this._masterGain.gain.value=this._desiredMuted?0:v)}setElementVolume(t,n){let r=Math.max(0,Math.min(1,n));for(let i of this._activeSources)if(i.el===t)try{i.gainNode.gain.value=r}catch(o){M("webAudioTransport.setElementVolume",o)}}setMuted(t){this._desiredMuted=Boolean(t);this._masterGain&&(this._masterGain.gain.value=this._desiredMuted?0:this._desiredVolume);!this._desiredMuted&&this._ctx&&this._ctx.state==="suspended"&&this._ctx.resume().catch(()=>{})}';

  if (
    !bundle.includes(INIT_TARGET) ||
    !bundle.includes(DECODE_TARGET) ||
    !bundle.includes(SCHEDULE_TARGET) ||
    !bundle.includes(VOLUME_MUTED_TARGET)
  ) {
    return bundle;
  }

  return bundle
    .replace(INIT_TARGET, INIT_REPLACEMENT)
    .replace(DECODE_TARGET, DECODE_REPLACEMENT)
    .replace(SCHEDULE_TARGET, SCHEDULE_REPLACEMENT)
    .replace(VOLUME_MUTED_TARGET, VOLUME_MUTED_REPLACEMENT);
}

/** Load browser bundles from installed worker dependencies or the global CLI. */
export function loadVendoredRuntimeBundles() {
  const hyperframesPath = firstExisting([
    process.env.HYPERFRAMES_RUNTIME_PATH,
    resolvePackageFile("hyperframes/dist/hyperframe.runtime.iife.js"),
    resolvePackageFile("@heygen/hyperframes/dist/hyperframe.runtime.iife.js"),
    resolvePackageFile("@hyperframes/core/dist/hyperframe.runtime.iife.js"),
    "/usr/local/lib/node_modules/hyperframes/dist/hyperframe.runtime.iife.js",
  ]);
  const gsapPath = firstExisting([
    process.env.GSAP_RUNTIME_PATH,
    resolvePackageFile("gsap/dist/gsap.min.js"),
    "/usr/local/lib/node_modules/gsap/dist/gsap.min.js",
  ]);
  const threePath = firstExisting([
    process.env.THREE_RUNTIME_PATH,
    resolveThreeBuildFile("three.min.js"),
    "/usr/local/lib/node_modules/three/build/three.min.js",
  ]);

  const rawHyperframes = hyperframesPath ? readFileSync(hyperframesPath, "utf8") : "";
  return {
    hyperframes: patchPreviewRuntimeAudio(rawHyperframes),
    gsap: gsapPath ? readFileSync(gsapPath, "utf8") : "",
    three: threePath ? readFileSync(threePath, "utf8") : "",
    hyperframesPath,
    gsapPath,
    threePath,
  };
}

function scriptSrc(tag) {
  const match = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

function isRuntimeScript(tag) {
  const src = scriptSrc(tag);
  return Boolean(src && (RUNTIME_SCRIPT_RE.test(src) || GSAP_SCRIPT_RE.test(src) || THREE_SCRIPT_RE.test(src)));
}

function escapeInlineScript(bundle) {
  return String(bundle).replace(/<\/script/gi, "<\\/script");
}

/** Remove CDN/font references and inline deterministic browser bundles.
 *
 * `fontFaceStyle` (V4-3f.10): the sanitizer strips Google Fonts references,
 * which hyperframes lint's `font_family_without_font_face` rule uses to
 * exempt brand families — removing them without replacement made every
 * brand font a hard lint error. Callers must pass the replacement
 * `<style>` block produced by prepareOfflineFonts().
 *
 * GSAP embedding (V4-3f.13): the bundle is injected as a base64 data-URI
 * `src`, not a project file. A file reference (`assets/__vp_gsap.min.js`)
 * loads for lint/check (served from the project dir) but 404s during
 * RENDER — the CLI's compile stage serves the compiled dir and never copies
 * `assets/` into it — so the page script died on `gsap.timeline()` and every
 * GSAP animation was silently dropped from the final mp4. The data URI loads
 * everywhere with zero file-server dependency, and lint still sees it as an
 * external src (inlining the bundle as a script BODY trips lint's
 * non_deterministic_code rule on GSAP's own Math.random/Date.now).
 *
 * V4-3f.14: the URI carries an RFC 2397 `name=gsap.min.js` parameter so the
 * src string itself contains "gsap" — lint's `missing_gsap_script` rule
 * detects GSAP purely via `/gsap/i.test(src)`, and an opaque base64 payload
 * never matches, so jobs staged with the plain data URI failed lint with
 * "Composition uses GSAP but no GSAP script is loaded". Browsers ignore
 * unknown data-URI parameters and execute the script normally.
 */

/** Ensure a data-URI src is recognizable as GSAP by lint (`/gsap/i` on src). */
export function markGsapDataUri(uri) {
  const src = String(uri || "");
  if (!src || /gsap/i.test(src)) return src;
  // Insert a name parameter before the `base64` flag / payload.
  return src.replace(/^data:([^,]*?)(;base64)?,/i, (_match, media, flag) =>
    `data:${media};name=gsap.min.js${flag ?? ""},`);
}

/** Ensure a data-URI src is recognizable as three.js by lint (`/three/i` on
 * src). Parallel to markGsapDataUri: the opaque base64 payload of the UMD
 * bundle is not reliably detectable, so the src carries `name=three.min.js`.
 * Browsers ignore unknown data-URI parameters and execute the script. */
export function markThreeDataUri(uri) {
  const src = String(uri || "");
  if (!src || /three/i.test(src)) return src;
  return src.replace(/^data:([^,]*?)(;base64)?,/i, (_match, media, flag) =>
    `data:${media};name=three.min.js${flag ?? ""},`);
}

export function sanitizeCompositionForOffline(html, {
  hyperframesRuntime = "",
  gsapRuntime = "",
  gsapDataUri = "",
  gsapSrc = VENDORED_GSAP_ASSET_PATH,
  threeRuntime = "",
  threeDataUri = "",
  fontFaceStyle = "",
} = {}) {
  if (typeof html !== "string") return html;

  // Video Motion & three.js (Task 6 final review, I2): the sanitizer is
  // re-entrant — the stored canonical HTML is post-sanitize and carries its
  // own vendored tags, so a re-stage would re-inject ON TOP of them (1→2→3
  // data-URI copies per pass). Strip any previously injected vendored tag
  // FIRST so successive passes converge byte-exactly.
  const withoutVendored = html.replace(VENDORED_SCRIPT_TAG_RE, "");

  // I2: three.js is a ~893KB data-URI — inject it only when the composition
  // actually uses 3D (a THREE. reference, the three CDN/vendored script, or a
  // catalog data-three-* attribute), exactly like gsap is universal.
  const usesThree = /\bTHREE\.|three\.min\.js|data-three-/.test(withoutVendored);

  let sanitized = withoutVendored
    .replace(/<script\b[^>]*\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)[^>]*>[\s\S]*?<\/script\s*>/gi, (tag) => (
      isRuntimeScript(tag) ? "" : tag
    ))
    .replace(/<link\b[^>]*\bhref\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)[^>]*>/gi, (tag) => (
      GOOGLE_FONTS_RE.test(tag) ? "" : tag
    ))
    .replace(/@import\s+(?:url\(\s*)?["']?https?:\/\/fonts\.(?:googleapis|gstatic)\.com[^;\n)"']+["']?\s*\)?\s*;?/gi, "");

  // The HyperFrames CLI injects its own installed runtime at /runtime.js during
  // lint/check/render. Embedding that bundle here makes the linter inspect the
  // library source as composition code, so it is intentionally never inlined
  // (`hyperframesRuntime` stays accepted for callers that load both bundles).
  const localScripts = [];
  if (fontFaceStyle) localScripts.push(fontFaceStyle);
  const resolvedGsapUri = markGsapDataUri(gsapDataUri
    || (gsapRuntime ? `data:text/javascript;base64,${Buffer.from(String(gsapRuntime), "utf8").toString("base64")}` : ""));
  if (resolvedGsapUri) {
    // base64 is quote-safe for attribute splicing.
    localScripts.push(`<script data-vp-vendored="gsap" src="${resolvedGsapUri}"></script>`);
  }
  // three.js (Video Motion initiative): same data-URI src strategy as GSAP —
  // never inline (the UMD bundle's own Math.random trips lint's
  // non_deterministic_code rule) and never a payload asset (`__vp_*` names are
  // rejected by job-contract.js). Loads after GSAP so 3D scenes can be tweened.
  // Gated on actual 3D usage (I2): non-3D compositions stay ~893KB lighter.
  if (usesThree) {
    const resolvedThreeUri = markThreeDataUri(threeDataUri
      || (threeRuntime ? `data:text/javascript;base64,${Buffer.from(String(threeRuntime), "utf8").toString("base64")}` : ""));
    if (resolvedThreeUri) {
      localScripts.push(`<script data-vp-vendored="three" src="${resolvedThreeUri}"></script>`);
    }
  }
  if (localScripts.length === 0) return sanitized;

  const block = `${localScripts.join("\n")}\n`;
  if (/<\/head\s*>/i.test(sanitized)) return sanitized.replace(/<\/head\s*>/i, `${block}</head>`);
  return `${block}${sanitized}`;
}

// ── Offline font resolution (V4-3f.10) ─────────────────────────────
// Brand fonts arrive as Google Fonts <link>/@import URLs. The sanitizer
// must strip them (no CDN at render time), but lint requires every used
// family to have an @font-face declaration. prepareOfflineFonts()
// resolves the real woff2 files into local assets; when the network is
// unavailable it falls back to src: local() declarations, which the
// lint fixHint explicitly accepts.

function normalizeFontFamily(raw) {
  return String(raw || "")
    .replace(/\+/g, " ")
    .trim()
    .replace(/^['"]|['"]$/g, "");
}

/** Family names referenced by Google Fonts links/@imports in the HTML. */
export function extractGoogleFontFamilies(html) {
  if (typeof html !== "string") return [];
  const families = new Set();
  const specs = extractGoogleFontSpecs(html);
  for (const spec of specs) {
    for (const part of decodeURIComponent(spec).split("|")) {
      const family = normalizeFontFamily(part.split(":")[0]);
      if (family) families.add(family);
    }
  }
  return [...families];
}

/** Raw `family=` specs (weights/axes preserved) from css2 URLs in the HTML. */
export function extractGoogleFontSpecs(html) {
  if (typeof html !== "string") return [];
  const specs = [];
  const seen = new Set();
  const urlRe = /https?:\/\/fonts\.googleapis\.com\/css2?\?[^\s"'<>)]+/gi;
  for (const match of html.matchAll(urlRe)) {
    for (const spec of match[0].matchAll(/[?&]family=([^&\s"'<>)]+)/g)) {
      if (!seen.has(spec[1])) {
        seen.add(spec[1]);
        specs.push(spec[1]);
      }
    }
  }
  return specs;
}

const GENERIC_FONTS = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded', 'emoji', 'math',
  'fangsong', 'inherit', 'initial', 'unset', 'revert',
  'arial', 'helvetica', 'times new roman', 'georgia', 'courier new',
  'verdana', 'trebuchet ms', 'tahoma', 'impact', 'roboto',
  '-apple-system', 'segoe ui', 'blinkmacsystemfont',
]);

/**
 * CLI parity (hyperframes 0.7.109, cli.js:81002-81010 — V5.27 Fase D):
 * trim → strip a trailing `!important` → strip one surrounding quote →
 * trim. Rejects empty names and function-like values (`var(--x)`), which
 * the CLI never collects either. The worker preserves the author's casing
 * in the returned value (case is only lowered for the generic comparison —
 * the CLI compares case-insensitively, and `prepareOfflineFonts` covers
 * case-insensitively too).
 */
function normalizeUsedFontName(part) {
  const name = String(part ?? "")
    .trim()
    .replace(/\s*!important\s*$/i, "")
    .replace(/^['"]|['"]$/g, "")
    .trim();
  if (!name || name.includes("(") || name.includes(")")) return null;
  return name;
}

/**
 * Scan source for font purposes: <script> bodies (JS strings can mention
 * `font-family:` without using a font), HTML comments and CSS comments are
 * removed first — the CLI strips CSS comments per style block (cli.js:80983)
 * and never scans scripts for fonts. Mirrors `fontScanSource` in
 * `visttapro/supabase/functions/video-v4-steps/edgeLint.ts` (Fase B).
 */
function fontScanSource(source) {
  return String(source ?? "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
}

/** Extract all non-generic font families referenced directly in CSS or style attributes. */
export function extractCssFontFamilies(html) {
  if (typeof html !== "string") return [];
  const families = new Set();
  // CLI parity (cli.js:81007-81025, propRe `/font-family\s*:\s*([^;}{]+)/gi`):
  // the old class `([^;"}<]+)` was blind to double-quoted names
  // (`font-family: "berkeley mono"` — job 1700b4f4), so the family was never
  // seen and no @font-face was injected while the CLI flagged it.
  // @font-face blocks are excluded from the USED set exactly like the CLI
  // does (cli.js:81012) — a declaration is not a use.
  const scan = fontScanSource(html).replace(/@font-face\s*\{[^}]*\}/gi, " ");
  const declRe = /font-family\s*:\s*([^;}{]+)/gi;
  for (const match of scan.matchAll(declRe)) {
    for (const part of match[1].split(',')) {
      const name = normalizeUsedFontName(part);
      if (name && !GENERIC_FONTS.has(name.toLowerCase())) {
        families.add(name);
      }
    }
  }
  return [...families];
}

/** Inner @font-face rules with local() sources only (no <style> wrapper). */
function localFontFaceRules(families) {
  const list = Array.isArray(families) ? families.filter(Boolean) : [];
  return list.map((family) => {
    const safe = String(family).replace(/[\\"]/g, "");
    return `@font-face{font-family:'${safe}';font-style:normal;font-weight:100 900;src:local('${safe}');font-display:swap;}`;
  });
}

/** Lint-satisfying fallback: @font-face with local() sources only. */
export function localFontFaceStyle(families) {
  const blocks = localFontFaceRules(families);
  if (blocks.length === 0) return "";
  return `<style data-vp-fonts="local">${blocks.join("")}</style>`;
}

function sha1(text) {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

async function fetchWithTimeout(fetchImpl, url, { timeoutMs = 8000, headers = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { signal: controller.signal, headers });
  } finally {
    clearTimeout(timer);
  }
}

// css2 responses group @font-face blocks under a `/* subset */` comment.
// Only the latin subset is needed for PT/EN copy (U+0000–00FF coverage).
function parseCss2LatinFaces(css) {
  const faces = [];
  const chunks = String(css).split(/\/\*\s*([a-z0-9-]+)\s*\*\//gi);
  // chunks: [pre, subset1, css1, subset2, css2, ...]
  for (let i = 1; i + 1 < chunks.length; i += 2) {
    const subset = chunks[i].toLowerCase();
    if (subset !== "latin") continue;
    for (const block of chunks[i + 1].matchAll(/@font-face\s*\{[^}]*\}/g)) {
      const body = block[0];
      const urlMatch = body.match(/src\s*:\s*url\(\s*(https:\/\/fonts\.gstatic\.com\/[^)\s]+)/i);
      const weightMatch = body.match(/font-weight\s*:\s*([^;]+);/i);
      const styleMatch = body.match(/font-style\s*:\s*([^;]+);/i);
      const familyMatch = body.match(/font-family\s*:\s*([^;]+);/i);
      if (!urlMatch) continue;
      faces.push({
        url: urlMatch[1],
        weight: (weightMatch?.[1] || "400").trim(),
        style: (styleMatch?.[1] || "normal").trim(),
        family: (familyMatch?.[1] || "").trim().replace(/^['"]|['"]$/g, ""),
      });
    }
  }
  return faces;
}

/**
 * @typedef {object} PrepareOfflineFontsOptions
 * @property {string} jobDir Job directory (assets/ receives the woff2 files).
 * @property {string} [cacheDir] Shared font cache across jobs.
 * @property {(url: string, init?: unknown) => Promise<{ ok: boolean, status: number, text: () => Promise<string>, arrayBuffer: () => Promise<ArrayBuffer> }>} [fetchImpl]
 * @property {number} [timeoutMs]
 * @property {(message: string) => void} [log]
 */

/**
 * Resolve Google Fonts used by the composition into local woff2 assets.
 *
 * Returns `{ style }` — a `<style data-vp-fonts>` block with @font-face
 * declarations pointing at `assets/vp-font-*.woff2` files written into
 * `jobDir/assets/` (served by the preview asset route), or local()-only
 * fallback declarations when resolution fails. Never throws.
 *
 * V5.23 invariant: EVERY family in the returned `families` union leaves
 * here with >= 1 @font-face in `style`. Downloaded faces keep their exact
 * css2 names; any family without a face (CSS-only families absent from the
 * <link>, failed specs, empty latin subsets) gets a local() declaration,
 * which the lint fixHint explicitly accepts. Partial coverage without the
 * local() complement was the HYPERFRAMES_LINT_FAILED
 * [font_family_without_font_face] class (Plus Jakarta Sans / Jakarta).
 *
 * @param {string} html
 * @param {PrepareOfflineFontsOptions} [options]
 */
export async function prepareOfflineFonts(html, {
  jobDir,
  cacheDir,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  log = () => {},
} = {}) {
  const googleFamilies = extractGoogleFontFamilies(html);
  const cssFamilies = extractCssFontFamilies(html);
  const families = [...new Set([...googleFamilies, ...cssFamilies])];
  if (families.length === 0) return { style: "", families: [] };

  const specs = extractGoogleFontSpecs(html);
  if (specs.length === 0) {
    return { style: localFontFaceStyle(families), families };
  }
  const ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
  const faces = [];
  try {
    const assetsDir = join(jobDir, "assets");
    mkdirSync(assetsDir, { recursive: true });

    // V5.23: resolve each spec in isolation — one failing family falls back
    // to local() below instead of discarding the faces already resolved.
    for (const spec of specs) {
      try {
        const cssUrl = `https://fonts.googleapis.com/css2?family=${spec}&display=swap`;
        const cssRes = await fetchWithTimeout(fetchImpl, cssUrl, { timeoutMs, headers: { "user-agent": ua } });
        if (!cssRes.ok) throw new Error(`css2 ${cssRes.status}`);
        const latin = parseCss2LatinFaces(await cssRes.text());
        for (const face of latin) {
          const hash = sha1(face.url);
          const assetName = `vp-font-${hash}.woff2`;
          const assetPath = join(assetsDir, assetName);
          if (!existsSync(assetPath)) {
            const cachePath = cacheDir ? join(cacheDir, assetName) : null;
            if (cachePath && existsSync(cachePath)) {
              copyFileSync(cachePath, assetPath);
            } else {
              const fontRes = await fetchWithTimeout(fetchImpl, face.url, { timeoutMs, headers: { "user-agent": ua } });
              if (!fontRes.ok) throw new Error(`woff2 ${fontRes.status}`);
              const buf = Buffer.from(await fontRes.arrayBuffer());
              if (cachePath) {
                mkdirSync(cacheDir, { recursive: true });
                writeFileSync(cachePath, buf);
              }
              writeFileSync(assetPath, buf);
            }
          }
          faces.push({ ...face, src: `assets/${assetName}` });
        }
      } catch (err) {
        log(`[worker] offline font resolution failed for spec (${err?.message ?? err}) — using local() fallback for its families`);
      }
    }
  } catch (err) {
    log(`[worker] offline font resolution failed (${err?.message ?? err}) — using local() fallback`);
    return { style: localFontFaceStyle(families), families };
  }

  if (faces.length === 0) return { style: localFontFaceStyle(families), families };

  // css2 responses carry the exact family name per @font-face block —
  // keep it (normalized) so declarations match the composition's usage.
  const named = faces.map((face) => {
    const family = (face.family && normalizeFontFamily(face.family)) || families[0];
    const safe = String(family).replace(/[\\"]/g, "");
    return {
      family,
      rule: `@font-face{font-family:'${safe}';font-display:swap;font-style:${face.style};font-weight:${face.weight};src:url('${face.src}') format('woff2');}`,
    };
  });
  // V5.23: complement — families used in CSS but absent from the <link>
  // (or whose spec failed) still need a declaration after the sanitizer
  // strips the Google references, or lint hard-fails the build.
  const covered = new Set(named.map((n) => String(n.family).toLowerCase()));
  const uncovered = families.filter((family) => !covered.has(String(family).toLowerCase()));
  const rules = [...named.map((n) => n.rule), ...localFontFaceRules(uncovered)];
  return { style: `<style data-vp-fonts="resolved">${rules.join("")}</style>`, families };
}

function findingList(section) {
  if (!section || typeof section !== "object") return [];
  const value = section.findings ?? section.errors ?? [];
  return Array.isArray(value) ? value : [];
}

function sectionIsOk(section) {
  if (!section || typeof section !== "object") return true;
  return section.ok !== false && findingList(section).every((finding) => finding?.severity !== "error");
}

function findingUrl(finding) {
  if (typeof finding?.url === "string") return finding.url;
  const match = typeof finding?.message === "string" ? finding.message.match(/https?:\/\/[^\s'"<>]+/i) : null;
  return match?.[0] ?? "";
}

function isTolerableNetworkFinding(finding) {
  const code = String(finding?.code ?? "").toLowerCase();
  if (code !== "request_failed" && code !== "http_error") return false;
  return /^https?:\/\//i.test(findingUrl(finding));
}

/** Classify a HyperFrames --json check envelope without hiding JS errors. */
export function classifyCheckEnvelope(envelope) {
  const version = String(envelope?._meta?.version ?? "unknown");
  const sectionNames = ["lint", "layout", "runtime", "motion", "contrast", "snapshots"];
  const tolerated = [];
  const fatal = [];
  const warnings = [];
  const sectionStatuses = {};

  for (const name of sectionNames) {
    const section = envelope?.[name];
    const present = Boolean(section && typeof section === "object");
    const findings = findingList(section);
    const errorFindings = findings.filter((finding) => finding?.severity === "error");
    const sectionTolerated = name === "runtime"
      ? errorFindings.filter(isTolerableNetworkFinding)
      : [];
    const sectionFatal = errorFindings.filter((finding) => !sectionTolerated.includes(finding));

    tolerated.push(...sectionTolerated);
    warnings.push(...sectionTolerated);
    warnings.push(...findings.filter((finding) => finding?.severity === "warning" || finding?.severity === "info"));

    if (section?.ok === false && sectionFatal.length === 0 && sectionTolerated.length === 0) {
      sectionFatal.push({
        code: `${name}_unknown_failure`,
        severity: "error",
        message: `HyperFrames reported ${name}.ok=false without a finding`,
        version,
      });
    }
    fatal.push(...sectionFatal);
    sectionStatuses[name] = {
      present,
      ok: sectionFatal.length === 0,
    };
  }

  // Older CLI envelopes expose runtimeFindings at the top level. Keep reading
  // them, but do not make the presence of a legacy section mandatory.
  const legacyRuntimeFindings = Array.isArray(envelope?.runtimeFindings) ? envelope.runtimeFindings : [];
  const legacyErrors = legacyRuntimeFindings.filter((finding) => finding?.severity === "error");
  const legacyTolerated = legacyErrors.filter(isTolerableNetworkFinding);
  tolerated.push(...legacyTolerated);
  warnings.push(...legacyTolerated);
  fatal.push(...legacyErrors.filter((finding) => !legacyTolerated.includes(finding)));
  warnings.push(...legacyRuntimeFindings.filter((finding) => finding?.severity === "warning" || finding?.severity === "info"));

  const unknown = [];
  if (envelope?.ok === false && fatal.length === 0) {
    unknown.push({
      code: "check_result_unknown",
      severity: "warning",
      message: "HyperFrames reported ok=false without a known error finding",
      version,
    });
  }
  warnings.push(...unknown);

  return {
    ok: fatal.length === 0,
    version,
    sections: sectionStatuses,
    lintOk: sectionStatuses.lint.ok,
    layoutOk: sectionStatuses.layout.ok,
    runtimeOk: sectionStatuses.runtime.ok,
    motionOk: sectionStatuses.motion.ok,
    contrastOk: sectionStatuses.contrast.ok,
    snapshotsOk: sectionStatuses.snapshots.ok,
    tolerated,
    fatal,
    unknown,
    warnings,
  };
}

function tryParseJson(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** Extract the first balanced JSON object from CLI output with log chatter. */
export function extractCheckJson(output) {
  if (output && typeof output === "object") return output;
  const text = String(output ?? "").trim();
  if (!text) return null;
  const direct = tryParseJson(text);
  if (direct) return direct;

  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParseJson(text.slice(start, i + 1));
          if (parsed && (parsed.lint || parsed.layout || parsed.runtime || parsed.ok !== undefined)) return parsed;
          break;
        }
      }
    }
  }
  return null;
}
