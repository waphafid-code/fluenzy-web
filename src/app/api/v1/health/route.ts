import { NextResponse } from 'next/server';

const hasEnv = (name: string): boolean => Boolean(process.env[name]?.trim());

export async function GET() {
  return NextResponse.json({
    status: 'ok',
    service: 'Fluenzy Cloud Backend',
    uptime: '24/7 Serverless',
    timestamp: new Date().toISOString(),
    capabilities: {
      supabaseConfigured:
        hasEnv('NEXT_PUBLIC_SUPABASE_URL') && hasEnv('SUPABASE_SERVICE_ROLE_KEY'),
      groqConfigured: hasEnv('GROQ_API_KEY'),
      geminiConfigured: hasEnv('GEMINI_API_KEY'),
      openRouterConfigured: hasEnv('OPENROUTER_API_KEY'),
      researcherPinConfigured: hasEnv('RESEARCHER_PIN'),
    },
  });
}
