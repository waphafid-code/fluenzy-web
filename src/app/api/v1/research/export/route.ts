import { createHmac } from 'node:crypto';
import { NextResponse } from 'next/server';
import { escapeCsvCell } from '@/lib/server/csvSanitizer';
import { verifyResearcherPin } from '@/lib/server/pinAuth';
import {
  buildRateLimitHeaders,
  checkRateLimitDistributed,
  getClientIp,
  type RateLimitResult,
} from '@/lib/server/rateLimiter';
import { getSupabaseAdminClient } from '@/lib/server/supabaseAuth';

interface RowRecord {
  user_id?: string;
  [key: string]: unknown;
}

const PAGE_SIZE = 1000;
const MAX_EXPORT_ROWS = 50000;
const ALLOWED_DATASETS = new Set(['diagnostic', 'sus', 'attempts']);

function anonymizeUserId(uid: unknown, salt: string): string {
  const clean = typeof uid === 'string' && uid.trim() ? uid.trim() : 'unknown';
  const digest = createHmac('sha256', salt)
    .update(clean)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  return `PARTICIPANT_${digest}`;
}

async function fetchAllRows(
  supabase: NonNullable<ReturnType<typeof getSupabaseAdminClient>>,
  table: string,
  columns: string
): Promise<{ rows: RowRecord[]; errorMessage: string | null }> {
  const allRows: RowRecord[] = [];
  let offset = 0;

  while (true) {
    const baseQuery = supabase
      .from(table)
      .select(columns)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true }) as unknown as {
      range?: (
        from: number,
        to: number
      ) => Promise<{ data: RowRecord[] | null; error: { message: string } | null }>;
      then?: PromiseLike<{ data: RowRecord[] | null; error: { message: string } | null }>['then'];
    };

    const result =
      typeof baseQuery.range === 'function'
        ? await baseQuery.range(offset, offset + PAGE_SIZE - 1)
        : await (baseQuery as unknown as Promise<{
            data: RowRecord[] | null;
            error: { message: string } | null;
          }>);

    if (result.error) {
      return { rows: [], errorMessage: result.error.message };
    }
    const batch = result.data || [];
    allRows.push(...batch);
    if (
      typeof baseQuery.range !== 'function' ||
      batch.length < PAGE_SIZE ||
      allRows.length >= MAX_EXPORT_ROWS
    ) {
      break;
    }
    offset += PAGE_SIZE;
  }

  return { rows: allRows.slice(0, MAX_EXPORT_ROWS), errorMessage: null };
}

function buildCsvResponse(
  filename: string,
  header: string[],
  matrix: unknown[][],
  rateLimit: RateLimitResult
): Response {
  const lines = [
    header.join(','),
    ...matrix.map((cols) => cols.map((cell) => escapeCsvCell(cell)).join(',')),
  ];
  return new Response(lines.join('\n'), {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
      ...buildRateLimitHeaders(rateLimit),
    },
  });
}

/**
 * GET /api/v1/research/export?dataset=diagnostic|sus|attempts
 * PIN-guarded anonymized CSV exporter backed by Supabase Service Role.
 */
export async function GET(request: Request) {
  const rateLimit = await checkRateLimitDistributed(`export:${getClientIp(request)}`, 20, 60000);
  if (!rateLimit.isAllowed) {
    return NextResponse.json(
      { error: 'Terlalu banyak permintaan ekspor data.' },
      { status: 429, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  const configuredPin = (process.env.RESEARCHER_PIN || '').trim();
  if (!verifyResearcherPin(request, configuredPin, { minLength: 8 })) {
    return NextResponse.json({ error: 'PIN peneliti tidak valid.' }, { status: 403 });
  }
  const exportSalt = (process.env.EXPORT_ANONYMIZATION_SALT || configuredPin).trim();

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return NextResponse.json(
      { error: 'Koneksi admin Supabase belum dikonfigurasi.' },
      { status: 503 }
    );
  }

  const { searchParams } = new URL(request.url);
  const dataset = searchParams.get('dataset') || 'diagnostic';
  if (!ALLOWED_DATASETS.has(dataset)) {
    return NextResponse.json({ error: 'Dataset ekspor tidak dikenal.' }, { status: 400 });
  }

  try {
    if (dataset === 'sus') {
      const { rows, errorMessage } = await fetchAllRows(
        supabase,
        'sus_evaluations',
        'id, user_id, sus_score, responses, feedback_text, created_at'
      );
      if (errorMessage) {
        console.error('[export sus] DB error:', errorMessage);
        return NextResponse.json({ error: 'Gagal mengekspor data riset.' }, { status: 500 });
      }

      return buildCsvResponse(
        'fluenzy_sus_evaluations.csv',
        ['participant_id', 'sus_score', 'responses_json', 'feedback_text', 'created_at'],
        rows.map((r) => [
          anonymizeUserId(r.user_id, exportSalt),
          r.sus_score,
          JSON.stringify(r.responses ?? []),
          r.feedback_text ?? '',
          r.created_at,
        ]),
        rateLimit
      );
    }

    if (dataset === 'attempts') {
      const { rows, errorMessage } = await fetchAllRows(
        supabase,
        'attempt_logs',
        'user_id, stage_id, exercise_type, is_correct, accuracy, response_time_ms, created_at'
      );
      if (errorMessage) {
        console.error('[export attempts] DB error:', errorMessage);
        return NextResponse.json({ error: 'Gagal mengekspor data riset.' }, { status: 500 });
      }

      return buildCsvResponse(
        'fluenzy_attempt_logs.csv',
        ['participant_id', 'stage_id', 'exercise_type', 'is_correct', 'accuracy', 'response_time_ms', 'created_at'],
        rows.map((r) => [
          anonymizeUserId(r.user_id, exportSalt),
          r.stage_id,
          r.exercise_type,
          r.is_correct,
          r.accuracy,
          r.response_time_ms,
          r.created_at,
        ]),
        rateLimit
      );
    }

    const { rows, errorMessage } = await fetchAllRows(
      supabase,
      'diagnostic_assessments',
      'id, user_id, phase, score_percent, cefr_band, details, created_at'
    );
    if (errorMessage) {
      console.error('[export diagnostic] DB error:', errorMessage);
      return NextResponse.json({ error: 'Gagal mengekspor data riset.' }, { status: 500 });
    }

    return buildCsvResponse(
      'fluenzy_diagnostic_assessments.csv',
      [
        'participant_id',
        'phase',
        'score_percent',
        'cefr_band',
        'speaking_skipped',
        'objective_correct',
        'objective_total',
        'speaking_avg_accuracy',
        'created_at',
      ],
      rows.map((r) => {
        const details =
          r.details && typeof r.details === 'object'
            ? (r.details as Record<string, unknown>)
            : {};
        return [
          anonymizeUserId(r.user_id, exportSalt),
          r.phase,
          r.score_percent,
          r.cefr_band,
          details.speaking_skipped ?? false,
          details.objective_correct ?? '',
          details.objective_total ?? '',
          details.speaking_avg_accuracy ?? '',
          r.created_at,
        ];
      }),
      rateLimit
    );
  } catch (err) {
    console.error('[/api/v1/research/export] Error:', err);
    return NextResponse.json({ error: 'Gagal mengekspor data riset.' }, { status: 500 });
  }
}
