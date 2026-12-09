import { NextResponse } from 'next/server';
import { getFirebaseAdminAuth, getFirebaseAdminFirestore } from '@/lib/server/firebaseAdmin';
import { verifyResearcherPin } from '@/lib/server/pinAuth';
import { buildRateLimitHeaders, checkRateLimitDistributed, getClientIp } from '@/lib/server/rateLimiter';

const hasEnv = (name: string): boolean => Boolean(process.env[name]?.trim());

export async function GET(request: Request) {
  const providedPinHeader = request.headers.get('x-researcher-pin');
  let includeCapabilities = false;
  if (providedPinHeader !== null) {
    const rateLimit = await checkRateLimitDistributed(`health-pin:${getClientIp(request)}`, 10, 60000);
    if (!rateLimit.isAllowed) {
      return NextResponse.json(
        { error: 'Terlalu banyak percobaan PIN.' },
        { status: 429, headers: buildRateLimitHeaders(rateLimit) }
      );
    }
    const configuredPin = process.env.RESEARCHER_PIN || '';
    includeCapabilities = verifyResearcherPin(request, configuredPin, { minLength: 8 });
  }

  return NextResponse.json({
    status: 'ok',
    service: 'Fluenzy Cloud Backend',
    timestamp: new Date().toISOString(),
    ...(includeCapabilities
      ? {
          capabilities: {
            supabaseConfigured:
              hasEnv('NEXT_PUBLIC_SUPABASE_URL') && hasEnv('SUPABASE_SERVICE_ROLE_KEY'),
            groqConfigured: hasEnv('GROQ_API_KEY'),
            geminiConfigured: hasEnv('GEMINI_API_KEY'),
            openRouterConfigured: hasEnv('OPENROUTER_API_KEY'),
            researcherPinConfigured: hasEnv('RESEARCHER_PIN'),
            firebaseAdminConfigured: Boolean(
              getFirebaseAdminAuth() && getFirebaseAdminFirestore()
            ),
          },
        }
      : {}),
  });
}
