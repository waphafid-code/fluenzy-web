import { NextResponse } from 'next/server';
import { buildRateLimitHeaders, checkRateLimit, getClientIp } from '@/lib/server/rateLimiter';
import { verifySupabaseUser } from '@/lib/server/supabaseAuth';

interface ChatTurnMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatRequestBody {
  userText?: string;
  cefrLevel?: string;
  topic?: string;
  history?: ChatTurnMessage[];
}

export interface GuidedChatResponse {
  reply: string;
  hintIndonesian: string;
  correction: string | null;
  suggestedReplies: string[];
}

/**
 * POST /api/v1/chat
 * JWT-authenticated Guided AI Conversation endpoint scoped to the learner's CEFR level.
 */
export async function POST(request: Request) {
  const user = await verifySupabaseUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Autentikasi Supabase diperlukan.' }, { status: 401 });
  }

  const rateLimit = checkRateLimit(`chat:${user.userId}:${getClientIp(request)}`, 30, 60000);
  if (!rateLimit.isAllowed) {
    return NextResponse.json(
      { error: 'Batas percakapan AI terlampaui. Tunggu sebentar.' },
      { status: 429, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  const body = (await request.json().catch(() => ({}))) as ChatRequestBody;
  const userText = (body.userText || '').trim();
  if (!userText) {
    return NextResponse.json({ error: 'Teks percakapan tidak boleh kosong.' }, { status: 400 });
  }

  const cefrLevel = ['A1', 'A2', 'B1', 'B2'].includes(body.cefrLevel || '') ? body.cefrLevel! : 'A1';
  const topic = (body.topic || 'Everyday Conversation').slice(0, 80);
  const history = Array.isArray(body.history) ? body.history.slice(-8) : [];

  const systemPrompt = `You are a friendly English tutor guiding a ${cefrLevel} Indonesian beginner practicing "${topic}".
Use simple everyday English words matching ${cefrLevel} (keep replies to 1-2 short sentences).
Return ONLY valid JSON matching:
{
  "reply": "Short natural English response + 1 easy follow-up question",
  "hintIndonesian": "Brief Indonesian clue showing how to respond",
  "correction": "Short friendly Indonesian note ONLY if userText had a real mistake, otherwise null",
  "suggestedReplies": ["2 short simple English reply options the learner can tap or say"]
}`;

  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (groqKey) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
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
          const parsed = JSON.parse(rawContent) as Partial<GuidedChatResponse>;
          return NextResponse.json(
            {
              reply: parsed.reply || 'Great! Could you tell me a little more?',
              hintIndonesian: parsed.hintIndonesian || 'Jawab dengan kalimat sederhana dalam bahasa Inggris.',
              correction: parsed.correction ?? null,
              suggestedReplies: Array.isArray(parsed.suggestedReplies)
                ? parsed.suggestedReplies.slice(0, 3)
                : ['Yes, I like it.', 'No, thank you.'],
            } satisfies GuidedChatResponse,
            { headers: buildRateLimitHeaders(rateLimit) }
          );
        }
      }
    } catch (err) {
      console.warn('[Groq Chat] Proxy failed:', err);
    }
  }

  // Gemini fallback (Spec §3.5.2) when Groq is unavailable or rate-limited
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    try {
      const conversationLines = history
        .map((m) => `${m.role === 'assistant' ? 'Tutor' : 'Learner'}: ${m.content}`)
        .join('\n');
      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${geminiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            generationConfig: {
              temperature: 0.4,
              responseMimeType: 'application/json',
            },
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text: `${systemPrompt}\n\nRecent conversation:\n${conversationLines}\nLearner: ${userText}`,
                  },
                ],
              },
            ],
          }),
        }
      );

      if (geminiRes.ok) {
        const json = (await geminiRes.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) {
          const parsed = JSON.parse(rawText) as Partial<GuidedChatResponse>;
          return NextResponse.json(
            {
              reply: parsed.reply || 'Great! Could you tell me a little more?',
              hintIndonesian: parsed.hintIndonesian || 'Jawab dengan kalimat sederhana dalam bahasa Inggris.',
              correction: parsed.correction ?? null,
              suggestedReplies: Array.isArray(parsed.suggestedReplies)
                ? parsed.suggestedReplies.slice(0, 3)
                : ['Yes, I like it.', 'No, thank you.'],
            } satisfies GuidedChatResponse,
            { headers: buildRateLimitHeaders(rateLimit) }
          );
        }
      }
    } catch (err) {
      console.warn('[Gemini Chat] Fallback failed:', err);
    }
  }

  return NextResponse.json(
    { error: 'Asisten percakapan AI sedang tidak tersedia. Silakan coba lagi sebentar.' },
    { status: 503 }
  );
}
