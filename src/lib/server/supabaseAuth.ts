import { createClient, SupabaseClient } from '@supabase/supabase-js';

export interface VerifiedSupabaseUser {
  userId: string;
  email: string | null;
  isAnonymous: boolean;
}

/**
 * Returns a strict privileged admin client backed by SUPABASE_SERVICE_ROLE_KEY.
 * Never falls back to NEXT_PUBLIC_SUPABASE_ANON_KEY so RLS bypass operations fail loudly with 503.
 */
export function getSupabaseAdminClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!url || !serviceKey) {
    return null;
  }

  return createClient(url, serviceKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

function getSupabaseAuthClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

  if (!url || !key) {
    return null;
  }

  return createClient(url, key, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

/**
 * Verifies the Bearer JWT sent by the mobile app against Supabase Auth.
 */
export async function verifySupabaseUser(request: Request): Promise<VerifiedSupabaseUser | null> {
  const authHeader = request.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return null;
  }

  const client = getSupabaseAuthClient();
  if (!client) {
    return null;
  }

  try {
    const { data, error } = await client.auth.getUser(token);
    if (error || !data?.user?.id) {
      return null;
    }

    return {
      userId: data.user.id,
      email: data.user.email ?? null,
      isAnonymous: Boolean((data.user as { is_anonymous?: boolean }).is_anonymous),
    };
  } catch {
    return null;
  }
}
