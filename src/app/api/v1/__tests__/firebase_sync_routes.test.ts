import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockVerifyUser = vi.fn();
const mockCreateCustomToken = vi.fn();
let mockAdminAuthEnabled = true;
let mockSupabaseEnabled = true;
const mockSupabaseOrder = vi.fn();
const mockFirestoreRows: Record<string, Array<{ id: string; parentUserId: string; data: Record<string, unknown> }>> = {};

vi.mock('@/lib/server/supabaseAuth', () => ({
  verifySupabaseUser: (req: Request) => mockVerifyUser(req),
  getSupabaseAdminClient: () =>
    mockSupabaseEnabled
      ? {
          from: () => ({
            select: () => ({
              order: () => ({
                order: (...args: unknown[]) => mockSupabaseOrder(...args),
              }),
            }),
          }),
        }
      : null,
}));

vi.mock('@/lib/server/firebaseAdmin', () => ({
  getFirebaseAdminAuth: () =>
    mockAdminAuthEnabled
      ? { createCustomToken: (...args: unknown[]) => mockCreateCustomToken(...args) }
      : null,
  getFirebaseAdminFirestore: () => ({
    collectionGroup: (name: string) => ({
      limit: () => ({
        get: async () => ({
          docs: (mockFirestoreRows[name] || []).map((entry) => ({
            id: entry.id,
            ref: { parent: { parent: { id: entry.parentUserId } } },
            data: () => entry.data,
          })),
        }),
      }),
    }),
  }),
}));

import { POST as firebaseTokenPost } from '../auth/firebase-token/route';
import { GET as healthGet } from '../health/route';
import { GET as exportGet } from '../research/export/route';

describe('Dual-Database Firebase Token Bridge & Export Fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdminAuthEnabled = true;
    mockSupabaseEnabled = true;
    mockFirestoreRows.sus_evaluations = [];
    mockFirestoreRows.diagnostic_assessments = [];
    mockFirestoreRows.attempt_logs = [];
    process.env.RESEARCHER_PIN = 'test-pin-123456';
  });

  it('rejects unauthenticated requests on POST /api/v1/auth/firebase-token with 401', async () => {
    mockVerifyUser.mockResolvedValue(null);
    const res = await firebaseTokenPost(
      new Request('http://localhost/api/v1/auth/firebase-token', { method: 'POST' })
    );
    expect(res.status).toBe(401);
  });

  it('returns 503 gracefully when Firebase Admin credentials are not configured', async () => {
    mockAdminAuthEnabled = false;
    mockVerifyUser.mockResolvedValue({ userId: 'supa-uid-1', email: null, isAnonymous: true });
    const res = await firebaseTokenPost(
      new Request('http://localhost/api/v1/auth/firebase-token', { method: 'POST' })
    );
    expect(res.status).toBe(503);
  });

  it('mints custom token bound to identical Supabase userId', async () => {
    mockVerifyUser.mockResolvedValue({ userId: 'supa-uid-99', email: 'a@b.id', isAnonymous: false });
    mockCreateCustomToken.mockResolvedValue('signed-firebase-custom-jwt');

    const res = await firebaseTokenPost(
      new Request('http://localhost/api/v1/auth/firebase-token', { method: 'POST' })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { customToken: string; uid: string };
    expect(body.customToken).toBe('signed-firebase-custom-jwt');
    expect(body.uid).toBe('supa-uid-99');
    expect(mockCreateCustomToken).toHaveBeenCalledWith('supa-uid-99', {
      supabaseUid: 'supa-uid-99',
      isGuest: false,
    });
  });

  it('falls back to Firestore Enterprise export when Supabase is unavailable and merges deduplicated rows when both are online', async () => {
    mockSupabaseEnabled = false;
    mockFirestoreRows.diagnostic_assessments = [
      {
        id: 'pre',
        parentUserId: 'uid-fallback-1',
        data: {
          phase: 'pre',
          score_percent: 80,
          cefr_band: 'B1',
          details: { speaking_skipped: false, objective_correct: 4, objective_total: 4 },
          created_at: '2026-12-08T10:00:00Z',
        },
      },
    ];

    const fallbackRes = await exportGet(
      new Request('http://localhost/api/v1/research/export?dataset=diagnostic', {
        headers: { 'x-researcher-pin': 'test-pin-123456' },
      })
    );
    expect(fallbackRes.status).toBe(200);
    const fallbackCsv = await fallbackRes.text();
    expect(fallbackCsv).toContain('PARTICIPANT_');
    expect(fallbackCsv).toContain('B1');

    // Now simulate Supabase back online with same user+phase plus Firestore having an extra user:
    mockSupabaseEnabled = true;
    mockSupabaseOrder.mockResolvedValue({
      data: [
        {
          id: 'diag-1',
          user_id: 'uid-fallback-1',
          phase: 'pre',
          score_percent: 80,
          cefr_band: 'B1',
          details: {},
          created_at: '2026-12-08T10:00:00Z',
        },
      ],
      error: null,
    });
    mockFirestoreRows.diagnostic_assessments.push({
      id: 'post',
      parentUserId: 'uid-only-firestore-2',
      data: {
        phase: 'post',
        score_percent: 90,
        cefr_band: 'B1',
        details: {},
        created_at: '2026-12-08T11:00:00Z',
      },
    });

    const mergedRes = await exportGet(
      new Request('http://localhost/api/v1/research/export?dataset=diagnostic', {
        headers: { 'x-researcher-pin': 'test-pin-123456' },
      })
    );
    expect(mergedRes.status).toBe(200);
    const lines = (await mergedRes.text()).trim().split('\n');
    expect(lines.length).toBe(3); // header + 2 unique rows (not duplicated!)
  });

  it('reports firebaseAdminConfigured inside PIN-authenticated /api/v1/health diagnostics', async () => {
    const res = await healthGet(
      new Request('http://localhost/api/v1/health', {
        headers: { 'x-researcher-pin': 'test-pin-123456' },
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      capabilities?: { firebaseAdminConfigured?: boolean };
    };
    expect(body.capabilities?.firebaseAdminConfigured).toBe(true);
  });
});
