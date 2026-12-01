import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { normalizeGrades, unionGrades } from '../../src/modules/taxonomy/grades';
import { GRADES } from '../../src/shared/enums';

describe('taxonomy grades', () => {
  it('normalizeGrades dedupes and sorts', () => {
    expect(normalizeGrades([10, 9, 10, 8])).toEqual([8, 9, 10]);
    expect(normalizeGrades([])).toEqual([]);
  });

  it('unionGrades merges chapter grades for a subject', () => {
    expect(
      unionGrades([
        [9, 10],
        [8, 9],
        [12, 8],
      ]),
    ).toEqual([8, 9, 10, 12]);
    expect(unionGrades([])).toEqual([]);
  });

  it('bootstrap.sql CHECK allows exactly GRADES', () => {
    const sql = fs.readFileSync(path.resolve(__dirname, '../../src/db/bootstrap.sql'), 'utf8');
    expect(sql).toContain(`grades <@ ARRAY[${GRADES.join(',')}]::smallint[]`);
    // the old range columns must not be referenced by any statement (comments are fine)
    const code = sql.replace(/--.*$/gm, '');
    expect(code).not.toMatch(/grade_min|grade_max/);
  });
});
