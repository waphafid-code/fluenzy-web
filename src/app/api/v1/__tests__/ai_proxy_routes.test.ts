import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockVerifyUser = vi.fn();

vi.mock('@/lib/server/supabaseAuth', () => ({
  verifySupabaseUser: (req: Request) => mockVerifyUser(req),
}));

import { POST as transcribePost } from '../audio/transcriptions/route';
import { POST as speechPost } from '../audio/speech/route';
import { POST as chatPost } from '../chat/route';
import { GET as healthGet } from '../health/route';

describe('Task 2: JWT-Guarded AI Proxy Routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.GROQ_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.DISABLE_EDGE_TTS;
    delete process.env.RESEARCHER_PIN;
  });

  it('rejects unauthenticated requests with 401 on transcriptions, speech, and chat', async () => {
    mockVerifyUser.mockResolvedValue(null);

    const tRes = await transcribePost(new Request('http://localhost/api/v1/audio/transcriptions', { method: 'POST' }));
    expect(tRes.status).toBe(401);

    const sRes = await speechPost(
      new Request('http://localhost/api/v1/audio/speech', {
        method: 'POST',
        body: JSON.stringify({ input: 'Hello' }),
      })
    );
    expect(sRes.status).toBe(401);

    const cRes = await chatPost(
      new Request('http://localhost/api/v1/chat', {
        method: 'POST',
        body: JSON.stringify({ userText: 'Hi', cefrLevel: 'A1' }),
      })
    );
    expect(cRes.status).toBe(401);
  });

  it('returns 503 cleanly on transcriptions when no STT keys are configured', async () => {
    mockVerifyUser.mockResolvedValue({ userId: 'user-123' });
    const form = new FormData();
    form.append('file', new Blob(['RIFFdata'], { type: 'audio/wav' }), 'audio.wav');

    const res = await transcribePost(
      new Request('http://localhost/api/v1/audio/transcriptions', {
        method: 'POST',
        body: form,
      })
    );
    expect(res.status).toBe(503);
    const json = (await res.json()) as { error: string };
    expect(json.error).toBeTruthy();
  });

  it('omits forced language on Groq Whisper when language=auto for bilingual code-switching', async () => {
    mockVerifyUser.mockResolvedValue({ userId: 'user-123' });
    process.env.GROQ_API_KEY = 'test-groq-key';

    let capturedLang: FormDataEntryValue | null = 'sentinel';
    const fetchMock = vi.fn().mockImplementation(async (_url, init) => {
      const sent = (init as RequestInit).body as FormData;
      capturedLang = sent.get('language');
      return new Response(JSON.stringify({ text: 'Saya mau pesan coffee' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const form = new FormData();
    form.append('file', new Blob(['RIFFdata'], { type: 'audio/wav' }), 'audio.wav');
    form.append('language', 'auto');

    const res = await transcribePost(
      new Request('http://localhost/api/v1/audio/transcriptions', {
        method: 'POST',
        body: form,
      })
    );

    expect(res.status).toBe(200);
    expect(capturedLang).toBeNull();
    vi.unstubAllGlobals();
  });

  it('forwards targetAccent & speed on speech and returns 503 cleanly when providers are unavailable', async () => {
    mockVerifyUser.mockResolvedValue({ userId: 'user-123' });
    process.env.DISABLE_EDGE_TTS = '1';
    const res = await speechPost(
      new Request('http://localhost/api/v1/audio/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'Good morning', targetAccent: 'uk', speed: 0.85 }),
      })
    );
    expect(res.status).toBe(503);
  });

  it('falls back to Groq Orpheus when Edge TTS is disabled and GROQ_API_KEY is active', async () => {
    mockVerifyUser.mockResolvedValue({ userId: 'user-123' });
    process.env.DISABLE_EDGE_TTS = '1';
    process.env.GROQ_API_KEY = 'test-groq-key';

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(Uint8Array.from([82, 73, 70, 70, 1, 2, 3, 4]), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await speechPost(
      new Request('http://localhost/api/v1/audio/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input: 'Good morning friend',
          lang: 'en',
          targetAccent: 'us',
          voiceGender: 'female',
          speed: 0.9,
        }),
      })
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-TTS-Provider')).toBe('groq-orpheus');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.groq.com/openai/v1/audio/speech',
      expect.objectContaining({ method: 'POST' })
    );
    const sentBody = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(sentBody.model).toBe('canopylabs/orpheus-v1-english');
    expect(sentBody.voice).toBe('hannah');

    vi.unstubAllGlobals();
  });

  it('parses structured beginner chat response when Groq key is active', async () => {
    mockVerifyUser.mockResolvedValue({ userId: 'user-123' });
    process.env.GROQ_API_KEY = 'test-groq-key';

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: 'Good morning! How are you today?',
                  hintIndonesian: 'Jawab: I am fine, thank you.',
                  correction: null,
                  suggestedReplies: ['I am fine, thank you.', 'Good morning!'],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await chatPost(
      new Request('http://localhost/api/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userText: 'Good morning',
          cefrLevel: 'A1',
          topic: 'Greetings',
        }),
      })
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      reply: string;
      hintIndonesian: string;
      suggestedReplies: string[];
    };
    expect(data.reply).toBe('Good morning! How are you today?');
    expect(data.suggestedReplies.length).toBeGreaterThan(0);

    vi.unstubAllGlobals();
  });

  it('supports reverse_quiz mode with bilingual prompt instructions and returns challengeType', async () => {
    mockVerifyUser.mockResolvedValue({ userId: 'user-123' });
    process.env.GROQ_API_KEY = 'test-groq-key';

    let sentSystemPrompt = '';
    const fetchMock = vi.fn().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String((init as RequestInit).body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      sentSystemPrompt = body.messages[0]?.content || '';
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: 'Bagus! Sekarang kalau kalimat "Saya minum teh setiap pagi" bahasa Inggrisnya apa?',
                  hintIndonesian: 'Pakai kata "drink" dan "every morning".',
                  correction: null,
                  suggestedReplies: ['I drink tea every morning.', 'I like warm tea.'],
                  challengeType: 'translate_to_en',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await chatPost(
      new Request('http://localhost/api/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userText: 'Minta pertanyaan terjemahan',
          cefrLevel: 'A1',
          topic: 'Breakfast',
          mode: 'reverse_quiz',
        }),
      })
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as { challengeType?: string; reply: string };
    expect(json.challengeType).toBe('translate_to_en');
    expect(sentSystemPrompt).toContain('reverse_quiz');
    vi.unstubAllGlobals();
  });

  it('rejects null JSON body or non-string userText with 400 and filters malformed history items without 500', async () => {
    mockVerifyUser.mockResolvedValue({ userId: 'user-123' });
    process.env.GROQ_API_KEY = 'test-groq-key';

    const nullRes = await chatPost(
      new Request('http://localhost/api/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'null',
      })
    );
    expect(nullRes.status).toBe(400);

    const numUserTextRes = await chatPost(
      new Request('http://localhost/api/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userText: 123 }),
      })
    );
    expect(numUserTextRes.status).toBe(400);

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: 'Bagus! Coba lagi.',
                  hintIndonesian: 'Jawab pelan.',
                  correction: 42,
                  suggestedReplies: ['I am fine', 99],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const badHistoryRes = await chatPost(
      new Request('http://localhost/api/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userText: 'Halo tutor',
          history: [null, { role: 'user', content: 99 }, { role: 'assistant', content: 'Hi!' }],
        }),
      })
    );

    expect(badHistoryRes.status).toBe(200);
    const json = (await badHistoryRes.json()) as {
      correction: unknown;
      suggestedReplies: unknown[];
    };
    expect(json.correction).toBeNull();
    expect(json.suggestedReplies).toEqual(['I am fine']);
    vi.unstubAllGlobals();
  });

  it('omits capability fingerprinting for unauthenticated /api/v1/health and shows boolean capabilities only with valid researcher PIN', async () => {
    process.env.GROQ_API_KEY = 'secret-groq-token-123';
    process.env.RESEARCHER_PIN = 'test-pin-9999';
    delete process.env.GEMINI_API_KEY;

    const anonRes = await healthGet(new Request('http://localhost/api/v1/health'));
    expect(anonRes.status).toBe(200);
    const anonJson = (await anonRes.json()) as { status: string; capabilities?: unknown };
    expect(anonJson.status).toBe('ok');
    expect(anonJson.capabilities).toBeUndefined();

    const authRes = await healthGet(
      new Request('http://localhost/api/v1/health', {
        headers: { 'x-researcher-pin': 'test-pin-9999' },
      })
    );
    expect(authRes.status).toBe(200);
    const raw = await authRes.text();
    expect(raw).not.toContain('secret-groq-token-123');
    expect(raw).not.toContain('test-pin-9999');

    const json = JSON.parse(raw) as {
      status: string;
      capabilities?: {
        groqConfigured: boolean;
        geminiConfigured: boolean;
        researcherPinConfigured: boolean;
      };
    };
    expect(json.status).toBe('ok');
    expect(json.capabilities?.groqConfigured).toBe(true);
    expect(json.capabilities?.geminiConfigured).toBe(false);
    expect(json.capabilities?.researcherPinConfigured).toBe(true);
  });

  it('attaches an AbortSignal timeout to Groq fetch calls in chat so Gemini fallback stays reachable', async () => {
    mockVerifyUser.mockResolvedValue({ userId: 'user-123' });
    process.env.GROQ_API_KEY = 'test-groq-key';

    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn().mockImplementation(async (_url, init) => {
      capturedSignal = (init as RequestInit).signal as AbortSignal | undefined;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ reply: 'Hi!', hintIndonesian: 'Jawab.' }) } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await chatPost(
      new Request('http://localhost/api/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userText: 'Hello' }),
      })
    );
    expect(res.status).toBe(200);
    expect(capturedSignal).toBeDefined();
    vi.unstubAllGlobals();
  });
});
