# AI setup guide (Prepjini-BE)

Step-by-step setup for the AI question generator: from an empty machine to generating,
checking and measuring questions. Written for Windows (paths and commands work in Git Bash or
PowerShell unless marked). Plan and design: [plan/AI-plan.md](plan/AI-plan.md). Every env key is
explained in detail in [`.env.example`](../.env.example).

---

## 0. How it works in one minute

```
Teacher asks for N questions (subtopic, language, difficulty)
  → API: is the bank big enough? yes → "use_bank" (no AI, no cost)
                                   no  → create ONE job for the shortfall (others attach to it)
  → Worker (npm run worker) runs the job in batches of 10:
       write (AI #1) → format checks → exact + near duplicate checks
       → solve without the key (AI #2) → save as auto_verified / needs_review
  → Teacher watches live progress (SSE), then reviews and publishes.
Every AI call is logged with its cost in ai_usage_ledger; a daily budget caps spending.
```

Three interchangeable AI providers, chosen with `AI_PROVIDER` in `.env`:

| Provider | Cost | Speed | Quality | Use it for |
|---|---|---|---|---|
| `fake` (default) | free | instant | sample additions only | coding, tests, FE work |
| `ollama` | free | slow on CPU | small local models | trying the real flow offline (dev only) |
| `gemini` | paid | fast | real | real questions, acceptance tests, production |

---

## 1. What you need

| Tool | Why | Check |
|---|---|---|
| Node.js 20+ | runs the API, worker, scripts | `node -v` |
| PostgreSQL 17 or 18 (+ pgAdmin) | database. The team standard is 17; 18 works (keep code 17-compatible) | pgAdmin connects |
| **pgvector** for that exact Postgres version | stores the 768-number "meaning fingerprints" | step 2 |
| Docker Desktop | runs Redis | `docker ps` |
| Ollama (optional) | local models for `AI_PROVIDER=ollama` | `ollama list` |
| Gemini paid API key (optional) | real generation | Google AI Studio, billing enabled |

Internet needed: ~10–20 MB for the setup itself (npm + pgvector), ~600 MB per Ollama model,
~2 MB per 100 questions with Gemini. Everything with `fake` or `ollama` runs offline.

---

## 2. pgvector on Windows (prebuilt, no compiler)

pgvector publishes no Windows installer; use a prebuilt build that matches your Postgres major
version **exactly** (an 18 build does not load in 17 and vice versa).

1. Download the zip for your version (x64), e.g. `vector.v0.8.6-pg18.zip`, from
   <https://github.com/andreiramani/pgvector_pgsql_windows/releases> (an unofficial community
   build; the official route is building from source with Visual Studio Build Tools, several GB).
2. Open **PowerShell as Administrator** and run (change `18` if you use 17):

   ```powershell
   $zip = "$env:USERPROFILE\Downloads\vector.v0.8.6-pg18.zip"
   $tmp = "$env:USERPROFILE\Downloads\pgvector-pg18"
   $pg  = "C:\Program Files\PostgreSQL\18"
   Expand-Archive $zip -DestinationPath $tmp -Force
   Stop-Service postgresql-x64-18
   Copy-Item "$tmp\lib\vector.dll" "$pg\lib\" -Force
   Copy-Item "$tmp\share\extension\vector*" "$pg\share\extension\" -Force
   Start-Service postgresql-x64-18
   Get-Service postgresql-x64-18        # must say Running
   ```
3. Check in pgAdmin (Query Tool, any database):
   ```sql
   SELECT name, default_version FROM pg_available_extensions WHERE name = 'vector';
   ```
   One row (e.g. `vector | 0.8.6`) = installed. You never run `CREATE EXTENSION vector`
   yourself: the API does it on start-up (`src/db/index.ts`, `REQUIRED_EXTENSIONS`).

Undo: stop the service, delete `vector.dll` and `share\extension\vector*`, start the service.

---

## 3. Redis (Docker)

Give Prepjini its own Redis so its queues and caches never mix with LearnJini's (which uses
port 6380):

```bash
docker run -d --name prepjini-redis -p 6379:6379 --restart unless-stopped redis:7-alpine
docker ps          # prepjini-redis … 0.0.0.0:6379->6379
```

`REDIS_PORT=6379` in `.env` must match. Tests use Redis DB 15 on the same server and wipe it.

Use `redis:7-alpine`, not `redis:alpine`: the bare `alpine` tag follows the newest Redis (it is
already on 8.x), while `7-alpine` keeps everyone on Redis 7. If your LearnJini Redis is also on
6379, only one of them can run at a time; recreate LearnJini's with `-p 6380:6379` and set
`REDIS_PORT=6380` in LearnJini's `.env`. Recreating a container wipes its data (cache and
pending jobs), which is fine in dev.

---

## 4. Databases and env files

```bash
# Create the two databases (or create them in pgAdmin). Use your Postgres bin folder.
"C:/Program Files/PostgreSQL/18/bin/psql.exe" -U postgres -h localhost \
  -c "CREATE DATABASE prepjini_dev" -c "CREATE DATABASE prepjini_test"

cp .env.example .env              # app settings  (never commit .env)
cp .env.test.example .env.test    # integration tests (DB_NAME must end with _test)
```

Fill in at least:

| Key | Value |
|---|---|
| `DB_PASSWORD` | your local Postgres password (both `.env` and `.env.test`) |
| `JWT_SECRET` | 32+ random chars: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD` | your first login (created by `npm run seed`) |
| `AI_PROVIDER` | `fake` to start |

The AI keys are documented one by one (all values and their effect) in `.env.example`.

---

## 5. First run (fake provider)

```bash
npm install
npm run seed          # schema + platform tenant + super admin + sample syllabus (safe to re-run)
npm run dev           # terminal 1: API on http://localhost:4000/api/v1
npm run worker        # terminal 2: background jobs (AI generation + verification, emails)
```

Try the whole pipeline in Swagger (<http://localhost:4000/api/v1/docs>):

1. `POST /auth/login` with the super admin from `.env`.
2. `GET /taxonomy/tree` → copy the `id` of a node with `"level": "subtopic"` that lists `en`.
3. `POST /generation/plan` (dry run, creates nothing):
   ```json
   { "subtopicId": "<id>", "language": "en", "difficulty": 2, "count": 10, "mode": "fixed" }
   ```
   → `"action": "generating", "target": 10` (bank empty, so 10 will be generated).
4. `POST /generation/jobs` with the same body → `201`, `"jobId": "…"`.
5. `GET /generation/jobs/{jobId}` a few times → `running` → `completed`, `acceptedCount: 10`.
   (Live stream: `GET /generation/jobs/{jobId}/events` in a browser tab shows SSE events.)
6. `GET /questions?status=auto_verified` → the new questions. `GET /admin/ai-usage` → the calls
   (cost $0 with fake).
7. Run step 4 again with `"count": 5` after publishing ≥ 5 → `"action": "use_bank"`: no AI call.

No worker running? Questions stay `generated` and jobs stay `queued`. Either start
`npm run worker`, or set `AI_VERIFY_INLINE=true` (authored questions are then checked inside
the request; generation jobs still need the worker).

---

## 6. Providers

### 6a. fake (default)
Nothing to set up. Deterministic sample questions ("What is the value of $12 + 7$?") in
en / hi / sa; its checker really solves them. Used by all automated tests.

### 6b. Ollama (local models, dev only)
1. Install Ollama from <https://ollama.com>, then pull the three models (~6 GB in total):
   ```bash
   ollama pull gemma3:4b        # writer
   ollama pull qwen3:4b         # checker
   ollama pull embeddinggemma   # embeddings (768 numbers)
   ollama list
   ```
2. Check the plumbing (no DB needed, nothing saved; skips if Ollama is not running):
   ```bash
   npm run ai:smoke:ollama -- --count=2
   ```
   Expect `PASS`. On a CPU-only laptop: about 1–2 minutes per question. `--verbose` prints each
   question as JSON; `--language=hi` tries Hindi.
3. Use it in the app: set `AI_PROVIDER=ollama` in `.env`, restart `npm run dev` and the worker.

Small models make maths and Sanskrit mistakes; their checker often disagrees, so many questions
land in `needs_review`. That is the safety net working, not a bug. Never judge quality with
Ollama, and it is refused in production. Until `embeddinggemma` is pulled, embeddings fall back
to fake ones (a warning is logged once).

### 6c. Gemini (real)
1. Google AI Studio → create an API key on a project **with billing enabled** (paid tier only).
2. In `.env`:
   ```
   AI_PROVIDER=gemini
   GEMINI_API_KEY=<your key>
   GEMINI_GEN_MODEL=<current Flash model id>
   GEMINI_VERIFY_MODEL=<current Pro / reasoning model id>
   GEMINI_EMBED_MODEL=<current embedding model id>
   MODEL_PRICING={"<flash id>":{"input":…,"output":…},"<pro id>":{"input":…,"output":…},"<embed id>":{"input":…,"output":0}}
   ```
   Prices are USD per 1M tokens from Google's current price list. Without `MODEL_PRICING` all
   costs show as $0 and the daily budget cap cannot work.
3. Start small: `npm run ai:eval -- --subtopics=1 --count=3`, check the cost line, then scale up.
4. Keep `AI_DAILY_BUDGET_USD` (default 20) sensible; super admins can change it in
   `PUT /admin/settings`.
5. Production: leave `GEMINI_API_KEY` empty and set `GOOGLE_CLOUD_PROJECT`,
   `GOOGLE_CLOUD_LOCATION=asia-south1` and `GOOGLE_APPLICATION_CREDENTIALS` (Vertex AI). Same code.

---

## 7. Everyday commands

| Command | What it does | Needs |
|---|---|---|
| `npm test` | unit tests (no DB/Redis) | — |
| `npm run test:int` | integration tests on `prepjini_test` (wipes it), Redis DB 15 | Postgres + pgvector, Redis, `.env.test` |
| `npm run typecheck` / `npm run lint` | type check / lint (keep 0 errors, 0 warnings) | — |
| `npm run ai:smoke:ollama` | Ollama provider check | Ollama |
| `npm run ai:eval` | sample questions → CSV for content admins (nothing saved) | DB, provider |
| `npm run ai:eval:summary -- --in=<csv>` | launch target from a scored CSV | — |
| `npm run ai:wrong-key -- --in=<csv>` | US-2.4 wrong-key test | DB, provider (gemini counts) |
| `npm run ai:backfill` | verify stub-verified / stuck questions | DB, provider |

### Quality runs (with Gemini)
- **US-2.2 (Hindi/Sanskrit in Devanagari ≥ 95%)**:
  `npm run ai:eval -- --languages=hi,sa --subtopics=10 --count=10` → read the
  `US-2.2 script check` lines.
- **Launch target (≥ 95% correct keys among auto_verified)**:
  1. `npm run ai:eval -- --subtopics=20 --count=5` → `ai-eval-gemini-<date>.csv` (git-ignored).
  2. Content admins fill `correct_key` (Y/N), `clarity` (1–5), `syllabus_fit` (1–5).
  3. `npm run ai:eval:summary -- --in=<scored csv>` → `PASS` / `FAIL` (exit 1 on FAIL).
  Re-run on every model or prompt change.
- **US-2.4 (≥ 8 of 10 wrong keys flagged)**: the academic team fills a 50-row CSV in the format of
  `scripts/ai-eval/wrong-key-template.csv` (10 rows with `key_is_wrong=Y`), then
  `npm run ai:wrong-key -- --in=<csv> --out=result.csv` → `PASS: US-2.4`.
- **Backfill**: `npm run ai:backfill -- --dry` (count), then without `--dry` (inline) or with
  `--queue` (let the worker do it).

---

## 8. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| API exits: `extension "vector" is not available` | pgvector missing or built for another Postgres version | step 2 with the matching zip; restart the Postgres service |
| `ECONNREFUSED 127.0.0.1:6379` | Redis not running / wrong port | `docker start prepjini-redis`; check `REDIS_PORT` |
| Questions stay `generated`, jobs stay `queued` | no worker | `npm run worker`, or `AI_VERIFY_INLINE=true` for authored questions |
| Tests flaky; jobs finish "by themselves"; counts too high | a **leftover worker** from an earlier run is consuming the same queue | find it (PowerShell): `Get-CimInstance Win32_Process -Filter "Name='node.exe'" \| ? CommandLine -match 'worker\.ts' \| select ProcessId,CommandLine` then `Stop-Process -Id <ids>`. Never kill all `node.exe` (VS Code uses it) |
| Many items rejected with `katex` | broken LaTeX from the model | normal in small numbers; the job keeps generating. `npm run ai:smoke:ollama -- --verbose` shows the raw JSON |
| `402 BUDGET_EXCEEDED` | today's platform budget is used up | wait for midnight IST or raise `aiDailyBudgetUsd` (admin settings) |
| `429 RATE_LIMITED`, `details.reason` = `teacher_quota` / `concurrency` / `rate_limit` | per-teacher daily questions / 3 running jobs / 10 requests per minute | wait, or adjust `teacherDailyQuota` / `quotaOverrides` / `teacherConcurrentJobs` |
| Usage report shows $0 with Gemini | `MODEL_PRICING` empty or model ids don't match exactly | fill it with the exact ids used in `GEMINI_*_MODEL` |
| Job `partially_completed` | the bank is saturated (3 batches in a row added < 3 new questions) or it was cancelled while paused | expected; the bucket has few new ideas left |
| Job `paused` with `resumeAt` | budget hit mid-job | resumes after midnight IST automatically (worker must be running) |
| `AI_PROVIDER=gemini needs GEMINI_API_KEY…` | key and project both empty | step 6c |
| App refuses `AI_PROVIDER=ollama` | `NODE_ENV=production` | Ollama is dev only |
