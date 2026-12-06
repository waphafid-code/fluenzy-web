import { NextResponse } from 'next/server';
import { escapeCsvCell } from '@/lib/server/csvSanitizer';
import { buildRateLimitHeaders, checkRateLimit, getClientIp } from '@/lib/server/rateLimiter';
import { getSupabaseAdminClient } from '@/lib/server/supabaseAuth';

interface RowRecord {
  user_id?: string;
  [key: string]: unknown;
}

function anonymizeUserIds(rows: RowRecord[]): Map<string, string> {
  const map = new Map<string, string>();
  let idx = 1;
  for (const row of rows) {
    const uid = typeof row.user_id === 'string' ? row.user_id : 'unknown';
    if (!map.has(uid)) {
      map.set(uid, `PARTICIPANT_${String(idx).padStart(2, '0')}`);
      idx++;
    }
  }
  return map;
}

/**
 * GET /api/v1/research/export?dataset=diagnostic|sus|attempts
 * PIN-guarded anonymized CSV exporter backed by Supabase Service Role.
 */
export async function GET(request: Request) {
  const rateLimit = checkRateLimit(`export:${getClientIp(request)}`, 20, 60000);
  if (!rateLimit.isAllowed) {
    return NextResponse.json(
      { error: 'Terlalu banyak permintaan ekspor data.' },
      { status: 429, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  const configuredPin = (process.env.RESEARCHER_PIN || '').trim();
  const providedPin = (request.headers.get('x-researcher-pin') || '').trim();

  if (!configuredPin || providedPin !== configuredPin) {
    return NextResponse.json({ error: 'PIN peneliti tidak valid.' }, { status: 403 });
  }

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return NextResponse.json(
      { error: 'Koneksi admin Supabase belum dikonfigurasi.' },
      { status: 503 }
    );
  }

  const { searchParams } = new URL(request.url);
  const dataset = searchParams.get('dataset') || 'diagnostic';

  try {
    if (dataset === 'sus') {
      const { data, error } = await supabase
        .from('sus_evaluations')
        .select('id, user_id, sus_score, responses, feedback_text, created_at')
        .order('created_at', { ascending: true });

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }

      const rows = (data || []) as RowRecord[];
      const aliasMap = anonymizeUserIds(rows);
      const header = ['participant_id', 'sus_score', 'responses_json', 'feedback_text', 'created_at'];
      const lines = [
        header.join(','),
        ...rows.map((r) =>
          [
            escapeCsvCell(aliasMap.get(String(r.user_id || 'unknown'))),
            escapeCsvCell(r.sus_score),
            escapeCsvCell(JSON.stringify(r.responses ?? [])),
            escapeCsvCell(r.feedback_text ?? ''),
            escapeCsvCell(r.created_at),
          ].join(',')
        ),
      ];

      return new Response(lines.join('\n'), {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="fluenzy_sus_evaluations.csv"',
          ...buildRateLimitHeaders(rateLimit),
        },
      });
    }

    if (dataset === 'attempts') {
      const { data, error } = await supabase
        .from('attempt_logs')
        .select('user_id, stage_id, exercise_type, is_correct, accuracy, response_time_ms, created_at')
        .order('created_at', { ascending: true });

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }

      const rows = (data || []) as RowRecord[];
      const aliasMap = anonymizeUserIds(rows);
      const header = [
        'participant_id',
        'stage_id',
        'exercise_type',
        'is_correct',
        'accuracy',
        'response_time_ms',
        'created_at',
      ];
      const lines = [
        header.join(','),
        ...rows.map((r) =>
          [
            escapeCsvCell(aliasMap.get(String(r.user_id || 'unknown'))),
            escapeCsvCell(r.stage_id),
            escapeCsvCell(r.exercise_type),
            escapeCsvCell(r.is_correct),
            escapeCsvCell(r.accuracy),
            escapeCsvCell(r.response_time_ms),
            escapeCsvCell(r.created_at),
          ].join(',')
        ),
      ];

      return new Response(lines.join('\n'), {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="fluenzy_attempt_logs.csv"',
          ...buildRateLimitHeaders(rateLimit),
        },
      });
    }

    const { data, error } = await supabase
      .from('diagnostic_assessments')
      .select('id, user_id, phase, score_percent, cefr_band, details, created_at')
      .order('created_at', { ascending: true });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const rows = (data || []) as RowRecord[];
    const aliasMap = anonymizeUserIds(rows);
    const header = ['participant_id', 'phase', 'score_percent', 'cefr_band', 'details_json', 'created_at'];
    const lines = [
      header.join(','),
      ...rows.map((r) =>
        [
          escapeCsvCell(aliasMap.get(String(r.user_id || 'unknown'))),
          escapeCsvCell(r.phase),
          escapeCsvCell(r.score_percent),
          escapeCsvCell(r.cefr_band),
          escapeCsvCell(JSON.stringify(r.details ?? {})),
          escapeCsvCell(r.created_at),
        ].join(',')
      ),
    ];

    return new Response(lines.join('\n'), {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="fluenzy_diagnostic_assessments.csv"',
        ...buildRateLimitHeaders(rateLimit),
      },
    });
  } catch (err) {
    console.error('[/api/v1/research/export] Error:', err);
    return NextResponse.json({ error: 'Gagal mengekspor data riset.' }, { status: 500 });
  }
}
