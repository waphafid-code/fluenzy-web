import { createClient, SupabaseClient } from '@supabase/supabase-js';

export interface VerifiedSupabaseUser {
  userId: string;
  email: string | null;
}

/**
 * Returns a server-side Supabase client using SUPABASE_SERVICE_ROLE_KEY (preferred)
 * or NEXT_PUBLIC_SUPABASE_ANON_KEY fallback.
 */
export function getSupabaseAdminClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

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

  const client = getSupabaseAdminClient();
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
    };
  } catch {
    return null;
  }
}
