import { z } from '../../shared/zod';
import { GRADES, LANGUAGES, TAXONOMY_LEVELS, TAXONOMY_STATUSES, TRANSLATION_LOCALES } from '../../shared/enums';

const name = z.string().trim().min(1).max(120);
const description = z.string().trim().max(1000);
const tagList = z.array(z.string().trim().min(1).max(40)).max(50);
const languages = z.array(z.enum(LANGUAGES)).min(1);
const grade = z
  .number()
  .int()
  .min(GRADES[0])
  .max(GRADES[GRADES.length - 1]);
const grades = z.array(grade).min(1).max(GRADES.length).openapi({
  description: 'Chapters only (e.g. [9, 10]). Topics/subtopics inherit; subjects get the union.',
});
/** Translated names by UI locale, e.g. { hi: 'गणित' }. English is `name`. */
const translationsOut = z
  .record(z.string(), z.string())
  .openapi({ description: 'Name per UI locale other than English, e.g. { "hi": "गणित" }', example: { hi: 'गणित' } });
/** Write side: a name sets that locale; null or "" removes it; a missing key leaves it unchanged. */
const translationsIn = z
  .partialRecord(z.enum(TRANSLATION_LOCALES), z.union([name, z.literal(''), z.null()]))
  .openapi({ description: 'Per-locale names. null or "" removes a translation; missing keys are unchanged.' });
const queryBool = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();

// ---------- DTOs ----------
export const TaxonomyNodeDto = z
  .object({
    id: z.uuid(),
    parentId: z.uuid().nullable(),
    level: z.enum(TAXONOMY_LEVELS),
    name: z.string(),
    translations: translationsOut,
    slug: z.string(),
    path: z.string().openapi({ description: 'ltree path of slugs, e.g. maths.trigonometry' }),
    description: z.string().nullable(),
    grades: z.array(z.number().int()),
    boards: z.array(z.string()),
    exams: z.array(z.string()),
    languages: z.array(z.enum(LANGUAGES)),
    status: z.enum(TAXONOMY_STATUSES),
    sortOrder: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('TaxonomyNode');
export type TaxonomyNodeDto = z.infer<typeof TaxonomyNodeDto>;

export const Crumb = z
  .object({ id: z.uuid(), name: z.string(), translations: translationsOut, level: z.enum(TAXONOMY_LEVELS) })
  .openapi('TaxonomyCrumb');

export const TaxonomyNodeDetailDto = TaxonomyNodeDto.extend({
  breadcrumb: z.array(Crumb),
  pathLabel: z.string().openapi({ example: 'Maths › Trigonometry › Heights and distances' }),
}).openapi('TaxonomyNodeDetail');
export type TaxonomyNodeDetailDto = z.infer<typeof TaxonomyNodeDetailDto>;

export const TreeDto = z
  .object({
    nodes: z.array(TaxonomyNodeDto).openapi({
      description: 'Flat list, parents before children, siblings by sortOrder. Nest with parentId.',
    }),
  })
  .openapi('TaxonomyTree');

export const SearchResultDto = z
  .object({ items: z.array(TaxonomyNodeDetailDto) })
  .openapi('TaxonomySearchResult');

// ---------- requests ----------
export const TreeQuery = z
  .object({
    subject: z.uuid().optional().openapi({ description: 'Subject node id' }),
    grade: z.coerce.number().int().min(1).max(12).optional(),
    board: z.string().trim().min(1).max(40).optional(),
    exam: z.string().trim().min(1).max(40).optional(),
    includeArchived: queryBool.openapi({ description: 'Admins only (taxonomy.manage)' }),
  })
  .openapi('TaxonomyTreeQuery');
export type TreeQuery = z.infer<typeof TreeQuery>;

export const SearchQuery = z
  .object({
    q: z.string().trim().min(1).max(100),
    level: z.enum(TAXONOMY_LEVELS).optional().openapi({ description: 'e.g. subtopic for the picker' }),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .openapi('TaxonomySearchQuery');
export type SearchQuery = z.infer<typeof SearchQuery>;

export const CreateNodeBody = z
  .object({
    parentId: z.uuid().nullable().openapi({ description: 'null creates a subject' }),
    name,
    translations: translationsIn.optional(),
    description: description.optional(),
    grades: grades.optional(),
    boards: tagList.optional().openapi({ description: "Defaults to the parent's" }),
    exams: tagList.optional().openapi({ description: "Defaults to the parent's" }),
    languages: languages.optional().openapi({ description: "Defaults to the parent's, else ['en']" }),
    sortOrder: z.number().int().min(0).optional().openapi({ description: 'Position among siblings' }),
  })
  .openapi('CreateTaxonomyNodeBody');
export type CreateNodeBody = z.infer<typeof CreateNodeBody>;

export const UpdateNodeBody = z
  .object({
    name: name.optional(),
    translations: translationsIn.optional(),
    description: description.nullable().optional(),
    grades: grades.optional(),
    boards: tagList.optional(),
    exams: tagList.optional(),
    languages: languages.optional(),
    sortOrder: z.number().int().min(0).optional(),
    parentId: z.uuid().optional().openapi({ description: 'Move under another node one level up' }),
    status: z
      .enum(['active', 'archived'])
      .optional()
      .openapi({ description: 'archived hides the node and its subtree; active restores them' }),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' })
  .openapi('UpdateTaxonomyNodeBody');
export type UpdateNodeBody = z.infer<typeof UpdateNodeBody>;

export const NodeIdParams = z.object({ id: z.uuid() });
