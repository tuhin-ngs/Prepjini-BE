import type { GeneratedQuestion } from '../../ai';
import type { BucketKey, GeneratedItem } from '../questionbank/service';

/**
 * Convert the model's shape `{options[], correctIndex, distractorRationales[]}` into the
 * question bank's shape `{options: [{content, isCorrect, rationale}]}`. The bank shape is what
 * staticChecks(), batchChecks() and questionbank.insertGeneratedBatch() take, and it keeps
 * each rationale attached to its option through any reshuffle.
 */
export const toBankItem = (q: GeneratedQuestion, bucket: BucketKey, aiModel: string): GeneratedItem => ({
  subtopicId: bucket.subtopicId,
  language: bucket.language,
  difficulty: bucket.difficulty,
  stem: q.stem,
  explanation: q.explanation,
  options: q.options.map((content, i) => ({
    content,
    isCorrect: i === q.correctIndex,
    rationale: q.distractorRationales[i] ?? null,
  })),
  bloomLevel: q.bloomLevel,
  tags: q.tags.slice(0, 5),
  aiModel,
});

/** Index of the correct option in a bank item (-1 if none). */
export const keyIndexOf = (item: Pick<GeneratedItem, 'options'>) =>
  item.options.findIndex((o) => o.isCorrect);
