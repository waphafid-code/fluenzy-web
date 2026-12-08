import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSelect = vi.fn();
const mockOrder = vi.fn();
const mockRange = vi.fn();

function makeOrderChain() {
  return {
    order: (...ordArgs: unknown[]) => {
      const res = mockOrder(...ordArgs);
      if (mockRange.getMockImplementation()) {
        return { range: mockRange };
      }
      return res;
    },
    range: mockRange,
  };
}

const mockFrom = vi.fn(() => ({
  select: (...args: unknown[]) => {
    mockSelect(...args);
    return {
      order: (...ordArgs: unknown[]) => {
        mockOrder(...ordArgs);
        return makeOrderChain();
      },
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
    mockRange.mockReset();
    process.env.RESEARCHER_PIN = '999999';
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
        headers: { 'x-researcher-pin': '999999' },
      })
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    const csv = await res.text();
    const susLines = csv.trim().split('\n');
    const susId1 = susLines[1]?.split(',')[0] ?? '';
    const susId2 = susLines[2]?.split(',')[0] ?? '';
    expect(susId1).toMatch(/^"?PARTICIPANT_[A-F0-9]{8}"?$/);
    expect(susId2).toMatch(/^"?PARTICIPANT_[A-F0-9]{8}"?$/);
    expect(susId1).not.toBe(susId2);
    expect(csv).not.toContain('uuid-secret-user-1');
    expect(csv).toContain("\"'=cmd|calc!A0\"");
    expect(csv).toContain("\"'+Normal feedback\"");

    // Reversed row order in diagnostic must still produce exact matching participant IDs
    mockOrder.mockResolvedValue({
      data: [
        {
          id: 'diag-2',
          user_id: 'uuid-secret-user-2',
          phase: 'pre',
          score_percent: 62.5,
          cefr_band: 'A2',
          details: {
            speaking_skipped: true,
            objective_correct: 3,
            objective_total: 4,
            speaking_avg_accuracy: 0.0,
          },
          created_at: '2026-12-07T00:30:00Z',
        },
        {
          id: 'diag-1',
          user_id: 'uuid-secret-user-1',
          phase: 'pre',
          score_percent: 85.0,
          cefr_band: 'B1',
          details: {
            speaking_skipped: false,
            objective_correct: 4,
            objective_total: 4,
            speaking_avg_accuracy: 0.8,
          },
          created_at: '2026-12-07T01:30:00Z',
        },
      ],
      error: null,
    });

    const diagRes = await exportGet(
      new Request('http://localhost/api/v1/research/export?dataset=diagnostic', {
        headers: { 'x-researcher-pin': '999999' },
      })
    );
    expect(diagRes.status).toBe(200);
    const diagCsv = await diagRes.text();
    const diagLines = diagCsv.trim().split('\n');
    expect(diagLines[0]).toContain('speaking_skipped,objective_correct,objective_total,speaking_avg_accuracy');
    expect(diagLines[1]?.split(',')[0]).toBe(susId2);
    expect(diagLines[2]?.split(',')[0]).toBe(susId1);
  });

  it('paginates across 1000-row .range() batches without stopping at first page', async () => {
    const firstPage = Array.from({ length: 1000 }, (_, i) => ({
      id: `log-${i}`,
      user_id: `uuid-user-${i % 5}`,
      stage_id: 'u1_s1',
      exercise_type: 'wordOrder',
      is_correct: true,
      accuracy: 1.0,
      response_time_ms: 900,
      created_at: '2026-12-07T01:00:00Z',
    }));
    const secondPage = [
      {
        id: 'log-1000',
        user_id: 'uuid-user-0',
        stage_id: 'u1_s2',
        exercise_type: 'speakPhrase',
        is_correct: true,
        accuracy: 0.9,
        response_time_ms: 1200,
        created_at: '2026-12-07T02:00:00Z',
      },
    ];

    mockOrder.mockReturnValue(undefined);
    mockRange
      .mockResolvedValueOnce({ data: firstPage, error: null })
      .mockResolvedValueOnce({ data: secondPage, error: null });

    const res = await exportGet(
      new Request('http://localhost/api/v1/research/export?dataset=attempts', {
        headers: { 'x-researcher-pin': '999999' },
      })
    );

    expect(res.status).toBe(200);
    expect(mockRange).toHaveBeenNthCalledWith(1, 0, 999);
    expect(mockRange).toHaveBeenNthCalledWith(2, 1000, 1999);
    const csv = await res.text();
    const lines = csv.trim().split('\n');
    expect(lines.length).toBe(1002); // header + 1001 rows
  });
});
