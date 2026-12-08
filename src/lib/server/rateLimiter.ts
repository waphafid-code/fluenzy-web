/**
 * RATE_LIMITER.TS - Production-Grade Sliding Window Rate Limiter
 *
 * ARSITEKTUR KEAMANAN & DEFENSE-IN-DEPTH:
 * 1. Mencegah Resource Exhaustion / API Denial-of-Service (DoS) pada endpoint komputasi mahal
 *    (TTS, STT, database sync, AI evaluation).
 * 2. Sliding Window Counter:
 *    Mencatat timestamp setiap request dalam rentang windowMs. Menghitung jumlah request
 *    secara presisi tanpa boundary burst flaw (seperti yang sering terjadi pada fixed window).
 * 3. Standard IETF / RFC 6585 Headers:
 *    Menghasilkan header X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After.
 * 4. Memory Safe & Self-Pruning:
 *    Menghapus entri IP yang sudah kedaluwarsa secara otomatis dan membatasi ukuran memori maksimal.
 * 5. Multi-Proxy IP Resolution:
 *    Mendukung Cloudflare cf-connecting-ip, x-real-ip, dan x-forwarded-for.
 */

interface RateLimitRecord {
  timestamps: number[];
}

const MAX_STORE_SIZE = 5000;
const rateLimitStore = new Map<string, RateLimitRecord>();

export interface RateLimitResult {
  isAllowed: boolean;
  limit: number;
  remaining: number;
  resetTimeMs: number;
  retryAfterSec: number;
}

/**
 * Membersihkan record lama di memori jika store melebihi batas kapasitas
 */
function pruneStaleRecords(now: number, windowMs: number): void {
  if (rateLimitStore.size < MAX_STORE_SIZE) return;
  const threshold = now - windowMs;
  for (const [key, record] of rateLimitStore.entries()) {
    record.timestamps = record.timestamps.filter((ts) => ts > threshold);
    if (record.timestamps.length === 0) {
      rateLimitStore.delete(key);
    }
  }
  while (rateLimitStore.size >= MAX_STORE_SIZE) {
    const oldestKey = rateLimitStore.keys().next().value;
    if (!oldestKey) break;
    rateLimitStore.delete(oldestKey);
  }
}

/**
 * Memeriksa apakah request dari client IP/identifier masih dalam batas kuota yang diizinkan.
 */
export function checkRateLimit(
  key: string,
  maxRequests: number = 60,
  windowMs: number = 60000
): RateLimitResult {
  const now = Date.now();
  const windowStart = now - windowMs;

  pruneStaleRecords(now, windowMs);

  let record = rateLimitStore.get(key);
  if (!record) {
    record = { timestamps: [] };
    rateLimitStore.set(key, record);
  }

  // Filter timestamps hanya yang berada di dalam window aktif
  record.timestamps = record.timestamps.filter((ts) => ts > windowStart);

  const currentCount = record.timestamps.length;
  const isAllowed = currentCount < maxRequests;

  if (isAllowed) {
    record.timestamps.push(now);
  }

  const oldestTimestamp = record.timestamps[0] || now;
  const resetTimeMs = oldestTimestamp + windowMs;
  const retryAfterSec = Math.max(1, Math.ceil((resetTimeMs - now) / 1000));
  const remaining = Math.max(0, maxRequests - record.timestamps.length);

  return {
    isAllowed,
    limit: maxRequests,
    remaining,
    resetTimeMs,
    retryAfterSec,
  };
}

/**
 * Menghasilkan objek Header HTTP standar RFC 6585 untuk respons API
 */
export function buildRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(result.remaining),
    'X-RateLimit-Reset': String(Math.ceil(result.resetTimeMs / 1000)),
  };

  if (!result.isAllowed) {
    headers['Retry-After'] = String(result.retryAfterSec);
  }

  return headers;
}

/**
 * Mengambil IP klien dari header proxy terverifikasi (x-vercel-forwarded-for, x-real-ip, atau rightmost x-forwarded-for;
 * cf-connecting-ip hanya dipercaya jika TRUST_CLOUDFLARE_IP=1).
 */
export function getClientIp(request: Request): string {
  if (process.env.TRUST_CLOUDFLARE_IP === '1') {
    const cfConnectingIp = request.headers.get('cf-connecting-ip');
    if (cfConnectingIp && cfConnectingIp.trim().length > 0) {
      return cfConnectingIp.trim();
    }
  }

  const vercelForwarded = request.headers.get('x-vercel-forwarded-for');
  if (vercelForwarded && vercelForwarded.trim().length > 0) {
    const parts = vercelForwarded.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }

  const realIp = request.headers.get('x-real-ip');
  if (realIp && realIp.trim().length > 0) {
    return realIp.trim();
  }

  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }

  return '127.0.0.1';
}

/**
 * Mengosongkan store rate limiter (berguna untuk pengujian unit test terisolasi)
 */
export function resetRateLimiter(): void {
  rateLimitStore.clear();
}

/**
 * Distributed rate limiter menggunakan Upstash Redis REST pipeline (`INCR` + `PEXPIRE` + `PTTL`)
 * ketika `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` dikonfigurasi.
 * Fallback otomatis ke in-memory sliding window (`checkRateLimit`) agar single-instance
 * maupun local test tidak pernah gagal karena ketiadaan Redis.
 */
export async function checkRateLimitDistributed(
  identifier: string,
  maxRequests: number,
  windowMs: number
): Promise<RateLimitResult> {
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!redisUrl || !redisToken) {
    return checkRateLimit(identifier, maxRequests, windowMs);
  }

  const normalizedUrl = redisUrl.replace(/\/+$/, '');
  const key = `fluenzy:rl:${identifier}`;

  try {
    const response = await fetch(`${normalizedUrl}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redisToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['INCR', key],
        ['PEXPIRE', key, windowMs, 'NX'],
        ['PTTL', key],
      ]),
      signal: AbortSignal.timeout(1500),
    });

    if (!response.ok) {
      return checkRateLimit(identifier, maxRequests, windowMs);
    }

    const payload = (await response.json()) as Array<{
      result?: number | string;
      error?: unknown;
    }>;
    if (payload?.[1]?.error != null) {
      return checkRateLimit(identifier, maxRequests, windowMs);
    }

    const count = Number(payload?.[0]?.result);
    const pttlRaw = Number(payload?.[2]?.result);
    if (!Number.isFinite(count) || count < 1) {
      return checkRateLimit(identifier, maxRequests, windowMs);
    }

    if (pttlRaw === -1) {
      // Heal existing key without TTL so a Redis key never locks a user permanently.
      await fetch(`${normalizedUrl}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${redisToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(['PEXPIRE', key, windowMs]),
        signal: AbortSignal.timeout(1000),
      }).catch(() => null);
    }

    const ttlMs = Number.isFinite(pttlRaw) && pttlRaw > 0 ? pttlRaw : windowMs;
    const isAllowed = count <= maxRequests;
    return {
      isAllowed,
      limit: maxRequests,
      remaining: Math.max(0, maxRequests - count),
      resetTimeMs: Date.now() + ttlMs,
      retryAfterSec: isAllowed ? 0 : Math.max(1, Math.ceil(ttlMs / 1000)),
    };
  } catch {
    return checkRateLimit(identifier, maxRequests, windowMs);
  }
}


