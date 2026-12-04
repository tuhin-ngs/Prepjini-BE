/**
 * npm run backfill:question-events [-- --dry]
 *
 * One-time fill of question_events (the per-question history timeline) for questions that existed
 * before the table did. Safe to re-run: a version chain that already has any event is skipped.
 *
 * Built from what the old tables recorded:
 * - questions          → created / generated (version 1) or new_version (later versions)
 * - question_reviews   → approved / rejected / edited / admin_verified / retired / restored
 *                        (the "Superseded by…" / "New version of…" edit rows are covered by new_version)
 * - question_reports   → reported, plus report_resolved / report_dismissed. The resolve time comes
 *                        from resolved_at or the audit_log row; otherwise it is guessed and the
 *                        event gets meta.approxTime = true.
 * - audit_log          → ai_verified / ai_published (with from/to status)
 * Old edits have no content diff (meta.backfilled = true); the UI says "details not recorded".
 * --dry: only count how many version chains would be filled.
 */
import { QueryTypes } from 'sequelize';
import { sequelize } from '../src/config/db.config';
import { closeDb, initDb } from '../src/db';
import { say } from './ai-eval/lib';

const TARGETS = `
  CREATE TEMP TABLE bf_targets ON COMMIT DROP AS
  SELECT q.id, COALESCE(q.root_question_id, q.id) AS root
    FROM questions q
   WHERE NOT EXISTS (SELECT 1 FROM question_events e WHERE e.root_question_id = COALESCE(q.root_question_id, q.id))`;

const STEPS: { name: string; sql: string }[] = [
  {
    name: 'created / generated / new_version',
    sql: `
      INSERT INTO question_events (root_question_id, question_id, tenant_id, actor_id, actor_kind, event, meta, created_at)
      SELECT t.root, q.id, q.owner_tenant_id, q.created_by,
             CASE WHEN q.previous_version_id IS NULL AND q.source = 'ai' THEN 'ai'
                  WHEN q.created_by IS NULL THEN 'system' ELSE 'user' END,
             CASE WHEN q.previous_version_id IS NOT NULL THEN 'new_version'
                  WHEN q.source = 'ai' THEN 'generated' ELSE 'created' END,
             CASE WHEN q.previous_version_id IS NOT NULL THEN
                    jsonb_build_object('fromVersion', q.version - 1, 'toVersion', q.version,
                                       'previousQuestionId', q.previous_version_id, 'backfilled', true)
                  WHEN q.source = 'ai' THEN
                    jsonb_build_object('generationJobId', q.generation_job_id, 'model', q.ai_model, 'backfilled', true)
                  ELSE jsonb_build_object('backfilled', true) END,
             q.created_at
        FROM bf_targets t JOIN questions q ON q.id = t.id`,
  },
  {
    name: 'reviews',
    sql: `
      INSERT INTO question_events (root_question_id, question_id, tenant_id, actor_id, actor_kind, event, comment, meta, created_at)
      SELECT t.root, r.question_id, q.owner_tenant_id, r.reviewer_id, 'user',
             CASE r.action WHEN 'approve' THEN 'approved' WHEN 'reject' THEN 'rejected'
                           WHEN 'admin_verify' THEN 'admin_verified' WHEN 'retire' THEN 'retired'
                           WHEN 'restore' THEN 'restored' ELSE 'edited' END,
             r.comment, jsonb_build_object('backfilled', true), r.created_at
        FROM bf_targets t
        JOIN question_reviews r ON r.question_id = t.id
        JOIN questions q ON q.id = t.id
       WHERE NOT (r.action = 'edit' AND r.comment IS NOT NULL
                  AND (r.comment LIKE 'Superseded by version %' OR r.comment LIKE 'New version of %'))`,
  },
  {
    name: 'reports',
    sql: `
      INSERT INTO question_events (root_question_id, question_id, tenant_id, actor_id, actor_kind, event, comment, meta, created_at)
      SELECT t.root, rep.question_id, q.owner_tenant_id, rep.reported_by, 'user', 'reported', rep.details,
             jsonb_build_object('reportId', rep.id, 'reason', rep.reason, 'backfilled', true), rep.created_at
        FROM bf_targets t
        JOIN question_reports rep ON rep.question_id = t.id
        JOIN questions q ON q.id = t.id`,
  },
  {
    name: 'report resolutions',
    sql: `
      INSERT INTO question_events (root_question_id, question_id, tenant_id, actor_id, actor_kind, event, comment, meta, created_at)
      SELECT t.root, rep.question_id, q.owner_tenant_id, rep.resolved_by,
             CASE WHEN rep.resolved_by IS NULL THEN 'system' ELSE 'user' END,
             CASE rep.status WHEN 'resolved' THEN 'report_resolved' ELSE 'report_dismissed' END,
             a.after->>'comment',
             jsonb_build_object('reportId', rep.id, 'reason', rep.reason, 'reportedBy', rep.reported_by,
                                'backfilled', true, 'approxTime', rep.resolved_at IS NULL AND a.created_at IS NULL),
             COALESCE(rep.resolved_at, a.created_at,
                      (SELECT max(r.created_at) FROM question_reviews r
                        WHERE r.question_id = rep.question_id AND r.action = 'retire'),
                      rep.created_at)
        FROM bf_targets t
        JOIN question_reports rep ON rep.question_id = t.id AND rep.status <> 'open'
        JOIN questions q ON q.id = t.id
        LEFT JOIN LATERAL (
             SELECT al.created_at, al.after FROM audit_log al
              WHERE al.entity_type = 'question_report' AND al.entity_id = rep.id
              ORDER BY al.created_at DESC LIMIT 1) a ON true`,
  },
  {
    name: 'AI verification / AI publish',
    sql: `
      INSERT INTO question_events (root_question_id, question_id, tenant_id, actor_id, actor_kind, event,
                                   from_status, to_status, meta, created_at)
      SELECT t.root, al.entity_id, q.owner_tenant_id, NULL, 'ai',
             CASE al.action WHEN 'question.verification' THEN 'ai_verified' ELSE 'ai_published' END,
             al.before->>'status', al.after->>'status',
             jsonb_build_object('backfilled', true), al.created_at
        FROM bf_targets t
        JOIN audit_log al ON al.entity_type = 'question' AND al.entity_id = t.id
                         AND al.action IN ('question.verification', 'question.ai_publish')
        JOIN questions q ON q.id = t.id`,
  },
];

const main = async () => {
  const dry = process.argv.includes('--dry');
  await initDb({ sync: false });
  await sequelize.transaction(async (t) => {
    await sequelize.query(TARGETS, { transaction: t });
    const [row] = await sequelize.query<{ chains: string; questions: string }>(
      'SELECT count(DISTINCT root) AS chains, count(*) AS questions FROM bf_targets',
      { type: QueryTypes.SELECT, transaction: t },
    );
    say(`${row?.chains ?? 0} version chain(s), ${row?.questions ?? 0} question row(s) without history`);
    if (dry) return;
    for (const step of STEPS) {
      const [, n] = await sequelize.query(step.sql, { transaction: t });
      say(
        `  ${step.name}: ${typeof n === 'number' ? n : ((n as { rowCount?: number })?.rowCount ?? '?')} event(s)`,
      );
    }
  });
  say(dry ? 'dry run: nothing written' : 'done');
};

main()
  .catch((err: Error) => {
    console.error('backfill failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
