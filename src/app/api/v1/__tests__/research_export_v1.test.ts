import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSelect = vi.fn();
const mockOrder = vi.fn();
const mockFrom = vi.fn(() => ({
  select: (...args: unknown[]) => {
    mockSelect(...args);
    return {
      order: (...ordArgs: unknown[]) => mockOrder(...ordArgs),
    };
  },
}));

vi.mock('@/lib/server/supabaseAuth', () => ({
  getSupabaseAdminClient: () => ({
    from: mockFrom,
  }),
}));

import { GET as exportGet } from '../research/export/route';

describe('Task 3: PIN-Guarded Anonymized Thesis CSV Export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.RESEARCHER_PIN = '240826';
  });

  it('rejects requests without valid x-researcher-pin with 403', async () => {
    const resNoPin = await exportGet(
      new Request('http://localhost/api/v1/research/export?dataset=sus')
    );
    expect(resNoPin.status).toBe(403);

    const resWrongPin = await exportGet(
      new Request('http://localhost/api/v1/research/export?dataset=sus', {
        headers: { 'x-researcher-pin': '000000' },
      })
    );
    expect(resWrongPin.status).toBe(403);
  });

  it('returns anonymized CSV with formula-injection protection for valid PIN', async () => {
    mockOrder.mockResolvedValue({
      data: [
        {
          id: 'eval-1',
          user_id: 'uuid-secret-user-1',
          sus_score: 77.5,
          responses: [4, 2, 4, 2, 4, 2, 4, 2, 4, 2],
          feedback_text: '=cmd|calc!A0',
          created_at: '2026-12-07T01:00:00Z',
        },
        {
          id: 'eval-2',
          user_id: 'uuid-secret-user-2',
          sus_score: 82.5,
          responses: [5, 2, 4, 1, 5, 2, 4, 2, 4, 2],
          feedback_text: '+Normal feedback',
          created_at: '2026-12-07T02:00:00Z',
        },
      ],
      error: null,
    });

    const res = await exportGet(
      new Request('http://localhost/api/v1/research/export?dataset=sus', {
        headers: { 'x-researcher-pin': '240826' },
      })
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    const csv = await res.text();
    expect(csv).toContain('PARTICIPANT_01');
    expect(csv).toContain('PARTICIPANT_02');
    expect(csv).not.toContain('uuid-secret-user-1');
    expect(csv).toContain("\"'=cmd|calc!A0\"");
    expect(csv).toContain("\"'+Normal feedback\"");
  });
});
