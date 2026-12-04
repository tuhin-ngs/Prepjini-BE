import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  // AI tables (generation_jobs, ai_usage_ledger): their enum lists are checked below too.
  ACTIVE_JOB_STATUSES,
  AI_PROVIDERS,
  AI_PURPOSES,
  GENERATION_JOB_KINDS,
  GENERATION_JOB_STATUSES,
  BLOOM_LEVELS,
  LANGUAGES,
  QUESTION_SOURCES,
  QUESTION_STATUSES,
  REPORT_REASONS,
  REPORT_STATUSES,
  REVIEW_ACTIONS,
  ROLES,
  TAXONOMY_LEVELS,
  TAXONOMY_STATUSES,
  USER_STATUSES,
  VERIFIED_VIA,
  QUESTION_REQUEST_STATUSES,
  PAPER_STATUSES,
  sqlList,
} from '../../src/shared/enums';

// Keeps the CHECK constraints in bootstrap.sql in sync with the TypeScript enums.
const sql = fs.readFileSync(path.resolve(__dirname, '../../src/db/bootstrap.sql'), 'utf8');

describe('bootstrap.sql CHECK lists match src/shared/enums.ts', () => {
  it.each([
    ['users.role', `role IN (${sqlList(ROLES)})`],
    ['users.preferred_language', `preferred_language IN (${sqlList(LANGUAGES)})`],
    ['users.status', `status IN (${sqlList(USER_STATUSES)})`],
    ['taxonomy.level', `level IN (${sqlList(TAXONOMY_LEVELS)})`],
    ['taxonomy.status', `status IN (${sqlList(TAXONOMY_STATUSES)})`],
    ['questions.language', `language IN (${sqlList(LANGUAGES)})`],
    ['questions.bloom_level', `bloom_level IN (${sqlList(BLOOM_LEVELS)})`],
    ['questions.source', `source IN (${sqlList(QUESTION_SOURCES)})`],
    ['questions.status', `status IN (${sqlList(QUESTION_STATUSES)})`],
    ['question_papers.status', `status IN (${sqlList(PAPER_STATUSES)})`],
    ['question_requests.status', `status IN (${sqlList(QUESTION_REQUEST_STATUSES)})`],
    ['questions.verified_via', `verified_via IN (${sqlList(VERIFIED_VIA)})`],
    ['question_reviews.action', `action IN (${sqlList(REVIEW_ACTIONS)})`],
    ['question_reports.reason', `reason IN (${sqlList(REPORT_REASONS)})`],
    ['question_reports.status', `status IN (${sqlList(REPORT_STATUSES)})`],
    // AI tables (AI-plan S1). If someone adds a job status, provider or purpose in enums.ts but
    // forgets bootstrap.sql, Postgres would reject the new value at runtime; this catches it early.
    ['generation_jobs.kind', `kind IN (${sqlList(GENERATION_JOB_KINDS)})`],
    ['generation_jobs.status', `status IN (${sqlList(GENERATION_JOB_STATUSES)})`],
    // The partial unique index that allows only one active (queued/running/paused) job per
    // bucket must use the same "active" list as the code, or the one-job-per-bucket guard breaks.
    ['one_active_job_per_bucket', `WHERE status IN (${sqlList(ACTIVE_JOB_STATUSES)})`],
    ['ai_usage_ledger.provider', `provider IN (${sqlList(AI_PROVIDERS)})`],
    ['ai_usage_ledger.purpose', `purpose IN (${sqlList(AI_PURPOSES)})`],
  ])('%s', (_name, expected) => {
    expect(sql).toContain(expected);
  });

  it('every DDL statement is idempotent', () => {
    const creates = sql.match(/^\s*CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/gm);
    expect(creates).toBeNull();
    expect(sql).not.toMatch(/^\s*CREATE TABLE/m);
  });
});
