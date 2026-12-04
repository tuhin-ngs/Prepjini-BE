# Prepjini — Backend Plan (Phase 1: S0–S2)

Owner: Backend developer
Repo: Prepjini-BE (shared with the AI developer, see AI-plan.md)
Stack: Node.js 20+, TypeScript, Express 5, Sequelize (postgres), zod, ioredis, BullMQ, winston
Spec: Prepjini-FE/docs/LearnJini_Assessment_Engine_V1_Spec 1.docx (sections 3, 4, 5, 7, 13, 15, 19)
Reference implementation patterns: LearnJini-BE (src/config/db.config.ts, queue.config.ts,
redisCache.config.ts; controller → service → repository split; swagger setup)

> **Current decisions (these override the original text below, which is kept as history):**
> - **npm** (not pnpm), **PostgreSQL 17** + pgvector (not 18), CommonJS like LearnJini-BE.
> - **Schema:** Sequelize models + `sequelize.sync({alter:true})` + idempotent `src/db/bootstrap.sql`
>   (not sequelize-cli migrations). Run `npm run dev` / `npm run seed`, not `pnpm migrate`.
> - **Responses:** LearnJini envelope `{status, statusCode, message, payload}`; errors
>   `{status:false, statusCode, message, code, details?}` (not `{error:{...}}`).
> - **IDs:** UUID v7 (Node `newId()` + DB default `pj_uuidv7()`).
> - **Taxonomy grades** and other S1 choices: see §9 and `docs/S1-taxonomy-questionbank-explained.md`.
> - Explanations: `docs/S0-foundation-explained.md`. AI developer starts at `docs/AI-dev-start-here.md`.

## 1. Goal for this phase
A running API + worker skeleton with auth, RBAC, tenancy, taxonomy and a complete question bank
(author, search, version, review), ready for the AI developer to plug the generation pipeline into.

## 2. Ownership split with the AI developer
| Area | Owner |
|---|---|
| Repo scaffold, config, env, logging, errors, swagger, CI | **BE** |
| Auth, users, tenants, RBAC, audit log, rate-limit helper | **BE** |
| Taxonomy module | **BE** |
| Question bank module (CRUD, search, versioning, review, reports, bucket health) | **BE** |
| Migrations for core tables | **BE** |
| `src/ai/*`, `src/modules/generation/*`, worker generation processors | **AI** |
| Migrations for AI tables (generation_jobs, ai_usage_ledger, questions.embedding + HNSW index, app_settings) | **AI** |
| `src/content/*` (sanitise, KaTeX validate, normalise, hash) | **BE** builds it; AI uses it |

Rules: modules talk only via exported `service.ts` functions, never other modules' models/tables.
Both devs work on feature branches with PR review by the other dev for shared files
(`src/shared/*`, `src/config/*`, migrations).

## 3. Folder structure
src/
  server.ts                     Express API entry
  worker.ts                     BullMQ worker entry (BE creates it; AI registers processors)
  config/                       env.ts (zod-validated), db.ts, redis.ts, queue.ts, logger.ts, swagger.ts
  shared/                       permissions.ts, errors.ts (codes), enums.ts, pagination.ts, dto/*.ts (zod)
  middlewares/                  auth, requirePermission, validate(zod), rateLimit, idempotency, errorHandler, requestId
  content/                      sanitizeMd, validateKatex, normalize, contentHash, scriptRatio
  modules/
    identity/  taxonomy/  questionbank/  admin/        (BE)
    generation/                                         (AI)
      each: routes.ts controller.ts service.ts repo.ts schemas.ts models/ *.test.ts
  ai/                                                   (AI)
migrations/   seeders/   docs/plan/

## 4. Work items

### S0: Foundations
1. **Prerequisites:** install pgvector into local PostgreSQL 18 (Windows prebuilt DLL + control files). Fallback is Postgres in Docker `pgvector/pgvector:pg18`. Create `prepjini_dev` and `prepjini_test`. Enable `pgcrypto, citext, ltree, vector, pg_trgm` in the first migration.
2. **Scaffold:** pnpm, tsconfig strict, eslint/prettier, Vitest, `.env.example` (all vars from spec §19), zod-validated env loader, winston JSON logger with requestId/userId/tenantId and no PII or answer keys.
3. **HTTP basics:** base path `/api/v1`. Error envelope `{error:{code,message,details}}` with codes VALIDATION_FAILED, NOT_FOUND, FORBIDDEN, UNAUTHENTICATED, ENTITLEMENT_REQUIRED, BUDGET_EXCEEDED, POOL_INSUFFICIENT, ATTEMPT_CLOSED, CONFLICT, RATE_LIMITED. Also cursor pagination `{items,nextCursor}`, an Idempotency-Key middleware (Redis, 24 h), CORS for the FE origin, helmet, compression.
4. **OpenAPI:** generated from zod schemas (`@asteasolutions/zod-to-openapi`) and served at `/api/v1/docs` + `/api/v1/docs.json` outside production. The FE generates types from this.
5. **Migrations (sequelize-cli, raw SQL, forward-only; never `sequelize.sync`).** Tables: `tenants`, `users` (spec §5.1 + `password_hash`, `email_verified_at`, `external_provider`, `external_id` for future SSO), `taxonomy_nodes` (§5.2, but with `grades smallint[]` instead of `grade_min`/`grade_max`; see §9), `questions` WITHOUT the embedding column (AI adds it), `question_options` (§5.3) + deferrable constraint trigger "exactly 4 options, exactly 1 correct", `question_reviews`, `question_reports` (§5.4), `audit_log` (§5.8). Keep all spec CHECKs and indexes (`q_bucket`, `q_hash_live` partial unique, `q_stem_trgm`, `taxonomy_path_gist`, `taxonomy_name_trgm`).
6. **Seeders:** platform tenant "Prepjini", a super admin from env, and sample taxonomy (Maths › Trigonometry…, English, Hindi).
7. **Identity module:** `POST /auth/signup` (student), `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`, `POST /auth/forgot-password`, `POST /auth/reset-password`. bcrypt + JWT in an HTTP-only Secure SameSite cookie. Admin endpoints `GET/POST/PATCH /admin/users` to create teachers/content admins and change roles.
8. **RBAC:** `src/shared/permissions.ts` holds the static role → capability map from spec §3.2, plus `requirePermission(cap)` middleware. Every repo function takes `ctx {tenantId,userId,role}` and scopes queries.
9. **Audit:** `audit.record(ctx, action, entityType, entityId, before, after)` service, used by every state change.
10. **Worker entry:** `src/worker.ts` connects to Redis/DB and loads processor modules from a registry, so the AI dev can add generation processors without editing BE files beyond one import line.

### S1: Taxonomy (US-1.1, 1.4)
- Service rules: child level = parent level + 1. Only subtopics hold questions, and subtopics have no children. Sibling names are unique case-insensitively. Rename/move recomputes ltree `path` for the whole subtree in one transaction. Archive never deletes. Description is limited to 1000 chars. Every change is audited.
- Grade rules (§9): only chapters accept `grades` as input (≥ 1 value, each 1–12; store deduped + sorted via `taxonomy/grades.ts`). Topics and subtopics always carry exactly their chapter's grades; a subject carries the union of its chapters' grades. Creating, updating or moving a chapter copies its grades to its whole subtree and recomputes the old and new subject's union in the same transaction. Moving a topic to another chapter makes it (and its subtopics) take that chapter's grades. Grades sent for a subject, topic or subtopic → 400 VALIDATION_FAILED.
- Tree filter `?grade=N` matches `grades @> ARRAY[N]` (GIN index `taxonomy_grades_gin`).
- Endpoints: `GET /taxonomy/tree?subject=&grade=&board=&exam=` (Redis cached, invalidated on change, < 300 ms for 5k nodes), `GET /taxonomy/search?q=` (trigram, returns full path), `POST /taxonomy/nodes`, `PATCH /taxonomy/nodes/:id`.
- Exported service for the AI dev: `taxonomy.getSubtopicContext(id)` returns `{subject, chapter, topic, subtopic, description, grades, boards, exams, languages}` (`grades: number[]`, e.g. `[9, 10]`).

### S1: Question bank (US-3.2, 3.3, 3.4, 3.5)
- `src/content`: `sanitizeMd` (strip HTML), `validateKatex` (katex.renderToString throwOnError + mhchem), `normalize` (NFC, trim, casefold, collapse whitespace), `contentHash` (sha256 of normalised stem + sorted normalised options), `devanagariRatio(text)` (maths excluded).
- Endpoints (spec §13.2):
  - `POST /questions` authors a question. It runs the static checks from the AI-owned `generation.staticChecks()` (shared function), computes the hash and rejects exact duplicates. Status is `generated`, then it calls `generation.enqueueVerification(questionId)` (AI service) for embed + verify.
  - `GET /questions` supports all §7.2 filters, trigram search with highlight, cursor pagination, and < 500 ms at 500k rows. Teachers see published + own unpublished; admins see all.
  - `GET /questions/:id` returns the full question incl. key, verification JSON, versions and stats placeholder.
  - `PATCH /questions/:id`: unpublished edits apply in place (own drafts for teachers). A published edit creates a new row with version+1, previous_version_id and root_question_id, and the old row becomes retired `superseded`. Admin only.
  - `POST /questions/:id/review` with approve | reject (reason) | admin_verify | retire | restore. It enforces spec §6.7 transitions and role rules (teacher may approve only `auto_verified`).
  - `POST /questions/review/bulk` approves `auto_verified` only.
  - `POST /questions/:id/reports`; `GET /review-queue` (needs_review, reported ≥ 3 open or teacher wrong_answer, auto-flagged).
  - `GET /buckets/:subtopicId/health` returns counts per language × difficulty × status.
- On any publish/retire, call `generation.invalidatePoolCache(bucket)` (AI service) or emit a `question.statusChanged` event.
- **Exported service for the AI dev** (`questionbank/service.ts`):
  - `countPublished(bucket)`, `listStemsForAvoid(bucket, limit=30)`
  - `insertGeneratedBatch(ctx, jobId, items[])` inserts questions + options in one transaction, enforcing hash uniqueness, and returns inserted ids and skipped duplicates
  - `setVerification(questionId, verification, status)`, `findByHash(hash)`
  - `findSimilar(questionId, k=3)` (uses the embedding column once the AI migration exists)

### S2: Support for AI work
- Review endpoints return the `verification` JSON and similar questions (via `questionbank.findSimilar`).
- `GET /admin/audit-log` (filter by actor, action, entity, date).
- Pair with the AI dev on the integration test "author question → verification job → status updated".

## 5. Endpoint ownership summary
BE: /auth/*, /admin/users, /admin/audit-log, /taxonomy/*, /questions/*, /review-queue, /buckets/*
AI: /generation/*, /admin/ai-usage, /admin/settings (see AI-plan.md)

## 6. Testing
- Unit (Vitest): permissions map, content helpers (NFC, Devanagari, hash stability), taxonomy level rules, grade copy-down/union and path recompute, question state transitions, versioning.
- Integration (Vitest + `prepjini_test` DB + Redis): tenant scoping (cross-tenant access fails), sibling uniqueness, publish → new version keeps old attempts' reference, review role rules.
- Contract: snapshot of OpenAPI. Student-facing DTOs must not contain `is_correct`, `rationale` or `explanation` (needed from S4; add the test harness now).

## 7. Definition of Done
Spec §18.2. Acceptance criteria demonstrated, ≥ 80% coverage on new business logic, zod schemas
+ OpenAPI updated, permissions declared and tested, audit logging, no PII or keys in logs, PR reviewed.

## 8. Verification for the phase
`pnpm migrate && pnpm seed && pnpm dev` + `pnpm worker`; log in as super admin via the FE; build
a taxonomy; author a question with LaTeX; search it; publish; edit it (new version appears);
`pnpm test` green.

## 9. Deviations from spec
The spec .docx is not edited; these decisions override it.
- **Taxonomy grades** (spec §5.2, US-1.1): `grade_min`/`grade_max` are replaced by `grades smallint[]` (values 1–12, e.g. `{9,10}`). Grades are set on **chapters** only. Topics and subtopics always have exactly their chapter's grades (copied down, not editable). A subject's grades are the union of its chapters' grades (computed, not editable). boards, exams and languages are unchanged. `users.grade` (a student's own grade) is unchanged. AI generation/verification receive the subtopic's `grades` list instead of a single grade (AI-plan §4).

## 10. Question history (question_events), added 2026-12-04
- **Table `question_events`**: one row per lifecycle step of a question.
  - Model: `src/modules/questionbank/models/questionEvent.model.ts`. The CHECKs and indexes are in bootstrap.sql.
  - Keyed by `root_question_id`, so all versions of a question share one timeline.
  - Steps recorded: created, generated, ai_verified, ai_published, edited, new_version, approved, rejected, admin_verified, retired, restored, reported, report_resolved, report_dismissed.
  - `meta` holds the details. Edits store only the changed fields: `{changes:[{field,before,after}]}`.
- **Writing events**: `recordEvent()` in `src/modules/questionbank/events.ts` sits next to every question `audit.record`, in the same transaction. `audit_log` and `question_reviews` are unchanged.
- **`GET /questions/:id/history`**: the whole version chain, oldest first.
  - Teachers see only the events of versions they can see.
  - Teachers do not see who reported a question, unless it was them.
- **`GET /review-queue`**:
  - Each item adds `enteredQueueAt` and `lastEvent`.
  - The list is sorted by `enteredQueueAt` (newest first). The keyset cursor is microsecond-exact.
- **`question_reports.resolved_at`**: new column, set when a report is resolved or dismissed.
- **Backfill (one-time, safe to re-run)**: `npm run backfill:question-events [-- --dry]`. Older edits have no diff (`meta.backfilled`).
