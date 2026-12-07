import { afterEach, describe, expect, it } from 'vitest';
import { getSupabaseAdminClient } from '../supabaseAuth';

describe('getSupabaseAdminClient strict key guard', () => {
  const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const originalService = process.env.SUPABASE_SERVICE_ROLE_KEY;

  afterEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = originalAnon;
    process.env.SUPABASE_SERVICE_ROLE_KEY = originalService;
  });

  it('returns null when SUPABASE_SERVICE_ROLE_KEY is missing even if anon key is present', () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key-only';
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    expect(getSupabaseAdminClient()).toBeNull();
  });
});
