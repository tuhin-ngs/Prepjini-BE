# Prepjini-BE

API + worker for the Prepjini Assessment Engine.
Plans: [docs/plan/BE-plan.md](docs/plan/BE-plan.md), [docs/plan/AI-plan.md](docs/plan/AI-plan.md). Spec: `Prepjini-FE/docs/LearnJini_Assessment_Engine_V1_Spec 1.docx`.

**Stack:** Node 20+, TypeScript (CommonJS), Express 5, Sequelize (PostgreSQL 17), zod, ioredis, BullMQ, winston, Vitest. It uses the same patterns as LearnJini-BE.

## Run it

You need PostgreSQL 17 with pgvector, and Redis 7 (Docker). The full first-time setup is in "First-time setup" below.

| Command | What it does |
|---|---|
| `npm run dev` | API on http://localhost:4000/api/v1 (nodemon restarts on change). On boot: extensions → `sync({alter:true})` → `bootstrap.sql` |
| `npm run worker` | Background job process (BullMQ). Needed for emails now and AI generation from S2 |
| `npm run seed` | Platform tenant, super admin from `.env`, sample taxonomy. Safe to re-run |
| `npm test` | Unit tests (no DB or Redis needed) |
| `npm run test:int` | Integration tests against `prepjini_test` (needs `.env.test`) |
| `npm run typecheck` / `npm run lint` / `npm run format` | Type check / ESLint / Prettier |
| `npm run build` then `npm start` / `npm run start:worker` | Production build |
| `npm run openapi` | Writes `openapi.json` for the FE (`pnpm gen:api`) |

- Swagger UI: http://localhost:4000/api/v1/docs (not in production)
- Health: http://localhost:4000/api/v1/health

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
3. **Redis:** start Docker Desktop, then run `docker run -d --name prepjini-redis -p 6379:6379 --restart unless-stopped redis:7`
4. **Config:** run `cp .env.example .env`. Fill in `DB_PASSWORD` and `JWT_SECRET` (the generate command is in the file), plus `SUPER_ADMIN_EMAIL` and `SUPER_ADMIN_PASSWORD`. For integration tests, `cp .env.test.example .env.test` as well.
5. Run `npm install`, then `npm run seed`, then `npm run dev`. Use a second terminal for `npm run worker`.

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
