import { NextResponse } from 'next/server';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { buildRateLimitHeaders, checkRateLimit, getClientIp } from '@/lib/server/rateLimiter';
import { verifySupabaseUser } from '@/lib/server/supabaseAuth';

function addWavHeader(pcmBuffer: Buffer, sampleRate = 44100, numChannels = 1, bitDepth = 16): Buffer {
  const byteRate = (sampleRate * numChannels * bitDepth) / 8;
  const blockAlign = (numChannels * bitDepth) / 8;
  const dataSize = pcmBuffer.length;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

function resolveEdgeVoice(params: {
  lang: 'en' | 'id';
  targetAccent: 'us' | 'uk' | 'au';
  voiceGender: 'male' | 'female';
}): string {
  const { lang, targetAccent, voiceGender } = params;
  if (lang === 'id') {
    return voiceGender === 'female' ? 'id-ID-GadisNeural' : 'id-ID-ArdiNeural';
  }
  switch (targetAccent) {
    case 'uk':
      return voiceGender === 'female' ? 'en-GB-SoniaNeural' : 'en-GB-RyanNeural';
    case 'au':
      return voiceGender === 'female'
        ? 'en-AU-NatashaNeural'
        : 'en-AU-WilliamMultilingualNeural';
    case 'us':
    default:
      return voiceGender === 'female'
        ? 'en-US-AriaNeural'
        : 'en-US-AndrewMultilingualNeural';
  }
}

function toEdgeRatePercent(speed: number): string {
  const pct = Math.round((speed - 1.0) * 100);
  const clamped = Math.max(-35, Math.min(25, pct));
  return `${clamped >= 0 ? '+' : ''}${clamped}%`;
}

function escapeSsmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function synthesizeWithEdgeTts(params: {
  text: string;
  voice: string;
  ratePct: string;
}): Promise<Buffer | null> {
  if (process.env.DISABLE_EDGE_TTS === '1') {
    return null;
  }

  const tts = new MsEdgeTTS({
    connectionTimeoutMs: 4000,
    synthesisTimeoutMs: 6000,
  });

  try {
    const synthesisPromise = (async () => {
      await tts.setMetadata(params.voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(escapeSsmlText(params.text), {
        rate: params.ratePct,
      });

      const chunks: Buffer[] = [];
      for await (const chunk of audioStream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const buffer = Buffer.concat(chunks);
      return buffer.byteLength > 0 ? buffer : null;
    })();

    const timeoutPromise = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), 5000)
    );

    return await Promise.race([synthesisPromise, timeoutPromise]);
  } catch (err) {
    console.warn('[Edge Neural TTS] Unavailable:', err);
    return null;
  } finally {
    try {
      tts.close();
    } catch {
      // ignore close errors
    }
  }
}

async function synthesizeWithGroqOrpheus(params: {
  text: string;
  voiceGender: 'male' | 'female';
}): Promise<Buffer | null> {
  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (!groqKey || params.text.length > 200) {
    return null;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 7000);
  try {
    const voice = params.voiceGender === 'female' ? 'hannah' : 'troy';
    const res = await fetch('https://api.groq.com/openai/v1/audio/speech', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'canopylabs/orpheus-v1-english',
        input: params.text,
        voice,
        response_format: 'wav',
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.byteLength > 0 ? buf : null;
  } catch (err) {
    console.warn('[Groq Orpheus TTS] Fallback failed:', err);
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function synthesizeWithOpenRouter(params: {
  text: string;
  targetAccent: 'us' | 'uk' | 'au';
  speed: number;
  preferredModel?: string;
  preferredVoice?: string;
}): Promise<{ buffer: Buffer; contentType: string; provider: string } | null> {
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!openRouterKey) {
    return null;
  }

  const allowedModels = new Set(['fish-audio/s3-pro:free', 'heygen/heygen-voice-turbo']);
  const safePreferred =
    params.preferredModel && allowedModels.has(params.preferredModel)
      ? params.preferredModel
      : undefined;
  const models = safePreferred
    ? [safePreferred]
    : ['fish-audio/s3-pro:free', 'heygen/heygen-voice-turbo'];

  const accentVoice =
    params.targetAccent === 'uk'
      ? 'george'
      : params.targetAccent === 'au'
        ? 'liam'
        : params.preferredVoice || 'nadine';

  for (const currentModel of models) {
    const isHeyGen = currentModel.includes('heygen');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 7000);
    try {
      const requestPayload = isHeyGen
        ? {
            model: currentModel,
            input: params.text,
            voice: accentVoice,
            response_format: 'pcm',
          }
        : {
            model: currentModel,
            input: params.text,
            voice: accentVoice,
            response_format: 'mp3',
            speed: params.speed,
          };

      const res = await fetch('https://openrouter.ai/api/v1/audio/speech', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${openRouterKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://fluenzy.app',
          'X-Title': 'Fluenzy AI English Learning',
        },
        body: JSON.stringify(requestPayload),
        signal: controller.signal,
      });

      if (res.ok) {
        const raw = Buffer.from(await res.arrayBuffer());
        if (raw.byteLength > 0) {
          return {
            buffer: isHeyGen ? addWavHeader(raw) : raw,
            contentType: isHeyGen ? 'audio/wav' : 'audio/mpeg',
            provider: isHeyGen ? 'openrouter-heygen' : 'openrouter-fish',
          };
        }
      }
    } catch (err) {
      console.warn(`[OpenRouter TTS ${currentModel}] Failed:`, err);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  return null;
}

/**
 * POST /api/v1/audio/speech
 * Multi-tier JWT-authenticated TTS proxy:
 * 1) Edge Neural Voices (US/UK/AU/ID) -> 2) Groq Orpheus (EN) -> 3) OpenRouter Audio
 */
export async function POST(request: Request) {
  const user = await verifySupabaseUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Autentikasi Supabase diperlukan.' }, { status: 401 });
  }

  const limit = user.isAnonymous ? 20 : 40;
  const rateLimit = checkRateLimit(`tts:${user.userId}:${getClientIp(request)}`, limit, 60000);
  if (!rateLimit.isAllowed) {
    return NextResponse.json(
      { error: 'Batas kuota audio TTS terlampaui.' },
      { status: 429, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  try {
    const rawBody: unknown = await request.json().catch(() => null);
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return NextResponse.json({ error: 'Format JSON tidak valid.' }, { status: 400 });
    }
    const body = rawBody as Record<string, unknown>;
    const rawInput =
      typeof body.input === 'string'
        ? body.input
        : typeof body.text === 'string'
          ? body.text
          : null;
    if (!rawInput || !rawInput.trim()) {
      return NextResponse.json({ error: "Field 'input' must be a non-empty string" }, { status: 400 });
    }

    const cleanText = rawInput.replace(/[*#_~]/g, ' ').substring(0, 500).trim();
    const lang: 'en' | 'id' = body.lang === 'id' ? 'id' : 'en';
    const rawAccent = typeof body.targetAccent === 'string' ? body.targetAccent : '';
    const targetAccent: 'us' | 'uk' | 'au' = ['us', 'uk', 'au'].includes(rawAccent)
      ? (rawAccent as 'us' | 'uk' | 'au')
      : 'us';
    const voiceGender: 'male' | 'female' = body.voiceGender === 'female' ? 'female' : 'male';
    const speed = Math.max(0.65, Math.min(1.25, Number(body.speed) || 1.0));
    const safeVoice = typeof body.voice === 'string' ? body.voice.trim().slice(0, 40) : undefined;

    // Tier 1: Microsoft Edge Neural TTS
    const edgeVoice = resolveEdgeVoice({ lang, targetAccent, voiceGender });
    const edgeBuffer = await synthesizeWithEdgeTts({
      text: cleanText,
      voice: edgeVoice,
      ratePct: toEdgeRatePercent(speed),
    });
    if (edgeBuffer) {
      return new Response(edgeBuffer as unknown as BodyInit, {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'X-TTS-Provider': 'edge-neural',
          'X-Accent': targetAccent,
          'Cache-Control': 'private, max-age=86400',
          ...buildRateLimitHeaders(rateLimit),
        },
      });
    }

    // Tier 2: Groq Orpheus (English only, max 200 chars)
    if (lang === 'en') {
      const groqBuffer = await synthesizeWithGroqOrpheus({ text: cleanText, voiceGender });
      if (groqBuffer) {
        return new Response(groqBuffer as unknown as BodyInit, {
          status: 200,
          headers: {
            'Content-Type': 'audio/wav',
            'X-TTS-Provider': 'groq-orpheus',
            'X-Accent': targetAccent,
            'Cache-Control': 'private, max-age=86400',
            ...buildRateLimitHeaders(rateLimit),
          },
        });
      }
    }

    // Tier 3: OpenRouter Audio
    const openRouterResult = await synthesizeWithOpenRouter({
      text: cleanText,
      targetAccent,
      speed,
      preferredModel: process.env.OPENROUTER_TTS_MODEL?.trim() || undefined,
      preferredVoice: safeVoice,
    });
    if (openRouterResult) {
      return new Response(openRouterResult.buffer as unknown as BodyInit, {
        status: 200,
        headers: {
          'Content-Type': openRouterResult.contentType,
          'X-TTS-Provider': openRouterResult.provider,
          'X-Accent': targetAccent,
          'Cache-Control': 'private, max-age=86400',
          ...buildRateLimitHeaders(rateLimit),
        },
      });
    }

    return NextResponse.json(
      { error: 'Layanan Cloud TTS sedang tidak tersedia. Gunakan device TTS.' },
      { status: 503 }
    );
  } catch (error) {
    console.error('[/api/v1/audio/speech] Error:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
