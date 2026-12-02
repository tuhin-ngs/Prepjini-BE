# AI developer: start here

Welcome. This page tells you what the backend already gives you, where your code goes, and the house rules. Read it first, then [plan/AI-plan.md](plan/AI-plan.md) (your work items) and the spec (§6, §7.3, §15.2, §19, Appendices A & B).

Background, only if you need it:
- [S0-foundation-explained.md](S0-foundation-explained.md): the stack and why.
- [S1-taxonomy-questionbank-explained.md](S1-taxonomy-questionbank-explained.md): the syllabus tree and the question bank you build on.

Every file has a header comment and every exported function has a one-line comment, so you can learn a file by reading its comments.

---

## 1. Run it (10 minutes)
1. Follow the README "First-time setup": PostgreSQL 17, Redis in Docker, `.env`.
2. **Install pgvector.** You need it for embeddings; the README has the steps.
3. Run `npm install`, then `npm run seed`, then `npm run dev` (API). In a second terminal run `npm run worker` (background jobs).
4. Open http://localhost:4000/api/v1/docs (Swagger) and log in as the super admin from `.env`.
5. Tests: `npm test` is unit tests (no DB needed). `npm run test:int` runs against real Postgres and Redis and **wipes `prepjini_test`**.

Keep `AI_PROVIDER=fake` until your Gemini adapter exists. The AI settings are already in `.env.example` and `src/config/env.ts`.

## 2. What's already built for you

| You need | Already exists | File |
|---|---|---|
| Syllabus context for prompts | `taxonomy.getSubtopicContext(subtopicId)` returns subject, chapter, topic, subtopic, description, `grades[]`, boards, exams, languages, status | `src/modules/taxonomy/service.ts` |
| Bank size for the planner | `questionbank.countPublished(bucket, tenantId)` | `src/modules/questionbank/service.ts` |
| Avoid-list for prompts | `questionbank.listStemsForAvoid(bucket, 30)` | same |
| Save a generated batch | `questionbank.insertGeneratedBatch(ctx, jobId, items)`: shared bank, status `generated`, skips duplicates, returns `{inserted, skippedDuplicates}` | same |
| Save a verification result | `questionbank.setVerification(id, verification, 'auto_verified' \| 'needs_review')` | same |
| Exact-duplicate lookup | `questionbank.findByHash(hash)` | same |
| Text helpers | `sanitizeMd`, `validateKatex` (with mhchem), `normalize`, `contentHash`, `scriptRatio` / `devanagariRatio` | `src/content/` |
| Static checks | `staticChecks(item)`: a first version of the spec §6.6 single-item rules, with tests | `src/modules/generation/staticChecks.ts` |
| Audit | `audit.record(ctx, action, entityType, entityId, before, after, {transaction})` | `src/modules/admin/audit.service.ts` |
| Auth, permissions, validation | `authenticate`, `requirePermission('ai.generate')`, `validate({body})`, `rateLimit({...})` | `src/middlewares/` |
| Errors | `throw conflict(...)`, `new AppError(402, 'BUDGET_EXCEEDED', ...)` | `src/shared/errors.ts` |
| Redis cache and lock | `getOrSetJson`, `invalidate` (cache); `redis` (locks such as `SET … NX PX`) | `src/shared/cache.ts`, `src/config/redis.ts` |
| Queues | `getQueue(name).add(...)`, plus the worker registry | `src/config/queue.config.ts`, `src/workers/registry.ts` |

A **bucket** is `{subtopicId, language, difficulty}`.

## 3. How to add a table or column (important)
This repo does **not** use migration files. On every API start the database is built from **Sequelize models** (`sequelize.sync({alter:true})`), and then [src/db/bootstrap.sql](../src/db/bootstrap.sql) runs. So wherever AI-plan says "migration":

1. **Write a model** in `src/modules/generation/models/<name>.model.ts`. Copy the pattern of `src/modules/questionbank/models/question.model.ts`, using the helpers `uuidPk()`, `fk()`, `timestampNow()` and `textArray()` from `src/db/columns.ts`.
2. **Register it** in [src/db/index.ts](../src/db/index.ts): import it, add it to `models`, and add associations in `defineAssociations`.
3. **Put the rest in `bootstrap.sql`:** CHECK constraints (using `pj_add_check`), unique, partial or HNSW indexes, and triggers. Every statement must be repeatable (`IF NOT EXISTS`, `CREATE OR REPLACE`).
4. **`questions.embedding`:** add `embedding: { type: 'VECTOR(768)', allowNull: true }` to the **Question model**, then `CREATE INDEX IF NOT EXISTS q_embedding_hnsw ON questions USING hnsw (embedding vector_cosine_ops)` in `bootstrap.sql`. If you add it only in SQL, the next server start **drops it**.

Rules for models (also in the header of `src/db/columns.ts`):
- Don't use `unique: true` or `ENUM`. Use text plus a CHECK in `bootstrap.sql`.
- Every database column must exist in its model.

## 4. Where your code goes
```
src/ai/                         adapter (Gemini + Fake), prompts, JSON schemas, pricing (AI-plan §3)
src/modules/generation/
  service.ts      ← EXISTS (BE stubs): keep the signatures, replace the bodies
  staticChecks.ts ← EXISTS: extend it (banned phrases from app_settings, batch longest-option rule)
  routes.ts controller.ts repo.ts schemas.ts planner.ts budget.ts dedupe.ts verify.ts settings.ts
  models/         generation_jobs, ai_usage_ledger, app_settings
  processors/     generate.ts, verify.ts
scripts/ai-eval/
```

### Stubs to replace (`src/modules/generation/service.ts`)
| Function | Today (stub) | You make it |
|---|---|---|
| `staticChecks(item)` | Works (single-item rules) | Add configurable phrases and the batch rule; keep the signature |
| `enqueueVerification(questionId)` | Sets `needs_review` straight away (no AI) | Add a job to your verification queue; the processor then calls `questionbank.setVerification` |
| `invalidatePoolCache(bucket)` | Does nothing (a debug log line) | Delete **every tenant's** pool key for the bucket (`pool:{tenantId\|shared}:{subtopic}:{lang}:{diff}`), because `countPublished(bucket, tenantId)` differs per school (AI-plan §4 S2 item 1) |
| `questionbank.findSimilar(id, k)` | Returns `[]` (TODO) | The pgvector query (top-3 cosine, same subtopic and language) |

The question bank already calls these at the right moments: after authoring or editing, and on publish, retire or restore.

### Add a background job
1. Add the queue name to `QUEUE_NAMES` in `src/config/queue.config.ts`, for example `generation: 'generation'`.
2. Write a processor in `src/modules/generation/processors/<name>.ts`. Compare `src/workers/email.processor.ts`.
3. Add **one line** to `src/workers/registry.ts`.
4. Enqueue from your service with `getQueue('generation').add('generate', {jobId}, {jobId})`.

### Add routes
1. Write `routes.ts` in the same style as `src/modules/questionbank/routes.ts`: middleware, `validate`, controller, then `docRoute({...})` so it shows in Swagger.
2. Mount it in [src/routes.ts](../src/routes.ts), for example `apiRouter.use('/generation', generationRouter)`.
3. Add the new paths to `tests/unit/http.test.ts`.

### Add env settings
Add them to the zod schema in `src/config/env.ts` and to `.env.example`. Read them through `env.X`, never `process.env.X`.

## 5. House rules
- **Module boundaries:** call other modules only through their `service.ts`. ESLint blocks importing another module's `repo.ts`, and you must never query another module's tables.
- **Layers:**
  - routes → controller (no logic) → service (rules and transactions) → repo (queries).
  - Services `throw` `AppError` helpers. Controllers never try/catch.
- **Tenancy:** repo functions take `ctx` and limit queries to `ctx.tenantId`. Functions without `ctx` are named or commented as system-only.
- **Audit** every state change, inside the same transaction.
- **Responses:** `sendSuccess(res, status, message, payload)`. Lists return `{items, nextCursor}` (see `src/shared/pagination.ts`).
- **IDs:** UUID v7, created automatically by `uuidPk()`. Use `newId()` from `src/shared/ids.ts` if you need one before inserting.
- **AI safety** (spec §15.2):
  - Never put student data in prompts.
  - Model output is untrusted: validate it, run `sanitizeMd`, and run `staticChecks`.
  - Never log API keys or the bodies of prompts and responses.
- **The verifier** must never receive the answer key or the explanation.
- **Shared files** (`src/shared`, `src/config`, `src/content`, `src/db`, other modules' services): change them only through a PR the BE dev reviews.
- **Before every PR:** run `npm run typecheck`, `npm run lint`, `npm test` and `npm run format`.

## 6. Who to ask
- Backend questions, or anything in a shared file: the BE developer.
- What happens and why: the spec. Our differences from the spec are listed in [plan/BE-plan.md](plan/BE-plan.md) §9 and in the S1 doc under "Decisions that differ from the spec". The important ones for you:
  - The subtopic gives you `grades: number[]`, not a single grade.
  - AI-generated questions go into the **shared** bank (`owner_tenant_id = NULL`).
