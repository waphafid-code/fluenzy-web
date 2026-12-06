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
});
