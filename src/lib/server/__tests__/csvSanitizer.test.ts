import { describe, expect, it } from 'vitest';
import { escapeCsvCell } from '../csvSanitizer';

describe('CWE-1236 Strict CSV Formula Sanitizer', () => {
  it('escapes formula triggers preceded by whitespace or newlines', () => {
    expect(escapeCsvCell(' =cmd|calc!A0')).toBe('"\' =cmd|calc!A0"');
    expect(escapeCsvCell('  +SUM(1,2)')).toBe('"\'  +SUM(1,2)"');
    expect(escapeCsvCell('\n=1+1')).toBe('"\'\n=1+1"');
    expect(escapeCsvCell('\r-2+3')).toBe('"\'\r-2+3"');
    expect(escapeCsvCell('Safe learner feedback')).toBe('"Safe learner feedback"');
  });
});
