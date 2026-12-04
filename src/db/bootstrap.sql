-- =====================================================================================
-- Prepjini bootstrap SQL
--
-- Runs on every API boot AFTER sequelize.sync({ alter: true }) (only when DB_SYNC=true).
-- It holds the parts of spec §5 that Sequelize models cannot express:
--   * CHECK constraints
--   * unique / partial-unique / expression indexes
--   * GiST (ltree) and GIN (pg_trgm) indexes
--   * the deferrable "exactly 4 options, exactly 1 correct" constraint trigger
--
-- Every statement MUST be idempotent (IF NOT EXISTS / CREATE OR REPLACE / guarded DO blocks).
-- Production (DB_SYNC=false): run this file manually after deploying model changes.
--
-- Changing a CHECK list: add a new constraint name (e.g. users_role_check_v2) and drop the
-- old one in the same block, otherwise the IF NOT EXISTS guard will skip it.
-- Value lists must match src/shared/enums.ts (a unit test checks this).
-- =====================================================================================

-- ---------- helper: add a CHECK constraint once ----------
CREATE OR REPLACE FUNCTION pj_add_check(tbl regclass, cname text, expr text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = tbl AND conname = cname) THEN
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (%s)', tbl, cname, expr);
  END IF;
END $$;

-- ---------- UUID v7 ids ----------
-- PG17 has no built-in uuidv7() (PG18 does: then make this function body `SELECT uuidv7()`).
-- Takes a random v4 UUID, overwrites the first 48 bits with the unix-ms timestamp, and flips
-- the version nibble from 4 to 7 (RFC 9562). The variant bits from v4 are already correct.
CREATE OR REPLACE FUNCTION pj_uuidv7() RETURNS uuid
LANGUAGE sql VOLATILE PARALLEL SAFE AS $$
  SELECT encode(
    set_bit(
      set_bit(
        overlay(uuid_send(gen_random_uuid())
                PLACING substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
                FROM 1 FOR 6),
        52, 1),
      53, 1),
    'hex')::uuid
$$;

-- The app generates ids in Node; this DB default is for rows inserted with raw SQL / pgAdmin.
-- sync({alter}) drops a default it doesn't know about, so re-apply it to every uuid `id` column
-- on each boot (also covers tables added later, e.g. the AI developer's generation_jobs).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public' AND c.column_name = 'id' AND c.data_type = 'uuid'
      AND t.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN id SET DEFAULT pj_uuidv7()', r.table_name);
  END LOOP;
END $$;

-- ---------- tenants ----------
CREATE UNIQUE INDEX IF NOT EXISTS tenants_slug_uq ON tenants (slug);
CREATE UNIQUE INDEX IF NOT EXISTS tenants_one_platform_uq ON tenants (is_platform) WHERE is_platform;

-- ---------- users ----------
SELECT pj_add_check('users', 'users_role_check', $c$role IN ('super_admin','content_admin','teacher','student')$c$);
SELECT pj_add_check('users', 'users_preferred_language_check', $c$preferred_language IN ('en','hi','sa')$c$);
SELECT pj_add_check('users', 'users_status_check', $c$status IN ('active','suspended','deleted')$c$);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (email);
CREATE UNIQUE INDEX IF NOT EXISTS users_external_uq ON users (external_provider, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_tenant_role_idx ON users (tenant_id, role);

-- ---------- taxonomy_nodes ----------
SELECT pj_add_check('taxonomy_nodes', 'taxonomy_level_check', $c$level IN ('subject','chapter','topic','subtopic')$c$);
SELECT pj_add_check('taxonomy_nodes', 'taxonomy_status_check', $c$status IN ('proposed','active','archived')$c$);
SELECT pj_add_check('taxonomy_nodes', 'taxonomy_description_len_check', $c$description IS NULL OR char_length(description) <= 1000$c$);
-- grades replace the spec's grade_min/grade_max (set on chapters, copied to topics/subtopics,
-- subject = union of its chapters; that copy/union rule lives in the S1 taxonomy service).
SELECT pj_add_check('taxonomy_nodes', 'taxonomy_grades_values_check', $c$grades <@ ARRAY[1,2,3,4,5,6,7,8,9,10,11,12]::smallint[]$c$);
SELECT pj_add_check('taxonomy_nodes', 'taxonomy_root_is_subject_check', $c$(parent_id IS NULL) = (level = 'subject')$c$);
-- spec: UNIQUE (parent_id, slug). COALESCE so two root subjects cannot share a slug either.
CREATE UNIQUE INDEX IF NOT EXISTS taxonomy_parent_slug_uq
  ON taxonomy_nodes (COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), slug);
-- US-1.1: sibling names unique, case-insensitive (archived nodes don't block reuse of a name)
CREATE UNIQUE INDEX IF NOT EXISTS taxonomy_sibling_name_uq
  ON taxonomy_nodes (COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name))
  WHERE status <> 'archived';
CREATE INDEX IF NOT EXISTS taxonomy_path_gist ON taxonomy_nodes USING gist (path);
CREATE INDEX IF NOT EXISTS taxonomy_name_trgm ON taxonomy_nodes USING gin (name gin_trgm_ops);
-- tree filter ?grade=N  ->  WHERE grades @> ARRAY[N]::smallint[]
CREATE INDEX IF NOT EXISTS taxonomy_grades_gin ON taxonomy_nodes USING gin (grades);
CREATE INDEX IF NOT EXISTS taxonomy_parent_idx ON taxonomy_nodes (parent_id, sort_order);

-- ---------- taxonomy_node_translations ----------
-- Node names in UI languages other than English (English is taxonomy_nodes.name).
-- One row per (node, locale), so adding a UI language adds rows, not columns.
SELECT pj_add_check('taxonomy_node_translations', 'taxonomy_tr_locale_check', $c$locale ~ '^[a-z]{2}(-[A-Z]{2})?$' AND locale <> 'en'$c$);
SELECT pj_add_check('taxonomy_node_translations', 'taxonomy_tr_name_check', $c$char_length(btrim(name)) BETWEEN 1 AND 120$c$);
CREATE UNIQUE INDEX IF NOT EXISTS taxonomy_tr_node_locale_uq ON taxonomy_node_translations (node_id, locale);
CREATE INDEX IF NOT EXISTS taxonomy_tr_name_trgm ON taxonomy_node_translations USING gin (name gin_trgm_ops);
-- One-time move from the old taxonomy_nodes.name_hi column. It does nothing once the column is gone.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name = 'taxonomy_nodes' AND column_name = 'name_hi') THEN
    INSERT INTO taxonomy_node_translations (id, node_id, locale, name)
    SELECT pj_uuidv7(), id, 'hi', btrim(name_hi) FROM taxonomy_nodes
     WHERE name_hi IS NOT NULL AND btrim(name_hi) <> ''
    ON CONFLICT (node_id, locale) DO NOTHING;
    -- Clear the copied names so a translation an admin later deletes is not copied back on the next boot.
    UPDATE taxonomy_nodes SET name_hi = NULL WHERE name_hi IS NOT NULL;
  END IF;
END $$;

-- ---------- questions ----------
SELECT pj_add_check('questions', 'questions_language_check', $c$language IN ('en','hi','sa')$c$);
SELECT pj_add_check('questions', 'questions_difficulty_check', $c$difficulty BETWEEN 1 AND 3$c$);
SELECT pj_add_check('questions', 'questions_bloom_level_check', $c$bloom_level IN ('remember','understand','apply','analyse','evaluate')$c$);
SELECT pj_add_check('questions', 'questions_source_check', $c$source IN ('ai','teacher','import')$c$);
SELECT pj_add_check('questions', 'questions_status_check', $c$status IN ('generated','needs_review','auto_verified','published','rejected','retired')$c$);
SELECT pj_add_check('questions', 'questions_verified_via_check', $c$verified_via IN ('ai','human')$c$);
CREATE INDEX IF NOT EXISTS q_bucket ON questions (subtopic_id, language, difficulty, status);
CREATE UNIQUE INDEX IF NOT EXISTS q_hash_live ON questions (content_hash)
  WHERE status NOT IN ('rejected','retired');
CREATE INDEX IF NOT EXISTS q_stem_trgm ON questions USING gin (stem gin_trgm_ops);
CREATE INDEX IF NOT EXISTS q_root_idx ON questions (root_question_id);
CREATE INDEX IF NOT EXISTS q_created_by_idx ON questions (created_by, created_at DESC);
-- q_embedding_hnsw is added by the AI developer together with the embedding column.

-- ---------- question_options ----------
SELECT pj_add_check('question_options', 'question_options_pos_check', $c$canonical_pos BETWEEN 0 AND 3$c$);
CREATE UNIQUE INDEX IF NOT EXISTS question_options_pos_uq ON question_options (question_id, canonical_pos);

-- "Exactly 4 options and exactly 1 correct", checked at COMMIT (deferrable), so a question and
-- its options must be written in one transaction. Fires on option changes AND on question
-- insert (catches a question saved with no options at all).
CREATE OR REPLACE FUNCTION pj_assert_question_options(qid uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE n int; c int;
BEGIN
  IF qid IS NULL OR NOT EXISTS (SELECT 1 FROM questions WHERE id = qid) THEN
    RETURN; -- question deleted in this transaction (options cascade)
  END IF;
  SELECT count(*), count(*) FILTER (WHERE is_correct) INTO n, c FROM question_options WHERE question_id = qid;
  IF n <> 4 OR c <> 1 THEN
    RAISE EXCEPTION 'Question % must have exactly 4 options and exactly 1 correct (found % options, % correct)', qid, n, c
      USING ERRCODE = 'check_violation', CONSTRAINT = 'question_options_four_one_correct';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION pj_trg_question_options() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'questions' THEN
    PERFORM pj_assert_question_options(NEW.id);
    RETURN NULL;
  END IF;
  IF TG_OP IN ('UPDATE','DELETE') THEN PERFORM pj_assert_question_options(OLD.question_id); END IF;
  IF TG_OP IN ('INSERT','UPDATE') AND (TG_OP = 'INSERT' OR NEW.question_id IS DISTINCT FROM OLD.question_id) THEN
    PERFORM pj_assert_question_options(NEW.question_id);
  END IF;
  RETURN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'question_options_four_one_correct') THEN
    CREATE CONSTRAINT TRIGGER question_options_four_one_correct
      AFTER INSERT OR UPDATE OR DELETE ON question_options
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION pj_trg_question_options();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'questions_have_four_options') THEN
    CREATE CONSTRAINT TRIGGER questions_have_four_options
      AFTER INSERT ON questions
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION pj_trg_question_options();
  END IF;
END $$;

-- ---------- question_reviews / question_reports ----------
SELECT pj_add_check('question_reviews', 'question_reviews_action_check', $c$action IN ('approve','reject','edit','admin_verify','retire','restore')$c$);
CREATE INDEX IF NOT EXISTS question_reviews_question_idx ON question_reviews (question_id, created_at DESC);

SELECT pj_add_check('question_reports', 'question_reports_reason_check', $c$reason IN ('wrong_answer','multiple_correct','unclear','typo','out_of_syllabus','offensive','other')$c$);
SELECT pj_add_check('question_reports', 'question_reports_status_check', $c$status IN ('open','resolved','dismissed')$c$);
SELECT pj_add_check('question_reports', 'question_reports_details_len_check', $c$details IS NULL OR char_length(details) <= 500$c$);
CREATE INDEX IF NOT EXISTS question_reports_open_idx ON question_reports (question_id) WHERE status = 'open';

-- ---------- question_events (lifecycle timeline; values match QUESTION_EVENTS / EVENT_ACTOR_KINDS) ----------
SELECT pj_add_check('question_events', 'question_events_event_check', $c$event IN ('created','generated','ai_verified','ai_published','edited','new_version','approved','rejected','admin_verified','retired','restored','reported','report_resolved','report_dismissed')$c$);
SELECT pj_add_check('question_events', 'question_events_actor_kind_check', $c$actor_kind IN ('user','ai','system')$c$);
CREATE INDEX IF NOT EXISTS question_events_root_idx ON question_events (root_question_id, created_at, id);
CREATE INDEX IF NOT EXISTS question_events_question_idx ON question_events (question_id, created_at DESC);

-- ---------- audit_log ----------
CREATE INDEX IF NOT EXISTS audit_log_tenant_created_idx ON audit_log (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_log_actor_idx ON audit_log (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_log_entity_idx ON audit_log (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS audit_log_action_idx ON audit_log (action, created_at DESC);

-- =====================================================================================
-- AI section (owner: AI developer, AI-plan §4 S0–S1 item 1). Value lists match src/shared/enums.ts.
-- =====================================================================================

-- ---------- questions.embedding (column declared on the Question model) ----------
-- HNSW = pgvector's approximate nearest-neighbour index, using cosine distance (`<=>`).
-- Note: questionbank repo.nearestSystem deliberately does NOT use it (it does an exact scan
-- per subtopic + language; see the comment there for why).
CREATE INDEX IF NOT EXISTS q_embedding_hnsw ON questions USING hnsw (embedding vector_cosine_ops);
-- "questions of job X in status Y" (crash resume in the generation worker). Partial: only
-- AI-generated questions have a generation_job_id, so other rows are not indexed.
CREATE INDEX IF NOT EXISTS q_generation_job_idx ON questions (generation_job_id, status)
  WHERE generation_job_id IS NOT NULL;

-- ---------- generation_jobs ----------
-- CHECK constraints (pj_add_check adds each one only if a constraint with that name is missing,
-- so re-running is safe; to change a list, use a new constraint name, see the file header).
SELECT pj_add_check('generation_jobs', 'generation_jobs_language_check', $c$language IN ('en','hi','sa')$c$);
SELECT pj_add_check('generation_jobs', 'generation_jobs_difficulty_check', $c$difficulty BETWEEN 1 AND 3$c$);
-- v2 adds 'exact' (admin asks for exactly N questions); the old constraint is dropped first.
ALTER TABLE generation_jobs DROP CONSTRAINT IF EXISTS generation_jobs_kind_check;
SELECT pj_add_check('generation_jobs', 'generation_jobs_kind_check_v2', $c$kind IN ('on_demand','seed','exact')$c$);
SELECT pj_add_check('generation_jobs', 'generation_jobs_status_check', $c$status IN ('queued','running','paused','completed','partially_completed','failed','cancelled')$c$);
SELECT pj_add_check('generation_jobs', 'generation_jobs_counts_check', $c$requested_count > 0 AND target_count >= 0 AND available_count >= 0$c$);
-- spec §5.4 + `paused` (a paused job keeps the bucket slot so others attach to it)
-- At most ONE active (queued/running/paused) job per subtopic + language + difficulty.
-- This is the final guard behind the Redis lock in generation/service.ts planGeneration: a second
-- insert fails with a unique violation, repo.insertJobIfFree returns null and the caller attaches
-- to the existing job. Finished jobs are outside the WHERE, so history rows never conflict.
-- The status list must match ACTIVE_JOB_STATUSES in src/shared/enums.ts.
CREATE UNIQUE INDEX IF NOT EXISTS one_active_job_per_bucket ON generation_jobs (subtopic_id, language, difficulty)
  WHERE status IN ('queued','running','paused');
-- per-user lookups (e.g. a teacher's jobs today for quota / concurrency) and lookups by status
CREATE INDEX IF NOT EXISTS generation_jobs_requester_idx ON generation_jobs (requested_by, created_at DESC);
CREATE INDEX IF NOT EXISTS generation_jobs_status_idx ON generation_jobs (status, created_at DESC);

-- ---------- question papers (built from the published bank; papers module) ----------
SELECT pj_add_check('question_papers', 'question_papers_status_check', $c$status IN ('draft','ready')$c$);
SELECT pj_add_check('question_paper_rows', 'question_paper_rows_count_check', $c$count BETWEEN 1 AND 200$c$);
SELECT pj_add_check('question_paper_rows', 'question_paper_rows_language_check', $c$language IN ('en','hi','sa')$c$);
CREATE INDEX IF NOT EXISTS question_papers_owner_idx ON question_papers (created_by, updated_at DESC);
CREATE INDEX IF NOT EXISTS question_paper_rows_paper_idx ON question_paper_rows (paper_id, position);
CREATE INDEX IF NOT EXISTS question_paper_items_paper_idx ON question_paper_items (paper_id, row_id, position);
CREATE UNIQUE INDEX IF NOT EXISTS question_paper_items_uq ON question_paper_items (paper_id, question_id);

-- ---------- question_requests (teacher asks an admin for more questions) ----------
SELECT pj_add_check('question_requests', 'question_requests_status_check', $c$status IN ('pending','generating','fulfilled','partially_fulfilled','rejected')$c$);
SELECT pj_add_check('question_requests', 'question_requests_count_check', $c$requested_count BETWEEN 1 AND 200$c$);
CREATE INDEX IF NOT EXISTS question_requests_status_idx ON question_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS question_requests_requester_idx ON question_requests (requested_by, created_at DESC);

-- ---------- ai_usage_ledger ----------
-- One row per AI call (cost metering). Indexes: per tenant + time, by time (daily spend and the
-- usage report), and per job (partial: calls outside a job, e.g. verification, have no job_id).
SELECT pj_add_check('ai_usage_ledger', 'ai_usage_ledger_provider_check', $c$provider IN ('gemini','fake','ollama')$c$);
SELECT pj_add_check('ai_usage_ledger', 'ai_usage_ledger_purpose_check', $c$purpose IN ('generate','verify','embed')$c$);
CREATE INDEX IF NOT EXISTS ai_usage_day ON ai_usage_ledger (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS ai_usage_created_idx ON ai_usage_ledger (created_at);
CREATE INDEX IF NOT EXISTS ai_usage_job_idx ON ai_usage_ledger (job_id) WHERE job_id IS NOT NULL;
