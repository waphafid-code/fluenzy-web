import { NextResponse } from 'next/server';
import {
  buildRateLimitHeaders,
  checkRateLimitDistributed,
  getClientIp,
  type RateLimitResult,
} from '@/lib/server/rateLimiter';
import { verifySupabaseUser, type VerifiedSupabaseUser } from '@/lib/server/supabaseAuth';

export interface AiProxyGuardConfig {
  prefix: string;
  standardLimit: number;
  anonymousLimit: number;
  rateLimitMessage: string;
  windowMs?: number;
}

export type AiProxyGuardOutcome =
  | { ok: true; user: VerifiedSupabaseUser; rateLimit: RateLimitResult }
  | { ok: false; response: NextResponse };

/**
 * Authenticates Supabase JWT (rejecting 401 when missing/invalid) and enforces
 * tier-aware distributed rate limiting (`anonymous` gets tighter quotas).
 */
export async function requireAuthenticatedAndRateLimited(
  request: Request,
  config: AiProxyGuardConfig
): Promise<AiProxyGuardOutcome> {
  const user = await verifySupabaseUser(request);
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Autentikasi Supabase diperlukan.' },
        { status: 401 }
      ),
    };
  }

  const limit = user.isAnonymous ? config.anonymousLimit : config.standardLimit;
  const key = `${config.prefix}:${user.userId}:${getClientIp(request)}`;
  const rateLimit = await checkRateLimitDistributed(
    key,
    limit,
    config.windowMs ?? 60000
  );

  if (!rateLimit.isAllowed) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: config.rateLimitMessage },
        { status: 429, headers: buildRateLimitHeaders(rateLimit) }
      ),
    };
  }

  return { ok: true, user, rateLimit };
}

/**
 * Calls Google Gemini REST generateContent with header-based API key (`x-goog-api-key`)
 * and bounded abort timeout so API keys never appear in request URLs.
 */
export async function callGeminiGenerateContent(params: {
  apiKey: string;
  model: string;
  body: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<Response> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    params.model
  )}:generateContent`;

  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': params.apiKey,
    },
    body: JSON.stringify(params.body),
    signal: AbortSignal.timeout(params.timeoutMs ?? 12000),
  });
}
