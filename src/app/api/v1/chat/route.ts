import { NextResponse } from 'next/server';
import { buildRateLimitHeaders, checkRateLimit, getClientIp } from '@/lib/server/rateLimiter';
import { verifySupabaseUser } from '@/lib/server/supabaseAuth';

interface ChatTurnMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface GuidedChatResponse {
  reply: string;
  hintIndonesian: string;
  correction: string | null;
  suggestedReplies: string[];
  challengeType: 'conversation' | 'translate_to_en' | 'vocab_meaning';
}

function normalizeChallengeType(
  raw: unknown
): 'conversation' | 'translate_to_en' | 'vocab_meaning' {
  if (raw === 'translate_to_en' || raw === 'vocab_meaning') return raw;
  return 'conversation';
}

function normalizeChatPayload(raw: unknown): GuidedChatResponse {
  const parsed = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const reply =
    typeof parsed.reply === 'string' && parsed.reply.trim()
      ? parsed.reply.trim()
      : 'Great! Could you tell me a little more?';
  const hintIndonesian =
    typeof parsed.hintIndonesian === 'string' && parsed.hintIndonesian.trim()
      ? parsed.hintIndonesian.trim()
      : 'Jawab dengan kalimat sederhana dalam bahasa Inggris.';
  const correction =
    typeof parsed.correction === 'string' && parsed.correction.trim()
      ? parsed.correction.trim()
      : null;
  const suggestedReplies = Array.isArray(parsed.suggestedReplies)
    ? parsed.suggestedReplies
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
        .slice(0, 3)
    : ['Yes, I like it.', 'No, thank you.'];

  return {
    reply,
    hintIndonesian,
    correction,
    suggestedReplies:
      suggestedReplies.length > 0 ? suggestedReplies : ['Yes, I like it.', 'No, thank you.'],
    challengeType: normalizeChallengeType(parsed.challengeType),
  };
}

function buildGeminiContents(
  history: ChatTurnMessage[],
  userText: string
): Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> {
  const combined: Array<{ role: 'user' | 'model'; text: string }> = [
    ...history.map((m) => ({
      role: (m.role === 'assistant' ? 'model' : 'user') as 'user' | 'model',
      text: m.content,
    })),
    { role: 'user', text: userText },
  ];

  const merged: Array<{ role: 'user' | 'model'; text: string }> = [];
  for (const turn of combined) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === turn.role) {
      prev.text = `${prev.text}\n${turn.text}`;
    } else {
      merged.push({ role: turn.role, text: turn.text });
    }
  }

  if (merged.length > 0 && merged[0].role === 'model') {
    merged.unshift({ role: 'user', text: 'Halo Tutor, mari mulai latihan.' });
  }

  return merged.map((m) => ({
    role: m.role,
    parts: [{ text: m.text }],
  }));
}

/**
 * POST /api/v1/chat
 * JWT-authenticated Guided AI Conversation endpoint scoped to the learner's CEFR level.
 */
export async function POST(request: Request) {
  try {
  const user = await verifySupabaseUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Autentikasi Supabase diperlukan.' }, { status: 401 });
  }

  const chatLimit = user.isAnonymous ? 15 : 30;
  const rateLimit = checkRateLimit(`chat:${user.userId}:${getClientIp(request)}`, chatLimit, 60000);
  if (!rateLimit.isAllowed) {
    return NextResponse.json(
      { error: 'Batas percakapan AI terlampaui. Tunggu sebentar.' },
      { status: 429, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  const rawBody: unknown = await request.json().catch(() => null);
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return NextResponse.json({ error: 'Format JSON tidak valid.' }, { status: 400 });
  }
  const body = rawBody as Record<string, unknown>;
  const userText = typeof body.userText === 'string' ? body.userText.trim().slice(0, 1000) : '';
  if (!userText) {
    return NextResponse.json({ error: 'Teks percakapan tidak boleh kosong.' }, { status: 400 });
  }

  const cefrRaw = typeof body.cefrLevel === 'string' ? body.cefrLevel : '';
  const cefrLevel = ['A1', 'A2', 'B1', 'B2'].includes(cefrRaw) ? cefrRaw : 'A1';
  const topic = (
    typeof body.topic === 'string' && body.topic.trim()
      ? body.topic.replace(/[\r\n\t]+/g, ' ').trim()
      : 'Everyday Conversation'
  ).slice(0, 80);
  const mode = body.mode === 'reverse_quiz' ? 'reverse_quiz' : 'adaptive';
  const history: ChatTurnMessage[] = Array.isArray(body.history)
    ? body.history
        .slice(-16)
        .filter(
          (item): item is { role?: unknown; content: string } =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as { content?: unknown }).content === 'string' &&
            (item as { content: string }).content.trim().length > 0
        )
        .slice(-8)
        .map((item) => ({
          role: item.role === 'assistant' ? 'assistant' : 'user',
          content: item.content.trim().slice(0, 1000),
        }))
    : [];

  const systemPrompt = `You are a friendly bilingual live-call English tutor guiding a ${cefrLevel} Indonesian learner practicing "${topic}" (active mode: ${mode}).
Rules for natural bilingual adaptation:
1. If the learner speaks Bahasa Indonesia, mixes ID/EN, or asks how to say something in English, respond warmly in Bahasa Indonesia with the natural English expression inside double quotes "..." so text-to-speech switches accents accurately.
2. Always keep English phrases simple (${cefrLevel} everyday words, 1-2 short sentences total).
3. ${
    mode === 'reverse_quiz'
      ? 'RIGHT NOW ask a reverse-translation quiz back in Bahasa Indonesia, e.g. "Coba jawab ya, kalau kalimat \\"...\\" bahasa Inggrisnya apa?" (challengeType: "translate_to_en") or "Kalau kata \\"...\\" artinya apa?" (challengeType: "vocab_meaning").'
      : 'Alternate naturally between English follow-up conversation and occasional Indonesian reverse-quiz checks ("Kalau kalimat \\"...\\" bahasa Inggrisnya apa?"), or evaluate their answer if they just replied to your quiz.'
  }
Return ONLY valid JSON matching:
{
  "reply": "Short adaptive bilingual or English response (wrap English target phrases in double quotes when inside an Indonesian sentence)",
  "hintIndonesian": "Brief Indonesian clue showing how to respond or pronounce",
  "correction": "Short friendly Indonesian note ONLY if userText had a real mistake, otherwise null",
  "suggestedReplies": ["2 short simple reply options the learner can say next"],
  "challengeType": "conversation" | "translate_to_en" | "vocab_meaning"
}`;

  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (groqKey) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(6500),
        headers: {
          Authorization: `Bearer ${groqKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'llama-3.3-70b-versatile',
          temperature: 0.4,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            ...history.map((m) => ({
              role: m.role === 'assistant' ? 'assistant' : 'user',
              content: m.content,
            })),
            { role: 'user', content: userText },
          ],
        }),
      });

      if (res.ok) {
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const rawContent = json.choices?.[0]?.message?.content;
        if (rawContent) {
          const parsed: unknown = JSON.parse(rawContent);
          return NextResponse.json(normalizeChatPayload(parsed), {
            headers: buildRateLimitHeaders(rateLimit),
          });
        }
      }
    } catch (err) {
      console.warn('[Groq Chat] Proxy failed:', err instanceof Error ? err.message : 'unknown');
    }
  }

  // Gemini fallback (Spec §3.5.2) when Groq is unavailable or rate-limited
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    try {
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
            systemInstruction: {
              parts: [{ text: systemPrompt }],
            },
            generationConfig: {
              temperature: 0.4,
              responseMimeType: 'application/json',
            },
            contents: buildGeminiContents(history, userText),
          }),
        }
      );

      if (geminiRes.ok) {
        const json = (await geminiRes.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) {
          const parsed: unknown = JSON.parse(rawText);
          return NextResponse.json(normalizeChatPayload(parsed), {
            headers: buildRateLimitHeaders(rateLimit),
          });
        }
      }
    } catch (err) {
      console.warn('[Gemini Chat] Fallback failed:', err instanceof Error ? err.message : 'unknown');
    }
  }

  return NextResponse.json(
    { error: 'Asisten percakapan AI sedang tidak tersedia. Silakan coba lagi sebentar.' },
    { status: 503 }
  );
  } catch (err) {
    console.error('[Chat] Unhandled error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json(
      { error: 'Permintaan percakapan tidak dapat diproses.' },
      { status: 400 }
    );
  }
}
