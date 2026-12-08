import { NextResponse } from 'next/server';
import { buildRateLimitHeaders, checkRateLimit, getClientIp } from '@/lib/server/rateLimiter';
import { verifySupabaseUser } from '@/lib/server/supabaseAuth';

/**
 * POST /api/v1/audio/transcriptions
 * JWT-authenticated Speech-to-Text proxy (Groq whisper-large-v3 + Gemini audio fallback).
 */
export async function POST(request: Request) {
  const user = await verifySupabaseUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Autentikasi Supabase diperlukan.' }, { status: 401 });
  }

  const sttLimit = user.isAnonymous ? 15 : 30;
  const rateLimit = checkRateLimit(`stt:${user.userId}:${getClientIp(request)}`, sttLimit, 60000);
  if (!rateLimit.isAllowed) {
    return NextResponse.json(
      { error: 'Batas kuota transkripsi audio terlampaui. Silakan tunggu sebentar.' },
      { status: 429, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  try {
    const formData = await request.formData();
    const file = formData.get('file');

    if (!file || typeof file === 'string') {
      return NextResponse.json(
        { error: 'File audio tidak ditemukan dalam request (multipart/form-data).' },
        { status: 400 }
      );
    }

    const audioBlob = file as Blob;
    if (audioBlob.size === 0) {
      return NextResponse.json({ error: 'Rekaman suara kosong.' }, { status: 400 });
    }
    if (audioBlob.size > 10 * 1024 * 1024) {
      return NextResponse.json(
        { error: 'Ukuran file audio melebihi batas maksimum (10 MB).' },
        { status: 413 }
      );
    }

    const mime = (audioBlob.type || '').toLowerCase();
    const allowedMimes = new Set([
      '',
      'application/octet-stream',
      'audio/wav',
      'audio/wave',
      'audio/x-wav',
      'audio/mpeg',
      'audio/mp3',
      'audio/mp4',
      'audio/webm',
      'audio/ogg',
    ]);
    if (!allowedMimes.has(mime)) {
      return NextResponse.json({ error: 'Tipe file audio tidak didukung.' }, { status: 400 });
    }

    const rawLanguage = formData.get('language');
    const language =
      typeof rawLanguage === 'string' && rawLanguage.trim()
        ? rawLanguage.trim().toLowerCase()
        : 'en';
    if (!['en', 'id', 'auto'].includes(language)) {
      return NextResponse.json({ error: 'Parameter bahasa tidak valid.' }, { status: 400 });
    }
    const isAutoLang = language === 'auto';
    const groqKey = process.env.GROQ_API_KEY?.trim();

    if (groqKey) {
      try {
        const groqFormData = new FormData();
        groqFormData.append('file', audioBlob, 'audio.wav');
        groqFormData.append('model', 'whisper-large-v3');
        if (!isAutoLang) {
          groqFormData.append('language', language);
        }
        groqFormData.append('response_format', 'json');

        const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          signal: AbortSignal.timeout(6500),
          headers: { Authorization: `Bearer ${groqKey}` },
          body: groqFormData,
        });

        if (groqRes.ok) {
          const data = (await groqRes.json()) as { text?: string };
          return NextResponse.json(
            { text: (data.text || '').trim(), provider: 'groq-whisper' },
            { headers: buildRateLimitHeaders(rateLimit) }
          );
        }
      } catch (whisperErr) {
        console.warn('[Groq Whisper] Proxy error, trying fallback:', whisperErr instanceof Error ? whisperErr.message : 'unknown');
      }
    }

    const geminiKey = process.env.GEMINI_API_KEY?.trim();
    if (geminiKey) {
      try {
        const base64Audio = Buffer.from(await audioBlob.arrayBuffer()).toString('base64');
        const geminiRes = await fetch(
          'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
          {
            method: 'POST',
            signal: AbortSignal.timeout(6500),
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': geminiKey,
            },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    {
                      text: isAutoLang
                          ? 'Transcribe the exact spoken words verbatim, preserving any mix of Indonesian and English accurately. Return ONLY the transcript text.'
                          : 'Transcribe the exact spoken words verbatim. Return ONLY the transcript text.',
                    },
                    { inlineData: { mimeType: 'audio/wav', data: base64Audio } },
                  ],
                },
              ],
            }),
          }
        );

        if (geminiRes.ok) {
          const gemJson = (await geminiRes.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const text = gemJson.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
          return NextResponse.json(
            { text, provider: 'gemini-audio' },
            { headers: buildRateLimitHeaders(rateLimit) }
          );
        }
      } catch (gemErr) {
        console.warn('[Gemini STT] Fallback failed:', gemErr instanceof Error ? gemErr.message : 'unknown');
      }
    }

    return NextResponse.json(
      { error: 'Layanan transkripsi suara cloud sedang tidak tersedia.' },
      { status: 503 }
    );
  } catch (error) {
    console.error('Error in audio transcription API:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Gagal memproses transkripsi audio.' }, { status: 500 });
  }
}
