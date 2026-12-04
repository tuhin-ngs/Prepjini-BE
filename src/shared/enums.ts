// Single source of truth for enum-like values. DB CHECK constraints (src/db/bootstrap.sql)
// and zod schemas must use these exact lists (spec §5).

export const ROLES = ['super_admin', 'content_admin', 'teacher', 'student'] as const;
export type Role = (typeof ROLES)[number];

export const LANGUAGES = ['en', 'hi', 'sa'] as const;
export type Language = (typeof LANGUAGES)[number];

/**
 * UI languages other than English that syllabus names can be translated into
 * (taxonomy_node_translations.locale). English is taxonomy_nodes.name. Add a locale here when the
 * FE adds that UI language (Prepjini-FE src/i18n/config.ts). This is separate from LANGUAGES,
 * which is the language a question is written in.
 */
export const TRANSLATION_LOCALES = ['hi'] as const;
export type TranslationLocale = (typeof TRANSLATION_LOCALES)[number];

export const USER_STATUSES = ['active', 'suspended', 'deleted'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const TAXONOMY_LEVELS = ['subject', 'chapter', 'topic', 'subtopic'] as const;
export type TaxonomyLevel = (typeof TAXONOMY_LEVELS)[number];

/** School grades a taxonomy node (and a student) can have. */
export const GRADES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
export type Grade = (typeof GRADES)[number];

export const TAXONOMY_STATUSES = ['proposed', 'active', 'archived'] as const;
export type TaxonomyStatus = (typeof TAXONOMY_STATUSES)[number];

export const DIFFICULTIES = [1, 2, 3] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export const BLOOM_LEVELS = ['remember', 'understand', 'apply', 'analyse', 'evaluate'] as const;
export type BloomLevel = (typeof BLOOM_LEVELS)[number];

export const QUESTION_SOURCES = ['ai', 'teacher', 'import'] as const;
export type QuestionSource = (typeof QUESTION_SOURCES)[number];

export const QUESTION_STATUSES = [
  'generated',
  'needs_review',
  'auto_verified',
  'published',
  'rejected',
  'retired',
] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

/** Question paper: draft (being built) or ready (every row has its questions). */
export const PAPER_STATUSES = ['draft', 'ready'] as const;
export type PaperStatus = (typeof PAPER_STATUSES)[number];

/** A teacher's request for more questions in one bucket (requests module). */
export const QUESTION_REQUEST_STATUSES = [
  'pending',
  'generating',
  'fulfilled',
  'partially_fulfilled',
  'rejected',
] as const;
export type QuestionRequestStatus = (typeof QUESTION_REQUEST_STATUSES)[number];
/** Requests that are still open (a teacher may not open a second one for the same bucket). */
export const OPEN_REQUEST_STATUSES = ['pending', 'generating'] as const;

/** How a published question was verified: by the AI verifier, or approved by a person. */
export const VERIFIED_VIA = ['ai', 'human'] as const;
export type VerifiedVia = (typeof VERIFIED_VIA)[number];

export const REVIEW_ACTIONS = ['approve', 'reject', 'edit', 'admin_verify', 'retire', 'restore'] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

export const REPORT_REASONS = [
  'wrong_answer',
  'multiple_correct',
  'unclear',
  'typo',
  'out_of_syllabus',
  'offensive',
  'other',
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_STATUSES = ['open', 'resolved', 'dismissed'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** One row in question_events: a step in a question's lifecycle (history timeline). */
export const QUESTION_EVENTS = [
  'created',
  'generated',
  'ai_verified',
  'ai_published',
  'edited',
  'new_version',
  'approved',
  'rejected',
  'admin_verified',
  'retired',
  'restored',
  'reported',
  'report_resolved',
  'report_dismissed',
] as const;
export type QuestionEventType = (typeof QUESTION_EVENTS)[number];

/** Who caused a question event: a person, the AI pipeline, or the system (e.g. backfill). */
export const EVENT_ACTOR_KINDS = ['user', 'ai', 'system'] as const;
export type EventActorKind = (typeof EVENT_ACTOR_KINDS)[number];

export const CONTENT_FORMATS = ['md_katex_v1'] as const;

// ---------- AI generation (AI-plan §4 S0–S1 item 1) ----------
// Keep these lists in sync with the CHECK constraints in the AI section of src/db/bootstrap.sql.

/** Which AI backend made a call: gemini (real), fake (tests, no network), ollama (local dev). */
export const AI_PROVIDERS = ['gemini', 'fake', 'ollama'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

/** Why an AI call was made (one row per call in ai_usage_ledger; used in the usage report). */
export const AI_PURPOSES = ['generate', 'verify', 'embed'] as const;
export type AiPurpose = (typeof AI_PURPOSES)[number];

/**
 * on_demand = a user asked for questions (bank shortfall only); seed = admin pre-fills the bank;
 * exact = admin asks for exactly N new questions regardless of the bank (needs ai.seed).
 */
export const GENERATION_JOB_KINDS = ['on_demand', 'seed', 'exact'] as const;
export type GenerationJobKind = (typeof GENERATION_JOB_KINDS)[number];

/** Spec §5.4 statuses + `paused` (budget pause/resume, AI-plan §10). */
export const GENERATION_JOB_STATUSES = [
  'queued',
  'running',
  'paused',
  'completed',
  'partially_completed',
  'failed',
  'cancelled',
] as const;
export type GenerationJobStatus = (typeof GENERATION_JOB_STATUSES)[number];

/**
 * Statuses that hold the "one active job per bucket" slot. Must match the WHERE clause of the
 * partial unique index one_active_job_per_bucket in bootstrap.sql.
 */
export const ACTIVE_JOB_STATUSES = ['queued', 'running', 'paused'] as const;

/** Helper for SQL CHECK lists: `'a','b','c'` */
export const sqlList = (values: readonly (string | number)[]) =>
  values.map((v) => (typeof v === 'number' ? String(v) : `'${v}'`)).join(',');
