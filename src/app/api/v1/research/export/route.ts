import { createHmac } from 'node:crypto';
import { NextResponse } from 'next/server';
import { escapeCsvCell } from '@/lib/server/csvSanitizer';
import { verifyResearcherPin } from '@/lib/server/pinAuth';
import { buildRateLimitHeaders, checkRateLimitDistributed, getClientIp, type RateLimitResult } from '@/lib/server/rateLimiter';
import { getFirebaseAdminFirestore } from '@/lib/server/firebaseAdmin';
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

function normalizeIsoTimestamp(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof (value as { toDate?: () => Date }).toDate === 'function') {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  return '';
}

async function fetchFirestoreDatasetRows(collectionGroupName: string): Promise<RowRecord[]> {
  const firestore = getFirebaseAdminFirestore();
  if (!firestore) return [];
  try {
    const snap = await firestore.collectionGroup(collectionGroupName).limit(MAX_EXPORT_ROWS).get();
    return snap.docs.map((doc) => {
      const data = doc.data() as Record<string, unknown>;
      const parentUserId = doc.ref.parent.parent?.id;
      return {
        ...data,
        id: data.id ?? doc.id,
        user_id: typeof data.user_id === 'string' && data.user_id ? data.user_id : parentUserId,
        created_at: normalizeIsoTimestamp(data.created_at),
      };
    });
  } catch (err) {
    console.warn(`[export ${collectionGroupName}] Firestore fallback unavailable:`, err);
    return [];
  }
}

function mergeDatasetRows(
  primaryRows: RowRecord[],
  backupRows: RowRecord[],
  keyOf: (row: RowRecord) => string
): RowRecord[] {
  const seen = new Set<string>();
  const merged: RowRecord[] = [];
  for (const row of [...primaryRows, ...backupRows]) {
    const k = keyOf(row);
    if (seen.has(k)) continue;
    seen.add(k);
    merged.push(row);
  }
  merged.sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')));
  return merged.slice(0, MAX_EXPORT_ROWS);
}

interface DatasetExportSpec {
  filename: string;
  supabaseTable: string;
  columns: string;
  collectionGroup: string;
  header: string[];
  dedupKey: (row: RowRecord) => string;
  mapRow: (row: RowRecord, salt: string) => unknown[];
}

const DATASET_SPECS: Record<string, DatasetExportSpec> = {
  sus: {
    filename: 'fluenzy_sus_evaluations.csv',
    supabaseTable: 'sus_evaluations',
    columns: 'id, user_id, sus_score, responses, feedback_text, created_at',
    collectionGroup: 'sus_evaluations',
    header: ['participant_id', 'sus_score', 'responses_json', 'feedback_text', 'created_at'],
    dedupKey: (r) => String(r.user_id || r.id || ''),
    mapRow: (r, salt) => [
      anonymizeUserId(r.user_id, salt),
      r.sus_score,
      JSON.stringify(r.responses ?? []),
      r.feedback_text ?? '',
      r.created_at,
    ],
  },
  attempts: {
    filename: 'fluenzy_attempt_logs.csv',
    supabaseTable: 'attempt_logs',
    columns: 'id, user_id, stage_id, exercise_type, is_correct, accuracy, response_time_ms, created_at',
    collectionGroup: 'attempt_logs',
    header: ['participant_id', 'stage_id', 'exercise_type', 'is_correct', 'accuracy', 'response_time_ms', 'created_at'],
    dedupKey: (r) => String(r.id || `${r.user_id}:${r.stage_id}:${r.created_at}`),
    mapRow: (r, salt) => [
      anonymizeUserId(r.user_id, salt),
      r.stage_id,
      r.exercise_type,
      r.is_correct,
      r.accuracy,
      r.response_time_ms,
      r.created_at,
    ],
  },
  diagnostic: {
    filename: 'fluenzy_diagnostic_assessments.csv',
    supabaseTable: 'diagnostic_assessments',
    columns: 'id, user_id, phase, score_percent, cefr_band, details, created_at',
    collectionGroup: 'diagnostic_assessments',
    header: [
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
    dedupKey: (r) => `${String(r.user_id || '')}:${String(r.phase || r.id || '')}`,
    mapRow: (r, salt) => {
      const details =
        r.details && typeof r.details === 'object'
          ? (r.details as Record<string, unknown>)
          : {};
      return [
        anonymizeUserId(r.user_id, salt),
        r.phase,
        r.score_percent,
        r.cefr_band,
        details.speaking_skipped ?? false,
        details.objective_correct ?? '',
        details.objective_total ?? '',
        details.speaking_avg_accuracy ?? '',
        r.created_at,
      ];
    },
  },
};

/**
 * GET /api/v1/research/export?dataset=diagnostic|sus|attempts
 * PIN-guarded anonymized CSV exporter backed by Supabase Service Role with Firestore fallback/merge.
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
  const firestoreAvailable = Boolean(getFirebaseAdminFirestore());
  if (!supabase && !firestoreAvailable) {
    return NextResponse.json(
      { error: 'Koneksi admin Supabase maupun Firebase belum dikonfigurasi.' },
      { status: 503 }
    );
  }

  const { searchParams } = new URL(request.url);
  const dataset = searchParams.get('dataset') || 'diagnostic';
  const spec = ALLOWED_DATASETS.has(dataset) ? DATASET_SPECS[dataset] : undefined;
  if (!spec) {
    return NextResponse.json({ error: 'Dataset ekspor tidak dikenal.' }, { status: 400 });
  }

  try {
    const primary = supabase
      ? await fetchAllRows(supabase, spec.supabaseTable, spec.columns)
      : { rows: [], errorMessage: 'Supabase not configured' };
    const backupRows = await fetchFirestoreDatasetRows(spec.collectionGroup);

    if (primary.errorMessage && !firestoreAvailable) {
      console.error(`[export ${dataset}] DB error:`, primary.errorMessage);
      return NextResponse.json({ error: 'Gagal mengekspor data riset.' }, { status: 500 });
    }

    const rows = mergeDatasetRows(primary.rows, backupRows, spec.dedupKey);
    return buildCsvResponse(
      spec.filename,
      spec.header,
      rows.map((r) => spec.mapRow(r, exportSalt)),
      rateLimit
    );
  } catch (err) {
    console.error('[/api/v1/research/export] Error:', err);
    return NextResponse.json({ error: 'Gagal mengekspor data riset.' }, { status: 500 });
  }
}
