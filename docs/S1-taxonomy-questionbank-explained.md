# S1 Taxonomy + Question bank: explained

What S1 built, how it behaves, and which decisions were made on the way. For running the project, see the [README](../README.md). For the plan, see [plan/BE-plan.md](plan/BE-plan.md) §4 S1. Background on S0 is in [S0-foundation-explained.md](S0-foundation-explained.md).

S1 was built in three parts:

| Part | What | Code |
|---|---|---|
| A | Syllabus tree (taxonomy), US-1.1 and US-1.4 | `src/modules/taxonomy/` |
| B | Content helpers for question text | `src/content/` |
| C | Question bank, US-3.1 to US-3.5 | `src/modules/questionbank/`, plus stubs in `src/modules/generation/` |

All endpoints are under `/api/v1` and are listed in Swagger at `/api/v1/docs`.

---

## Part A: Taxonomy (the syllabus tree)

### The tree
```
Maths                         subject   (no parent)
└── Trigonometry              chapter   ← parent of Heights and distances
    └── Heights and distances topic
        ├── Angle of elevation   subtopic  ← questions attach here
        └── Angle of depression  subtopic
```
- **Levels:** a child is always exactly one level below its parent, and subtopics have no children. Questions can only be attached to an **active subtopic**.
- **`path`:** every node stores its position as an ltree path of slugs, for example `maths.trigonometry.heights_and_distances`. That makes "everything under Trigonometry" one indexed query (`path <@ 'maths.trigonometry'`).
- **`slug`:** the name reduced to `a-z 0-9 _`. Accents are dropped, so "Résumé" becomes `resume`. A name with no Latin letters, such as one written only in Devanagari, gets a random label like `n_3f9a1c2b`.
- **Sibling names** must be unique, ignoring case. A duplicate returns a 409 with `details.field = "name"`.

### Grades (a change from the spec)
The spec has `grade_min`/`grade_max` on every node. We replaced them with a **`grades` list** (for example `{9,10}`) and these rules:

| Level | Grades |
|---|---|
| Chapter | **Set here, and only here** (at least one, values 1–12) |
| Topic / subtopic | Always exactly their chapter's grades (copied down, not editable) |
| Subject | The combined grades of its **active** chapters (computed, not editable) |

The rules are reapplied in the same transaction whenever a chapter is created, its grades change, a node moves, or a node is archived or restored. Moving a topic to another chapter gives it that chapter's grades.

### Endpoints
| Endpoint | Who | Notes |
|---|---|---|
| `GET /taxonomy/tree?subject=&grade=&board=&exam=` | any logged-in user | Returns a **flat** list with parents before children; the FE nests it using `parentId`. Filters keep matching nodes plus their ancestors. `includeArchived=true` is for admins only |
| `GET /taxonomy/search?q=&level=` | any logged-in user | Type-ahead; each hit includes `pathLabel` such as "Maths › Trigonometry › …" |
| `GET /taxonomy/nodes/:id` | any logged-in user | One node with its breadcrumb. Archived nodes are visible to admins only |
| `POST /taxonomy/nodes` | content or super admin of the **platform** tenant | Creates a node; its level comes from the parent |
| `PATCH /taxonomy/nodes/:id` | same | Rename, edit tags, set grades (chapters only), reorder, move, archive or restore |

**Behaviour:**
- **Rename and move:** both rewrite the path of the whole subtree in one transaction.
- **Archive and restore:**
  - Archiving hides the node and everything under it. Nothing is deleted.
  - Restoring brings the whole subtree back.
  - An archived node must be restored before it can be edited.
- **Cache:** the whole active tree is cached in Redis under one key for up to an hour. Filters run in memory. Every write clears the cache, and so does `npm run seed`.
- **Audit:** every change is logged as `taxonomy.create`, `rename`, `move`, `grades`, `reorder`, `archive`, `restore`, `edit`, or `update` when one request changes several things.
- **Who can edit:** the syllabus is **shared by all tenants** (spec §5.2 has no `tenant_id` on it). So only users in the Prepjini platform tenant can change it; a school's content admin can only read it.

### For the AI developer
- `taxonomy.getSubtopicContext(id)` returns the subject, chapter, topic and subtopic names, `pathLabel`, description, `grades`, boards, exams, languages and status.
- `taxonomy.assertActiveSubtopic(id)` and `taxonomy.subtopicIdsUnder(nodeId)`.

---

## Part B: Content helpers (`src/content`)

Question text uses the spec's format `md_katex_v1`: a Markdown subset, maths in `$…$` (inline) or `$$…$$` (display), and chemistry with `\ce{…}`.

| Helper | What it does |
|---|---|
| `splitMath(text)` | Splits text into plain text, maths and `` `code` `` pieces. `\$` is a literal dollar sign, and a `$` inside code is ignored. This is the only place that understands the delimiters |
| `sanitizeMd(text)` | Removes HTML tags, keeping their text. Drops `<script>`/`<style>` blocks and comments. **Maths, code and Markdown, including links and images, are untouched.** Also applies NFC and trims. Running it twice gives the same result |
| `validateKatex(text)` | Renders every maths piece with KaTeX and mhchem. Returns `{ok, errors[{segment, message}]}`. Also rejects an unclosed `$`, empty maths, and `\href`/`\url`/`\includegraphics` |
| `normalize(text)` | NFC, lowercase and single spaces. **Maths keeps its case** (see below) |
| `contentHash(stem, options)` | sha256 of the normalised stem plus the normalised options, **sorted**. Shuffled options give the same hash |
| `scriptRatio` / `devanagariRatio` | Share of Devanagari or Latin letters, ignoring maths, digits and punctuation |

**Why maths keeps its case:** `$\Delta x$` and `$\delta x$`, or `$A$` and `$a$`, mean different things. Lowercasing maths would wrongly flag different questions as duplicates.

**Known limitation:** `a<b and c>d` written as plain text loses `<b and c>`, because browsers read that as an HTML tag. Comparisons belong in maths: `$a<b$`.

**For the FE developer:**
- Use exactly **`katex@0.19.1`** with `katex/contrib/mhchem`, so the preview matches what students see.
- Render Markdown with raw HTML switched off.

---

## Part C: Question bank

### Who owns and sees a question
| | Platform staff (Prepjini tenant) | A school |
|---|---|---|
| A new question goes to | the **shared bank** (`owner_tenant_id = NULL`) | **that school** (`owner_tenant_id = school`) |
| Can see | the shared bank | the shared bank and its own questions |
| Can change | shared-bank questions | its own school's questions |

On top of that:
- **Teachers** see published questions plus their own questions in any status.
- **Admins** (content admin, super admin) see everything in their scope.
- **Students** can't use the bank; they can only report published questions.
- A question you can't see returns **404**, so other schools' questions never leak. A question you can see but not change returns **403**.

### Lifecycle (spec §6.7)
```
author ─► generated ─(verification)─► auto_verified ─approve (teacher/admin)─► published
                    └──────────────► needs_review ──approve (admin only)─────► published
generated / auto_verified / needs_review ─reject (reason required)─► rejected
published ─admin_verify─► published + adminVerified
published ─retire (reason required, admin)─► retired ─restore (admin)─► published
own draft ─retire (author or admin)─► retired
```
- **Verification stub:** the real AI verification isn't built yet. For now `generation.enqueueVerification()` moves every authored question straight to **`needs_review`**, with `verification = {skipped: true}`. Content admins can publish it; teachers can't. When the AI dev ships the real verifier, questions will reach `auto_verified` or `needs_review` based on its result.
- **Retiring** a question also resolves its open reports.
- A **superseded** old version can't be restored.

### Editing and versions (US-3.4)
- **Unpublished** (generated, needs_review, auto_verified, rejected):
  - The edit is applied **in place**. Teachers can edit only their own.
  - Changing the content sends the question back to `generated` and through verification again.
- **Published**, content admins only:
  - Changing the stem, options, correct answer, explanation, difficulty, language or subtopic creates a **new row**: `version + 1`, `previous_version_id` set, `root_question_id` copied.
  - The old row becomes `retired` with reason `superseded`. Students' past attempts keep pointing at the exact version they saw.
  - `tags` and `bloomLevel` are edited in place, with no new version.
- `GET /questions/:id` lists every version, so the FE can show a diff.

### Saving a question (US-3.2)
1. The subtopic must be active, and the language must be one of the subtopic's `languages`.
2. Every text field goes through `sanitizeMd`.
3. **Static checks** (spec §6.6):
   - exactly 4 options with 1 correct
   - lengths: stem 10–800, option ≤ 300, explanation 20–1500
   - all maths renders
   - options are different after normalising
   - script: hi/sa need ≥ 60% Devanagari, en needs mostly Latin
   - no banned options like "none of the above" or "इनमें से कोई नहीं"

   A failure returns 400 with `details: [{rule, field, message}]`, ready for inline errors.
4. **Duplicate check** by `contentHash` against all live questions. A match returns 409. `details.duplicateOf` is included only if you can see that question.

### Endpoints
| Endpoint | Permission | Notes |
|---|---|---|
| `POST /questions` | `question.author` | Author a question |
| `GET /questions` | `question.view_bank` | Filters: `taxonomyNodeId` (any level), `language`, `difficulty`, `status`, `source`, `adminVerified`, `createdBy` (`me` or an id), `createdFrom`/`createdTo`, `hasOpenReports`, `q` (stem search with `stemHighlights`). Cursor pagination |
| `GET /questions/:id` | `question.view_bank` | Answer key, rationales, verification, versions, reviews, `stats` placeholder |
| `PATCH /questions/:id` | `question.author` | See "Editing and versions" |
| `POST /questions/:id/review` | per action | `approve`, `reject`, `admin_verify`, `retire`, `restore` |
| `POST /questions/review/bulk` | `question.approve` | Up to 100 ids. Approves `auto_verified` only; the rest come back in `skipped` with a reason |
| `POST /questions/:id/reports` | `question.report`, students too | One open report per user per question |
| `PATCH /questions/reports/:id` | `question.review_queue` | Resolve or dismiss a report (added by us; not in the spec) |
| `GET /review-queue` | `question.review_queue` | `needs_review` items, plus **reported** ones: 3 or more open reports, or any open `wrong_answer` report from a teacher or admin |
| `GET /buckets/:subtopicId/health` | `question.view_bank` | Counts per language × difficulty × status. `target` is `null` until the AI settings exist |

Every action writes a `question_reviews` row where relevant, and an **audit** entry (`question.create`, `update`, `new_version`, `approve`, `reject`, `retire`, `restore`, `admin_verify`, `report`, `verification`, …).

### For the AI developer
**`src/modules/generation/`** contains **stubs written by the BE**. Keep the function signatures and replace the bodies:
- `staticChecks(item)`: a working first version of the spec §6.6 rules. Extend it, for example with banned phrases from settings and the batch "longest option" rule.
- `enqueueVerification(questionId)`: currently sends the question straight to `needs_review`. The real version queues embed → near-duplicate check → verify, then calls `questionbank.setVerification`.
- `invalidatePoolCache(bucket)`: does nothing yet.

**`questionbank/service.ts`** exports:
- `countPublished(bucket, tenantId | null)` and `listStemsForAvoid(bucket, 30)`.
- `insertGeneratedBatch(ctx, jobId, items)`:
  - Writes to the shared bank as `generated` / `ai` in one transaction.
  - Skips duplicates, both ones already in the bank and repeats within the batch.
  - Uses a savepoint per item, so a race with another job only skips that one item.
- `setVerification(id, verification, status)`: changes the status only if it is currently `generated`.
- `findByHash(hash)`.
- `findSimilar(id, k)`: returns `[]` until the `questions.embedding` column exists.

---

## Decisions that differ from the spec (or fill gaps in it)
1. **Taxonomy grades:** `grades` list set on chapters, instead of `grade_min`/`grade_max` on any node. Also recorded in BE-plan §9.
2. **Only platform staff can edit the syllabus,** because it is shared by all tenants.
3. **The tree is returned as a flat list;** the FE nests it.
4. **`normalize` keeps the case of maths.**
5. **`sanitizeMd` leaves Markdown links and images alone;** the renderer decides.
6. **Question ownership:** platform staff write to the shared bank, schools write private questions.
7. **The verification stub** sends authored questions to `needs_review` until the AI verifier exists.
8. **The report resolve endpoint** (`PATCH /questions/reports/:id`) was added. Notifying the reporter waits for in-app notifications.

## Not done yet (later sprints)
- **Taxonomy:** CSV import (US-1.2) and teacher proposals (US-1.3), both P1.
- **Question bank:**
  - Bulk question import (US-3.6, P1).
  - Regrading after a wrong-answer fix (spec §7.4) waits for assessments.
  - Usage count, p-value and the analytics auto-flags wait for analytics.
- **AI dev:** the real verification, the pool cache, similar questions, and the `target` value in bucket health.

## Trying it
1. Set `DB_NAME=prepjini_dev` in `.env`, then run `npm run seed`. The seed applies the schema changes and gives chapters their grades.
2. Run `npm run dev`, open http://localhost:4000/api/v1/docs, and log in as the super admin.
3. Walk through it:
   1. `GET /taxonomy/tree`, then pick a subtopic id.
   2. `POST /questions` → status `needs_review`.
   3. `POST /questions/{id}/review` with `{"action":"approve"}` → `published`.
   4. `PATCH /questions/{id}` with `{"difficulty":3}` → version 2 is created.
   5. `GET /questions?q=…` shows highlights.
4. Tests:
   - `npm test`: unit tests, no DB needed.
   - `npm run test:int`: needs Redis running and `DB_PASSWORD` in `.env.test`; it wipes `prepjini_test`.
