/**
 * googleTtsClient.ts — Official Google Gemini REST TTS client (`gemini-3.8-flash-tts`)
 * for `video-v4-audio`, `video-voice`, and the vendored worker `llm-step` runner.
 *
 * Dual-runtime pure TypeScript (no Deno-only APIs, no parameter properties):
 * runs identically in Deno Edge Functions and Node.js (>=22.18 type stripping).
 *
 * Verified live against Google AI Studio REST API:
 *   POST https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent
 *   - Returns base64 `audio/wav` (`RIFF....WAVE`) or raw PCM16 (`audio/pcm;rate=24000`).
 *   - `systemInstruction` MUST NOT be sent (model rejects it with HTTP 400
 *     `Developer instruction is not enabled for this model`).
 */
import { createRespanFetch } from '../_shared/respanTracing.ts';
import { mapLangToVoiceProfile, mapVoiceToStyleProfile } from '../video-voice/logic.ts';

export const GOOGLE_GEMINI_TTS_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_GOOGLE_TTS_MODEL = 'gemini-3.8-flash-tts';

const DEFAULT_SAMPLE_RATE = 24_000;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 30_000;
const TRANSIENT_RETRY_DELAY_MS = 2_000;

export function resolveGoogleVoiceName(lang: string, voiceName?: string): string {
  const explicit = mapVoiceToStyleProfile(voiceName);
  if (explicit) return explicit.voice_name;
  return mapLangToVoiceProfile(lang).voice_name;
}

export interface GoogleTtsRequestBody {
  contents: Array<{ role: 'user'; parts: Array<{ text: string }> }>;
  generationConfig: {
    responseModalities: ['AUDIO'];
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: string;
        };
      };
    };
  };
}

export function buildGoogleTtsRequest(args: {
  text: string;
  lang: string;
  voiceName?: string;
}): { body: GoogleTtsRequestBody; voiceName: string } {
  const resolvedVoice = resolveGoogleVoiceName(args.lang, args.voiceName);
  return {
    voiceName: resolvedVoice,
    body: {
      contents: [{ role: 'user', parts: [{ text: String(args.text ?? '').trim() }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: resolvedVoice,
            },
          },
        },
      },
    },
  };
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = String(b64 ?? '').replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isRiffWave(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  );
}

function writeAscii(buf: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    buf[offset + i] = text.charCodeAt(i);
  }
}

function writeU32Le(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

function writeU16Le(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
}

/**
 * Wraps raw signed 16-bit little-endian PCM bytes in a canonical 44-byte
 * RIFF/WAVE header so `audioMeasure.ts` can certify exact sample counts.
 */
export function wrapPcm16AsWav(
  pcmBytes: Uint8Array,
  sampleRate = DEFAULT_SAMPLE_RATE,
  channels = 1,
): Uint8Array {
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcmBytes.byteLength;
  const out = new Uint8Array(44 + dataSize);

  writeAscii(out, 0, 'RIFF');
  writeU32Le(out, 4, 36 + dataSize);
  writeAscii(out, 8, 'WAVE');
  writeAscii(out, 12, 'fmt ');
  writeU32Le(out, 16, 16); // PCM fmt chunk size
  writeU16Le(out, 20, 1); // audioFormat = 1 (PCM)
  writeU16Le(out, 22, channels);
  writeU32Le(out, 24, sampleRate);
  writeU32Le(out, 28, byteRate);
  writeU16Le(out, 32, blockAlign);
  writeU16Le(out, 34, bitsPerSample);
  writeAscii(out, 36, 'data');
  writeU32Le(out, 40, dataSize);
  out.set(pcmBytes, 44);
  return out;
}

function parseSampleRateFromMime(mimeType: string): number {
  const match = /;?\s*rate=(\d+)/i.exec(mimeType);
  if (!match) return DEFAULT_SAMPLE_RATE;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 8000 && parsed <= 192_000
    ? parsed
    : DEFAULT_SAMPLE_RATE;
}

function normalizeMime(mimeType: string): string {
  const base = (mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (base === 'audio/x-wav' || base === 'audio/wave') return 'audio/wav';
  if (base === 'audio/x-mpeg' || base === 'audio/mp3') return 'audio/mpeg';
  return base || 'audio/wav';
}

export type GoogleTtsResult =
  | { ok: true; bytes: Uint8Array; contentType: string; model: string; voiceName: string }
  | { ok: false; error: string; retriable: boolean; status?: number };

export async function synthesizeGoogleTts(args: {
  fetchImpl: typeof fetch;
  apiKey: string;
  text: string;
  lang: string;
  voiceName?: string;
  model?: string;
  apiBase?: string;
  deadlineMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
}): Promise<GoogleTtsResult> {
  const apiKey = String(args.apiKey ?? '').trim();
  if (!apiKey) {
    return { ok: false, error: 'GEMINI_API_KEY_MISSING', retriable: true };
  }
  const cleanText = String(args.text ?? '').trim();
  if (!cleanText) {
    return { ok: false, error: 'EMPTY_TEXT', retriable: false };
  }

  const model = (args.model ?? '').trim() || DEFAULT_GOOGLE_TTS_MODEL;
  const apiBase = (args.apiBase ?? GOOGLE_GEMINI_TTS_API_BASE).replace(/\/+$/, '');
  const endpoint = `${apiBase}/models/${encodeURIComponent(model)}:generateContent`;
  const { body, voiceName } = buildGoogleTtsRequest({
    text: cleanText,
    lang: args.lang,
    voiceName: args.voiceName,
  });

  const maxRetries = Math.max(0, args.maxRetries ?? 1);
  const nowFn = args.now ?? Date.now;
  const sleepFn = args.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const remaining = args.deadlineMs == null ? DEFAULT_ATTEMPT_TIMEOUT_MS : args.deadlineMs - nowFn();
    if (remaining <= 0) {
      return { ok: false, error: 'TTS_BUDGET_EXHAUSTED', retriable: false };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(DEFAULT_ATTEMPT_TIMEOUT_MS, remaining));

    try {
      const tracedFetch = createRespanFetch(args.fetchImpl, { name: 'video.tts.google' });
      const res = await tracedFetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const rawText = await res.text();
      if (res.status === 429 || res.status >= 500) {
        if (attempt < maxRetries) {
          const delay = TRANSIENT_RETRY_DELAY_MS * (attempt + 1);
          if (args.deadlineMs == null || nowFn() + delay < args.deadlineMs) {
            await sleepFn(delay);
            continue;
          }
        }
        return {
          ok: false,
          error: `Google TTS HTTP ${res.status}: ${rawText.slice(0, 160)}`,
          retriable: true,
          status: res.status,
        };
      }

      if (!res.ok) {
        return {
          ok: false,
          error: `Google TTS HTTP ${res.status}: ${rawText.slice(0, 160)}`,
          retriable: false,
          status: res.status,
        };
      }

      let payload: {
        candidates?: Array<{
          content?: {
            parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }>;
          };
        }>;
      };
      try {
        payload = JSON.parse(rawText);
      } catch {
        return { ok: false, error: 'Google TTS returned invalid JSON', retriable: true };
      }

      const inlinePart = payload.candidates?.[0]?.content?.parts?.find(
        (p) => typeof p?.inlineData?.data === 'string' && p.inlineData.data.length > 0,
      );
      if (!inlinePart?.inlineData?.data) {
        return { ok: false, error: 'Google TTS returned no audio inlineData', retriable: true };
      }

      const rawMime = String(inlinePart.inlineData.mimeType ?? '');
      const decoded = decodeBase64ToBytes(inlinePart.inlineData.data);
      let bytes = decoded;
      let contentType = normalizeMime(rawMime);

      if (isRiffWave(decoded)) {
        contentType = 'audio/wav';
      } else if (/^audio\/(?:l16|pcm)/i.test(rawMime)) {
        const rate = parseSampleRateFromMime(rawMime);
        bytes = wrapPcm16AsWav(decoded, rate, 1);
        contentType = 'audio/wav';
      }

      return { ok: true, bytes, contentType, model, voiceName };
    } catch (err) {
      if (attempt < maxRetries) {
        const delay = TRANSIENT_RETRY_DELAY_MS * (attempt + 1);
        if (args.deadlineMs == null || nowFn() + delay < args.deadlineMs) {
          await sleepFn(delay);
          continue;
        }
      }
      const msg = (err as Error)?.message ?? String(err);
      return { ok: false, error: `Google TTS network error: ${msg.slice(0, 160)}`, retriable: true };
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, error: 'Google TTS failed', retriable: true };
}
