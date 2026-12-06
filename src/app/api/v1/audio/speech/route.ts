import { NextResponse } from 'next/server';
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

interface SpeechRequestBody {
  input?: string;
  text?: string;
  targetAccent?: string;
  speed?: number;
  voice?: string;
  model?: string;
}

/**
 * POST /api/v1/audio/speech
 * JWT-authenticated TTS proxy using OpenRouter (falls back cleanly with 503 so mobile uses device TTS).
 */
export async function POST(request: Request) {
  const user = await verifySupabaseUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Autentikasi Supabase diperlukan.' }, { status: 401 });
  }

  const rateLimit = checkRateLimit(`tts:${user.userId}:${getClientIp(request)}`, 40, 60000);
  if (!rateLimit.isAllowed) {
    return NextResponse.json(
      { error: 'Batas kuota audio TTS terlampaui.' },
      { status: 429, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  try {
    const body = (await request.json().catch(() => ({}))) as SpeechRequestBody;
    const rawInput = body.input || body.text || '';
    if (!rawInput.trim()) {
      return NextResponse.json({ error: "Field 'input' must not be empty" }, { status: 400 });
    }

    const cleanText = rawInput.replace(/[*#_~]/g, ' ').substring(0, 500).trim();
    const targetAccent = ['us', 'uk', 'au'].includes(body.targetAccent || '') ? body.targetAccent! : 'us';
    const speed = Math.max(0.65, Math.min(1.5, Number(body.speed) || 1.0));

    const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();
    if (!openRouterKey) {
      return NextResponse.json(
        { error: 'Cloud TTS key belum dikonfigurasi. Gunakan device TTS.' },
        { status: 503 }
      );
    }

    const chosenModel = body.model || process.env.OPENROUTER_TTS_MODEL || 'heygen/heygen-voice-1-turbo:free';
    const isHeyGen = chosenModel.includes('heygen');
    const accentVoice =
      targetAccent === 'uk' ? 'george' : targetAccent === 'au' ? 'liam' : body.voice || 'nadine';

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    try {
      const requestPayload = isHeyGen
        ? {
            model: chosenModel,
            input: cleanText,
            voice: accentVoice,
            response_format: 'pcm',
          }
        : {
            model: chosenModel,
            input: cleanText,
            voice: accentVoice,
            response_format: 'mp3',
            speed,
          };

      const openRouterRes = await fetch('https://openrouter.ai/api/v1/audio/speech', {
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

      clearTimeout(timeoutId);

      if (openRouterRes.ok) {
        const rawBuffer = Buffer.from(await openRouterRes.arrayBuffer());
        if (rawBuffer.byteLength > 0) {
          const audioBuffer = isHeyGen ? addWavHeader(rawBuffer) : rawBuffer;
          return new Response(audioBuffer as unknown as BodyInit, {
            status: 200,
            headers: {
              'Content-Type': isHeyGen ? 'audio/wav' : 'audio/mpeg',
              'X-Accent': targetAccent,
              ...buildRateLimitHeaders(rateLimit),
            },
          });
        }
      }
    } catch (orErr) {
      clearTimeout(timeoutId);
      console.warn('[OpenRouter Speech] Error:', orErr);
    }

    return NextResponse.json(
      { error: 'Layanan Cloud TTS sedang sibuk. Gunakan device TTS.' },
      { status: 503 }
    );
  } catch (error) {
    console.error('[/api/v1/audio/speech] Error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

export async function GET() {
  return NextResponse.json({
    status: 'online',
    service: 'Fluenzy Cloud TTS Proxy',
    mode: 'JWT Authenticated',
  });
}
