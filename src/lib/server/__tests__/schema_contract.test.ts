import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

describe('Supabase Rebuild Schema Contract', () => {
  const migrationPath = path.resolve(
    process.cwd(),
    '..',
    'supabase',
    'migrations',
    '20261207_fluenzy_rebuild_schema.sql'
  );

  it('defines all 7 normalized tables with strict auth.uid() = user_id RLS', () => {
    expect(fs.existsSync(migrationPath)).toBe(true);
    const sql = fs.readFileSync(migrationPath, 'utf8');

    const requiredTables = [
      'profiles',
      'user_stats',
      'stage_progress',
      'review_cards',
      'attempt_logs',
      'diagnostic_assessments',
      'sus_evaluations',
    ];

    for (const table of requiredTables) {
      expect(sql).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS\\s+public\\.${table}`, 'i'));
      expect(sql).toMatch(new RegExp(`ALTER TABLE\\s+public\\.${table}\\s+ENABLE ROW LEVEL SECURITY`, 'i'));
    }

    expect(sql).toContain('auth.uid() = user_id');
  });

  it('enforces append-only RLS on research/telemetry tables, uniqueness constraints, and domain CHECKs', () => {
    const hardeningPath = path.resolve(
      process.cwd(),
      '..',
      'supabase',
      'migrations',
      '20261208_security_rls_hardening.sql'
    );
    expect(fs.existsSync(hardeningPath)).toBe(true);
    const hardenedSql = fs.readFileSync(hardeningPath, 'utf8');

    expect(hardenedSql).toContain('TO authenticated');
    expect(hardenedSql).toMatch(/UNIQUE\s*\(\s*user_id\s*,\s*phase\s*\)/i);
    expect(hardenedSql).toMatch(/UNIQUE\s*\(\s*user_id\s*\)/i);
    expect(hardenedSql).toContain("cefr_level IN ('A1', 'A2', 'B1', 'B2')");
    expect(hardenedSql).toContain("audio_accent IN ('us', 'uk', 'au')");
    expect(hardenedSql).toContain("voice_gender IN ('male', 'female')");
    expect(hardenedSql).toContain('jsonb_array_length(responses) = 10');
    expect(hardenedSql).toMatch(/DROP POLICY IF EXISTS\s+attempt_logs_update_own/i);
    expect(hardenedSql).toMatch(/DROP POLICY IF EXISTS\s+diagnostic_assessments_delete_own/i);
    expect(hardenedSql).toMatch(/DROP POLICY IF EXISTS\s+sus_evaluations_delete_own/i);
    expect(hardenedSql).toMatch(/CREATE TRIGGER\s+trg_profiles_guard/i);
  });

  it('adds gems_updated_at LWW column and BEFORE INSERT OR UPDATE sanity trigger on user_stats', () => {
    const gradeAPath = path.resolve(
      process.cwd(),
      '..',
      'supabase',
      'migrations',
      '20261208_grade_a_server_authority.sql'
    );
    expect(fs.existsSync(gradeAPath)).toBe(true);
    const gradeASql = fs.readFileSync(gradeAPath, 'utf8');

    expect(gradeASql).toContain('gems_updated_at');
    expect(gradeASql).toMatch(/ALTER COLUMN\s+gems_updated_at\s+SET\s+NOT\s+NULL/i);
    expect(gradeASql).toMatch(/DROP POLICY IF EXISTS\s+user_stats_delete_own/i);
    expect(gradeASql).toMatch(/CREATE OR REPLACE FUNCTION\s+public\.enforce_user_stats_sanity/i);
    expect(gradeASql).toContain('NEW.xp < OLD.xp');
    expect(gradeASql).toContain('NEW.gems := OLD.gems');
    expect(gradeASql).toContain("INTERVAL '5 minutes'");
    expect(gradeASql).toMatch(/CREATE TRIGGER\s+trg_user_stats_sanity/i);
    expect(gradeASql).toContain("ERRCODE = '23514'");
  });
});
