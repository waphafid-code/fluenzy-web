import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  checkRateLimit,
  checkRateLimitDistributed,
  getClientIp,
  buildRateLimitHeaders,
  resetRateLimiter,
} from '../rateLimiter';

describe('Sliding Window Rate Limiter Engine', () => {
  beforeEach(() => {
    resetRateLimiter();
  });

  it('mengizinkan request di bawah batas limit yang ditentukan', () => {
    const key = 'test-ip-1';
    for (let i = 0; i < 5; i++) {
      const res = checkRateLimit(key, 5, 10000);
      expect(res.isAllowed).toBe(true);
      expect(res.remaining).toBe(5 - (i + 1));
    }
  });

  it('menolak request (isAllowed = false) ketika melebihi batas kuota', () => {
    const key = 'test-ip-blocked';
    // Gunakan kuota 3
    for (let i = 0; i < 3; i++) {
      checkRateLimit(key, 3, 10000);
    }

    // Request ke-4 harus ditolak
    const blockedRes = checkRateLimit(key, 3, 10000);
    expect(blockedRes.isAllowed).toBe(false);
    expect(blockedRes.remaining).toBe(0);
    expect(blockedRes.retryAfterSec).toBeGreaterThan(0);
  });

  it('ignores unverified cf-connecting-ip by default and trusts x-vercel-forwarded-for / opt-in Cloudflare', () => {
    delete process.env.TRUST_CLOUDFLARE_IP;
    const spoofedCf = new Request('http://localhost', {
      headers: { 'cf-connecting-ip': '198.51.100.42' },
    });
    expect(getClientIp(spoofedCf)).toBe('127.0.0.1');

    const reqVercel = new Request('http://localhost', {
      headers: { 'x-vercel-forwarded-for': '203.0.113.10' },
    });
    expect(getClientIp(reqVercel)).toBe('203.0.113.10');

    const reqWithForwarded = new Request('http://localhost', {
      headers: { 'x-forwarded-for': '198.51.100.1, 70.41.3.18' },
    });
    expect(getClientIp(reqWithForwarded)).toBe('70.41.3.18');

    process.env.TRUST_CLOUDFLARE_IP = '1';
    expect(getClientIp(spoofedCf)).toBe('198.51.100.42');
    delete process.env.TRUST_CLOUDFLARE_IP;
  });

  it('menghasilkan header HTTP standar RFC 6585 dengan benar', () => {
    const allowed = checkRateLimit('test-headers', 10, 60000);
    const headersAllowed = buildRateLimitHeaders(allowed);
    expect(headersAllowed['X-RateLimit-Limit']).toBe('10');
    expect(headersAllowed['X-RateLimit-Remaining']).toBe('9');
    expect(headersAllowed['Retry-After']).toBeUndefined();

    // Trigger block
    for (let i = 0; i < 9; i++) {
      checkRateLimit('test-headers', 10, 60000);
    }
    const blocked = checkRateLimit('test-headers', 10, 60000);
    const headersBlocked = buildRateLimitHeaders(blocked);
    expect(headersBlocked['X-RateLimit-Remaining']).toBe('0');
    expect(headersBlocked['Retry-After']).toBeDefined();
    expect(Number(headersBlocked['Retry-After'])).toBeGreaterThan(0);
  });

  describe('checkRateLimitDistributed', () => {
    afterEach(() => {
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      vi.unstubAllGlobals();
    });

    it('falls back cleanly to in-memory limiter when Upstash env vars are missing', async () => {
      const res = await checkRateLimitDistributed('dist-fallback', 2, 10000);
      expect(res.isAllowed).toBe(true);
      expect(res.remaining).toBe(1);
    });

    it('uses Upstash Redis REST pipeline when configured and enforces distributed quota', async () => {
      process.env.UPSTASH_REDIS_REST_URL = 'https://redis.upstash.example';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-secret-token';

      let incrCount = 0;
      const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        expect(url).toBe('https://redis.upstash.example/pipeline');
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(
          'Bearer upstash-secret-token'
        );
        incrCount += 1;
        return new Response(
          JSON.stringify([
            { result: incrCount },
            { result: 1 },
            { result: 55000 },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });
      vi.stubGlobal('fetch', fetchMock);

      const first = await checkRateLimitDistributed('chat:user1', 2, 60000);
      expect(first.isAllowed).toBe(true);
      expect(first.remaining).toBe(1);

      const second = await checkRateLimitDistributed('chat:user1', 2, 60000);
      expect(second.isAllowed).toBe(true);
      expect(second.remaining).toBe(0);

      const third = await checkRateLimitDistributed('chat:user1', 2, 60000);
      expect(third.isAllowed).toBe(false);
      expect(third.remaining).toBe(0);
      expect(third.retryAfterSec).toBe(55);
    });

    it('falls back gracefully to in-memory limiter when Upstash returns network error', async () => {
      process.env.UPSTASH_REDIS_REST_URL = 'https://redis.upstash.example';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-secret-token';
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ETIMEDOUT')));

      const res = await checkRateLimitDistributed('chat:resilient', 3, 10000);
      expect(res.isAllowed).toBe(true);
      expect(res.remaining).toBe(2);
    });

    it('falls back cleanly when Redis pipeline reports PEXPIRE error and heals missing PTTL (-1)', async () => {
      process.env.UPSTASH_REDIS_REST_URL = 'https://redis.upstash.example';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-secret-token';

      const fetchMock = vi
        .fn()
        // First pipeline: PEXPIRE error -> degraded -> fall back to local limiter
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify([
              { result: 1 },
              { error: 'ERR syntax error' },
              { result: -1 },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
        // Second call: valid count=1 but PTTL=-1 -> triggers async PEXPIRE repair call
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify([{ result: 1 }, { result: 0 }, { result: -1 }]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ result: 1 }), { status: 200 })
        );
      vi.stubGlobal('fetch', fetchMock);

      const degraded = await checkRateLimitDistributed('chat:err', 4, 60000);
      expect(degraded.isAllowed).toBe(true);
      expect(degraded.limit).toBe(4);

      const healed = await checkRateLimitDistributed('chat:no-ttl', 4, 60000);
      expect(healed.isAllowed).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });
});


