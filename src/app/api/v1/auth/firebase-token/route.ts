import { NextResponse } from 'next/server';
import { getFirebaseAdminAuth } from '@/lib/server/firebaseAdmin';
import {
  buildRateLimitHeaders,
  checkRateLimitDistributed,
  getClientIp,
} from '@/lib/server/rateLimiter';
import { verifySupabaseUser } from '@/lib/server/supabaseAuth';

/**
 * POST /api/v1/auth/firebase-token
 * Verifies the caller's Supabase JWT and mints a matching Firebase Custom Token
 * (`uid === supabaseUser.userId`) so both databases enforce identical per-user ownership.
 */
export async function POST(request: Request) {
  const user = await verifySupabaseUser(request);
  if (!user) {
    return NextResponse.json(
      { error: 'Sesi pengguna tidak valid atau kedaluwarsa.' },
      { status: 401 }
    );
  }

  const ip = getClientIp(request);
  const rateLimit = await checkRateLimitDistributed(
    `firebase-token:${user.userId}:${ip}`,
    30,
    60000
  );
  if (!rateLimit.isAllowed) {
    return NextResponse.json(
      { error: 'Terlalu banyak permintaan token sinkronisasi.' },
      { status: 429, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  const adminAuth = getFirebaseAdminAuth();
  if (!adminAuth) {
    return NextResponse.json(
      { error: 'Layanan bridge token Firebase belum dikonfigurasi di server.' },
      { status: 503, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  try {
    const customToken = await adminAuth.createCustomToken(user.userId, {
      supabaseUid: user.userId,
      isGuest: user.isAnonymous,
    });
    return NextResponse.json(
      {
        customToken,
        uid: user.userId,
        expiresInSeconds: 3600,
      },
      {
        status: 200,
        headers: {
          'Cache-Control': 'no-store',
          ...buildRateLimitHeaders(rateLimit),
        },
      }
    );
  } catch (err) {
    console.error('[/api/v1/auth/firebase-token] Error:', err);
    return NextResponse.json(
      { error: 'Gagal membuat token sinkronisasi Firebase.' },
      { status: 500, headers: buildRateLimitHeaders(rateLimit) }
    );
  }
}
