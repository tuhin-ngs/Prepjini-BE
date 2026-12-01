/**
 * Taxonomy grade rules (replaces the spec's grade_min/grade_max):
 * - a chapter's grades are the source of truth;
 * - its topics and subtopics always carry exactly the same grades;
 * - a subject carries the union of its chapters' grades.
 * Used by the seeder now and by the S1 taxonomy service.
 */

/** Dedupe and sort ascending: [10, 9, 10] -> [9, 10]. */
export const normalizeGrades = (grades: readonly number[]): number[] =>
  [...new Set(grades)].sort((a, b) => a - b);

/** Union of several grade lists, normalised: [[9, 10], [8, 9]] -> [8, 9, 10]. */
export const unionGrades = (lists: readonly (readonly number[])[]): number[] => normalizeGrades(lists.flat());
