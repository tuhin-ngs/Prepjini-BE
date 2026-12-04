import type { Transaction } from 'sequelize';
import type { Ctx } from '../../shared/ctx';
import type { EventActorKind, QuestionEventType, QuestionStatus } from '../../shared/enums';
import type { Question } from './models/question.model';
import type { QuestionOption } from './models/questionOption.model';
import { QuestionEvent } from './models/questionEvent.model';

/**
 * Question lifecycle events (question_events). Call recordEvent next to every audit.record that
 * changes a question, inside the same transaction, so the history and the change commit together.
 * audit_log stays the system-wide audit trail; this table is the per-question timeline the UI shows.
 * AI developer: any new AI step on a question should call recordEvent too (actorKind 'ai').
 */

/** The question fields an edit can change, as compared by contentDiff. */
export interface ContentSnapshot {
  subtopicId: string;
  language: string;
  difficulty: number;
  bloomLevel: string | null;
  stem: string;
  explanation: string;
  tags: string[];
  options: { content: string; isCorrect: boolean; rationale: string | null }[];
}

/** One changed field. `field` is e.g. 'stem', 'option.2', 'rationale.1', 'correctOption'. */
export interface FieldChange {
  field: string;
  before: string | number | string[] | null;
  after: string | number | string[] | null;
}

/** Long texts are cut to this many characters in a diff, to keep event rows small. */
const MAX_TEXT = 2000;
const cap = (v: string | null) => (v !== null && v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT)}…` : v);

/** Snapshot of a question's editable content (options in canonical order). */
export const contentOf = (q: Question, options: QuestionOption[]): ContentSnapshot => ({
  subtopicId: q.subtopicId,
  language: q.language,
  difficulty: q.difficulty,
  bloomLevel: q.bloomLevel ?? null,
  stem: q.stem,
  explanation: q.explanation,
  tags: [...(q.tags ?? [])],
  options: [...options]
    .sort((a, b) => a.canonicalPos - b.canonicalPos)
    .map((o) => ({ content: o.content, isCorrect: o.isCorrect, rationale: o.rationale ?? null })),
});

const correctIndex = (c: ContentSnapshot) => {
  const i = c.options.findIndex((o) => o.isCorrect);
  return i < 0 ? null : i;
};

/** Only the fields that differ between two snapshots (empty array = nothing changed). */
export const contentDiff = (before: ContentSnapshot, after: ContentSnapshot): FieldChange[] => {
  const changes: FieldChange[] = [];
  const scalar = ['stem', 'explanation', 'subtopicId', 'language', 'difficulty', 'bloomLevel'] as const;
  for (const f of scalar) {
    if (before[f] !== after[f]) {
      const b = before[f];
      const a = after[f];
      changes.push({
        field: f,
        before: typeof b === 'string' ? cap(b) : b,
        after: typeof a === 'string' ? cap(a) : a,
      });
    }
  }
  const tagsB = [...before.tags].sort();
  const tagsA = [...after.tags].sort();
  if (tagsB.join('\u0000') !== tagsA.join('\u0000')) {
    changes.push({ field: 'tags', before: before.tags, after: after.tags });
  }
  const n = Math.max(before.options.length, after.options.length);
  for (let i = 0; i < n; i++) {
    const b = before.options[i];
    const a = after.options[i];
    if ((b?.content ?? null) !== (a?.content ?? null)) {
      changes.push({ field: `option.${i}`, before: cap(b?.content ?? null), after: cap(a?.content ?? null) });
    }
    if ((b?.rationale ?? null) !== (a?.rationale ?? null)) {
      changes.push({
        field: `rationale.${i}`,
        before: cap(b?.rationale ?? null),
        after: cap(a?.rationale ?? null),
      });
    }
  }
  const kb = correctIndex(before);
  const ka = correctIndex(after);
  if (kb !== ka) changes.push({ field: 'correctOption', before: kb, after: ka });
  return changes;
};

/** Extra data stored with an event. */
export interface EventDetails {
  from?: QuestionStatus | null;
  to?: QuestionStatus | null;
  comment?: string | null;
  meta?: Record<string, unknown> | null;
  /** Override the actor kind (default: 'user' with a ctx, 'system' without). */
  actorKind?: EventActorKind;
  /** Override when it happened (backfill only). */
  at?: Date;
}

/**
 * Insert one lifecycle event for question `q` (root = q.rootQuestionId ?? q.id).
 * `ctx` null = no person did it (AI pipeline / system).
 */
export const recordEvent = async (
  ctx: Pick<Ctx, 'tenantId' | 'userId'> | null,
  q: Pick<Question, 'id' | 'rootQuestionId' | 'ownerTenantId'>,
  event: QuestionEventType,
  details: EventDetails,
  t: Transaction | undefined,
): Promise<void> => {
  await QuestionEvent.create(
    {
      rootQuestionId: q.rootQuestionId ?? q.id,
      questionId: q.id,
      tenantId: ctx?.tenantId ?? q.ownerTenantId ?? null,
      actorId: ctx?.userId ?? null,
      actorKind: details.actorKind ?? (ctx ? 'user' : 'system'),
      event,
      fromStatus: details.from ?? null,
      toStatus: details.to ?? null,
      comment: details.comment ?? null,
      meta: details.meta ?? null,
      ...(details.at ? { createdAt: details.at } : {}),
    },
    { transaction: t },
  );
};

/** Review action → event name. */
export const REVIEW_EVENT = {
  approve: 'approved',
  reject: 'rejected',
  admin_verify: 'admin_verified',
  retire: 'retired',
  restore: 'restored',
  edit: 'edited',
} as const satisfies Record<string, QuestionEventType>;
