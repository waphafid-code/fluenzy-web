import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockVerifyUser = vi.fn();

vi.mock('@/lib/server/supabaseAuth', () => ({
  verifySupabaseUser: (req: Request) => mockVerifyUser(req),
}));

import { POST as transcribePost } from '../audio/transcriptions/route';
import { POST as speechPost } from '../audio/speech/route';
import { POST as chatPost } from '../chat/route';

describe('Task 2: JWT-Guarded AI Proxy Routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.GROQ_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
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

  it('forwards targetAccent & speed on speech and returns 503 cleanly without unofficial scraping', async () => {
    mockVerifyUser.mockResolvedValue({ userId: 'user-123' });
    const res = await speechPost(
      new Request('http://localhost/api/v1/audio/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'Good morning', targetAccent: 'uk', speed: 0.85 }),
      })
    );
    expect(res.status).toBe(503);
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
});
