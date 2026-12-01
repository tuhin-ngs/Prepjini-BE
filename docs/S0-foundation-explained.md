# S0 Foundation: explained

Background on the choices made in the S0 setup of Prepjini-BE. For how to run it, see the [README](../README.md); for the plan, see [plan/BE-plan.md](plan/BE-plan.md).

## 1. The Postgres extensions, and what bootstrap.sql is

Extensions are optional features you switch on inside Postgres. Each one here exists because a specific requirement in the spec needs it:

| Extension | What it does | Why Prepjini needs it |
|---|---|---|
| `pgcrypto` | Crypto functions (`gen_random_uuid()` is also built into PG13+) | Spec §5: every primary key is a UUID. Our `pj_uuidv7()` builds v7 ids from `gen_random_uuid()`. |
| `citext` | Case-insensitive text type | `Gaurav@X.com` and `gaurav@x.com` count as the same email, and the unique index still works. Avoids `LOWER()` everywhere. |
| `ltree` | Stores a tree path such as `maths.trigonometry.heights.angle_elevation` and queries it fast | The syllabus tree (Subject → Chapter → Topic → Subtopic). "All questions under Trigonometry" becomes one indexed query instead of a recursive loop. Rename or move a node and the paths update in one statement. |
| `pg_trgm` | Fuzzy text search by matching 3-letter chunks | Bank search ("find questions containing tangent") must take under 500 ms with 500k questions, and the tree picker needs type-ahead. A normal `LIKE '%x%'` can't use an index; trigram search can. |
| `vector` (pgvector) | Stores AI embeddings (lists of 768 numbers) and finds the nearest ones | Near-duplicate detection: Gemini writes a question that is worded differently but means the same as one already in the bank. We compare embeddings (similarity ≥ 0.92 counts as a duplicate). Also powers "top 3 similar questions" in the review screen. This is the core of "never pay the AI twice for the same question". |

Without pgvector, the AI dev would have to run a separate vector database (Pinecone, Qdrant, etc.). Keeping it inside Postgres means one database, simpler operations, and joins with question data.

`bootstrap.sql` exists because we chose `sync({alter:true})`. Sequelize models can create tables and columns, but they cannot express some things the spec needs. These include:

- the `CREATE EXTENSION` lines above
- partial unique indexes, e.g. "content hash must be unique, but only among live questions", so a rejected duplicate doesn't block a new one
- GIN/GiST indexes for trigram and ltree search
- the database trigger "every question has exactly 4 options and exactly 1 correct", which is a safety net in case code ever has a bug

So `bootstrap.sql` is one small file of those statements, all written as `IF NOT EXISTS`. It runs on every boot after `sync()` and does nothing if everything already exists. It plays the role of LearnJini's `sql/*.sql` files, except it runs automatically instead of being pasted by hand.

## 2. The stack, and why

- **Node + TypeScript + Express 5 + Sequelize:** the same as LearnJini-BE, so the team already knows it.
- **PostgreSQL:** the main database. PG18 is not required. BE-plan mentioned 18 only because it's the latest. Everything above works on PG17, which we already have, so we use 17. The only extra install is pgvector.
- **Redis:** LearnJini already uses it for BullMQ and caching. Here it also handles:
  - the "one AI job per bucket" lock, so 20 teachers asking at once trigger 1 Gemini job, not 20
  - rate limits
  - idempotency keys
  - later, test autosave (answers saved in under 100 ms)
- **BullMQ:** background jobs, the same as LearnJini.
- **zod:** request validation. One schema validates the request, generates Swagger, and gives the FE its TypeScript types, so FE and BE can't drift apart. LearnJini validates by hand with `if (!x)`.
- **Vitest:** tests. The spec's Definition of Done requires 80% coverage on business logic, plus tests like "20 parallel requests create exactly 1 job" and "students never receive the answer key".
- **winston:** logging, the same as LearnJini, but in JSON and with answer keys and passwords redacted.
- **helmet + rate limiting:** basic security headers and brute-force protection on login. The spec requires both; LearnJini has neither.

## 3. What `npm run worker` does, and why we need it

It starts a second Node process that only processes background jobs (BullMQ workers). It doesn't serve HTTP.

LearnJini-BE does have workers (email, Zoom, API log). It just starts them inside the same process as the API: see the `Promise.all([import("./src/workers/zoomWorker"), …])` in its `server.ts`. That's fine for jobs that take seconds.

Prepjini's main job is very different:

- **AI generation can run for minutes.** One job may loop through 5 batches of Gemini calls (generate, embed, verify), each up to 60 s. If that runs inside the API process, CPU and memory spikes slow every API request. Worse, restarting the API to deploy kills jobs halfway.
- **They scale differently.** On a test day you want, say, 4 API instances for 2,000 students but 1 worker. During bulk seeding it's the other way round.
- **The spec requires it** (§4.1: "deployed as two processes (API and worker)"). The AI dev also needs a clean place to plug their processors in without touching the API code.

It's the same code base and the same BullMQ pattern as LearnJini, just a different entry file. Locally you open two terminals: `npm run dev` and `npm run worker`. If we'd rather keep a single process for local dev, we can add a flag such as `RUN_WORKERS_IN_API=true` that starts them inside the API the way LearnJini does.

## 4. Folder structure vs LearnJini-BE

LearnJini-BE groups files by **technical type**: `controllers/`, `services/`, `models/`, `repositories/`, `routes/`, each holding every feature's files.

Prepjini-BE groups files by **feature**. The layers are the same (routes → controller → service → repo → model); they're just kept together per feature:

```
src/modules/identity/
  routes.ts       = LearnJini routes/
  controller.ts   = LearnJini controllers/
  service.ts      = LearnJini services/
  repo.ts         = LearnJini repositories/
  schemas.ts      = zod request/response shapes (DTOs); also feed Swagger
  models/         = LearnJini models/ (the table models)
```

Why: BE-plan §3 requires it. The AI dev gets their own folder (`modules/generation/`), so the two devs rarely edit the same files. Modules call each other only through `service.ts`; ESLint blocks importing another module's `repo`.

All models are registered and associated in `src/db/index.ts`, the same job as LearnJini's `db/index.ts`.

| Folder | What it holds | LearnJini equivalent |
|---|---|---|
| `config/` | env, DB, Redis, queue, logger, Swagger setup | `config/` |
| `shared/` | Code every module uses that belongs to no single feature: errors, response envelope, permissions, pagination, enums, cache | `helpers/`, `utils/`, `interfaces/` |
| `middlewares/` | auth, permission check, validation, rate limit, idempotency, error handler | `middlewares/` |
| `db/` | model registration, associations, `bootstrap.sql` | `db/` + `sql/` |
| `workers/` | background job processors + registry | `workers/` |
| `content/` | question text/maths cleaning and hashing (built in S1) | none |
| `types/` | adds `req.user` to Express types | `interfaces/` |
| `app.ts` / `server.ts` / `worker.ts` | build app / start API / start worker | `index.ts` |

**DTO** (Data Transfer Object) is the shape of data sent over the API, as opposed to the database row. For example, `UserDto` is a user without `passwordHash`. Ours are the zod schemas in each module's `schemas.ts`.

## 5. IDs: UUID vs auto-increment

Postgres indexes every primary key with a B-tree. Lookups are fast with either type: a few page reads. The difference is in inserts and size:

- **Random UUID (v4):** each new id lands on a random index page, which causes more page splits, a bigger and more fragmented index, and worse caching. It takes 16 bytes.
- **Auto-increment int/bigint:** new ids always go at the end, which is cheap (4 or 8 bytes). But the id reveals how many records exist and can be guessed in URLs (`/attempts/1002`), and it can't be generated before the insert.
- **UUID v7 (what we use):** time-ordered, so it inserts almost like auto-increment while staying unguessable.

How it's generated:
- **In Node:** `newId()` in `src/shared/ids.ts` (npm `uuid@11`, the last major that supports CommonJS). Every model's `id` uses it through `uuidPk()` in `src/db/columns.ts`, so the id is known before the INSERT.
- **In the DB:** `pj_uuidv7()` in `bootstrap.sql` is set as the `DEFAULT` of every uuid `id` column, so rows inserted with raw SQL or pgAdmin also get v7. PG17 has no built-in `uuidv7()`; on PG18 the function body becomes `SELECT uuidv7()`.

The spec (§5) requires UUIDs. `audit_log` uses an auto-increment `bigint` because it is internal, append-only, and never exposed in URLs.

## 6. Environment notes

- `REDIS_DB`**:** one Redis server has 16 numbered databases (0–15) that can't see each other's keys. Dev uses 0. Tests use 15, because the integration suite runs `FLUSHDB`.
- `DB_SSL`**:** encrypts the connection to Postgres. It stays `false` in our setup because the database runs on the same machine/VM as the API, so the traffic never crosses a network. Turn it on (and verify the certificate) only if the DB ever moves to a separate or managed server.
- **Databases:** `.env` → `prepjini_dev` (your working data). `.env.test` → `prepjini_test` (wiped by every `npm run test:int`; the suite refuses to run unless the name ends in `_test`).
