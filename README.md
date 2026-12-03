# Prepjini-BE

API + worker for the Prepjini Assessment Engine.
Plans: [docs/plan/BE-plan.md](docs/plan/BE-plan.md), [docs/plan/AI-plan.md](docs/plan/AI-plan.md). Spec: `Prepjini-FE/docs/LearnJini_Assessment_Engine_V1_Spec 1.docx`.

- **AI developer: start at [docs/AI-dev-start-here.md](docs/AI-dev-start-here.md).**
- What was built and why: [S0](docs/S0-foundation-explained.md), [S1](docs/S1-taxonomy-questionbank-explained.md).

**Stack:** Node 20+, TypeScript (CommonJS), Express 5, Sequelize (PostgreSQL 17), zod, ioredis, BullMQ, winston, Vitest. It uses the same patterns as LearnJini-BE.

## Run it

You need PostgreSQL 17 with pgvector, and Redis 7 (Docker). The full first-time setup is in "First-time setup" below.

| Command                | What it does                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `npm run dev`          | API on http://localhost:4000/api/v1 (nodemon restarts on change). On boot: extensions → `sync({alter:true})` → `bootstrap.sql` |
| `npm run worker`       | Background job process (BullMQ). Needed for emails now and AI generation from S2                                               |
| `npm run seed`         | Platform tenant, super admin from `.env`, sample taxonomy. Safe to re-run                                                      |
| `npm run worker:dev`   | Same as `npm run worker`, but restarts on file changes (use while editing processors)                                          |
| `npm test`             | Unit tests (no DB or Redis needed)                                                                                             |
| `npm run test:watch`   | Unit tests in watch mode: re-runs on every save                                                                                |
| `npm run test:int`     | Integration tests against `prepjini_test` (needs `.env.test`; wipes that DB)                                                   |
| `npm run typecheck`    | TypeScript type check, no output files (`tsc --noEmit`)                                                                        |
| `npm run lint`         | ESLint: finds mistakes and enforces module boundaries (no importing another module's `repo`)                                   |
| `npm run format`       | Prettier: rewrites all files to the shared code style (`.prettierrc`)                                                          |
| `npm run build`        | Compiles `src/` to `build/` and copies `bootstrap.sql` (production)                                                            |
| `npm start`            | Runs the built API (`node build/server.js`); run `npm run build` first                                                         |
| `npm run start:worker` | Runs the built worker (`node build/worker.js`); run `npm run build` first                                                      |
| `npm run openapi`      | Writes `openapi.json`; the FE repo turns it into TypeScript types with its own `pnpm gen:api`                                  |

- Swagger UI: http://localhost:4000/api/v1/docs (not in production)
- Health: http://localhost:4000/api/v1/health

### AI (AI-plan.md)

Full step-by-step setup (pgvector, Redis, providers, quality runs, troubleshooting): **[docs/AI-setup-guide.md](docs/AI-setup-guide.md)**.

`AI_PROVIDER` in `.env`: `fake` (fixtures, default, tests), `ollama` (local models, dev only) or `gemini` (real, paid).
Run `npm run worker` too: AI generation jobs and the verification of authored questions run there.
Without a worker, set `AI_VERIFY_INLINE=true` so authored questions are verified inside the request.

| Command                   | What it does                                                                                                                      |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `npm run ai:smoke:ollama` | Checks the Ollama provider end to end with your local models (skips if Ollama is not running). Not in CI                          |
| `npm run ai:eval`         | Generates a sample per subtopic × language with the current provider, nothing saved; writes a CSV to score                        |
| `npm run ai:eval:summary` | `-- --in=<scored csv>`: launch target, ≥ 95% correct keys among auto_verified (exit 1 if missed)                                  |
| `npm run ai:wrong-key`    | `-- --in=<csv>`: US-2.4, verifier must flag ≥ 8 of 10 deliberately wrong keys. Template: `scripts/ai-eval/wrong-key-template.csv` |
| `npm run ai:backfill`     | Verifies questions saved while verification was a stub, or stuck in `generated` (`--dry` to count only)                           |

## First-time setup (Windows)

1. **pgvector for PostgreSQL 17.** S0 boots without it (you'll see a warning), but the AI work in S2 needs it. The official Windows route is to build it with Visual Studio Build Tools ("Desktop development with C++"). Open **"x64 Native Tools Command Prompt for VS" as Administrator** and run:
   ```
   set "PGROOT=C:\Program Files\PostgreSQL\17"
   cd %TEMP%
   git clone --branch v0.8.0 https://github.com/pgvector/pgvector.git
   cd pgvector
   nmake /F Makefile.win
   nmake /F Makefile.win install
   ```
2. **Databases** (PG17 listens on 5432; PG13 is on 5433):
   ```
   "C:\Program Files\PostgreSQL\17\bin\psql.exe" -U postgres -p 5432 -c "CREATE DATABASE prepjini_dev" -c "CREATE DATABASE prepjini_test"
   ```
3. **Redis:** start Docker Desktop, then run `docker run -d --name prepjini-redis -p 6379:6379 --restart unless-stopped redis:7-alpine` (Redis 7 pinned on the small Alpine base, about 58 MB). If LearnJini's Redis also uses 6379, move it to 6380 so both can run together.
4. **Config:** run `cp .env.example .env`. Fill in `DB_PASSWORD` and `JWT_SECRET` (the generate command is in the file), plus `SUPER_ADMIN_EMAIL` and `SUPER_ADMIN_PASSWORD`. For integration tests, `cp .env.test.example .env.test` as well.
5. Run `npm install`, then `npm run seed`, then `npm run dev`. Use a second terminal for `npm run worker`.

## Root files

Each config file belongs to one tool, which reads it on start-up.

| File                                 | What it's for                                                                                              | Needed to run?                       |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `package.json` / `package-lock.json` | Dependencies, `npm run` scripts / exact installed versions                                                 | Yes                                  |
| `tsconfig.json`                      | TypeScript settings (strict, CommonJS) and ts-node options                                                 | Yes                                  |
| `tsconfig.build.json`                | Used by `npm run build`: compiles only `src/` to `build/` (no tests or seeders)                            | Build only                           |
| `nodemon.json`                       | `npm run dev` auto-restart: watches `src/` and `.env` (`.ts`, `.json`, `.sql`), ignores test files         | Dev only                             |
| `.prettierrc` / `.prettierignore`    | Shared code formatting (`npm run format`) / paths Prettier must not touch                                  | No: keeps both devs' code consistent |
| `eslint.config.js`                   | Linting (`npm run lint`), including the rule that a module can't import another module's `repo`            | No: enforces module boundaries       |
| `vitest.config.mts`                  | Test projects: `unit` (no DB/Redis) and `integration` (real DB/Redis from `.env.test`, one file at a time) | Tests only                           |
| `.env` / `.env.test`                 | Real settings and secrets for dev / for `npm run test:int` (**never committed**)                           | Yes / tests                          |
| `.env.example` / `.env.test.example` | Committed templates to copy into the two files above                                                       | No                                   |
| `.gitignore`                         | Keeps `.env*` secrets, `node_modules/`, `build/` and `logs/` out of git                                    | No                                   |

Folders: `build/` (compiled output, generated, never edit), `logs/` (winston log files), `seeders/` (`npm run seed`), `scripts/` (one-off tools such as `dump-openapi.ts`), `tests/` (`unit/` and `integration/`), `docs/` (plans, plus [docs/S0-foundation-explained.md](docs/S0-foundation-explained.md)).

## Conventions

**API responses** use the LearnJini envelope:

- success: `{ status: true, statusCode, message, payload }`
- error: `{ status: false, statusCode, message, code, details? }`

  `code` is one of `VALIDATION_FAILED, NOT_FOUND, FORBIDDEN, UNAUTHENTICATED, ENTITLEMENT_REQUIRED, BUDGET_EXCEEDED, POOL_INSUFFICIENT, ATTEMPT_CLOSED, CONFLICT, RATE_LIMITED, INTERNAL_ERROR`.

- Lists put `{ items, nextCursor }` inside `payload`. Pass `?limit=&cursor=`.

**Auth** is an HTTP-only `jwt` cookie set by `/auth/login`. The `x-access-token` and `Authorization: Bearer` headers are also accepted. The user is re-loaded from the DB on every request.

**Module layout** (`src/modules/<name>/`): `routes.ts → controller.ts → service.ts → repo.ts`, plus `schemas.ts` (zod; it also feeds Swagger) and `models/`.

- Modules call each other only through `service.ts`; ESLint blocks importing another module's `repo`.
- Every repo function takes `ctx {tenantId, userId, role}` and scopes its queries by tenant.

**Permissions:** declare them per route with `requirePermission('<capability>')`. Capabilities live in [src/shared/permissions.ts](src/shared/permissions.ts) (spec §3.2).

**Audit:** call `audit.record(ctx, action, entityType, entityId, before, after, { transaction })` for every state change.

**Errors:** throw `AppError` (or helpers such as `notFound()` and `forbidden()`) from services. No try/catch in controllers; Express 5 forwards async errors to the one error handler.

### Schema (sync + bootstrap.sql)

Tables come from the Sequelize models via `sync({ alter: true })`, the same approach as LearnJini-BE. Anything models cannot express goes in [src/db/bootstrap.sql](src/db/bootstrap.sql), which runs after sync on every boot and is idempotent: CHECK constraints, partial/GIN/GiST indexes, and the "4 options / 1 correct" trigger.

Rules:

- Every DB column must be declared in its model, otherwise `alter` drops it.
- Don't use `unique: true` or `ENUM` in models. Put uniques and CHECKs in `bootstrap.sql`.
- In production set `DB_SYNC=false` and apply schema changes manually.

### Adding a background job (e.g. AI generation)

1. Add the queue name to `QUEUE_NAMES` in [src/config/queue.config.ts](src/config/queue.config.ts).
2. Write `src/workers/<name>.processor.ts` (or put it inside the module).
3. Add one line to [src/workers/registry.ts](src/workers/registry.ts).
4. Enqueue from a service with `getQueue('<name>').add(...)`.
