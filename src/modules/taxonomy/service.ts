import type { Transaction } from 'sequelize';
import { sequelize } from '../../config/db.config';
import { getOrSetJson, invalidate } from '../../shared/cache';
import type { Ctx } from '../../shared/ctx';
import { TAXONOMY_LEVELS, type TaxonomyLevel } from '../../shared/enums';
import { conflict, forbidden, notFound, validationFailed } from '../../shared/errors';
import { audit } from '../admin/audit.service';
import * as identity from '../identity/service';
import { normalizeGrades } from './grades';
import type { TaxonomyNode } from './models/taxonomyNode.model';
import * as repo from './repo';
import type {
  CreateNodeBody,
  SearchQuery,
  TaxonomyNodeDetailDto,
  TaxonomyNodeDto,
  TreeQuery,
  UpdateNodeBody,
} from './schemas';
import { slugify, uniqueSlug } from './slug';
import { breadcrumbOf, filterTree, orderTree, pathLabelOf } from './tree';

/**
 * Taxonomy service (US-1.1, US-1.4).
 *
 * Tree rules: subject → chapter → topic → subtopic; a child is exactly one level below its
 * parent; subtopics have no children; sibling names are unique (case-insensitive, among
 * non-archived siblings); archive never deletes.
 *
 * Grade rules (BE-plan §9): grades are set on chapters only; topics/subtopics always carry
 * exactly their chapter's grades; a subject carries the union of its active chapters' grades.
 * Every write recomputes these in the same transaction.
 *
 * The active tree is cached in Redis as one key and filtered in memory per request.
 */

// v2: nodes carry `translations` (was nameHi)
const CACHE_KEY = 'taxonomy:active:v2';
const CACHE_TTL_SEC = 60 * 60;

const levelIndex = (level: TaxonomyLevel) => TAXONOMY_LEVELS.indexOf(level);
const childLevel = (level: TaxonomyLevel): TaxonomyLevel | null =>
  TAXONOMY_LEVELS[levelIndex(level) + 1] ?? null;
const parentLevel = (level: TaxonomyLevel): TaxonomyLevel | null =>
  TAXONOMY_LEVELS[levelIndex(level) - 1] ?? null;

// ---------------------------------------------------------------- mapping
export const toNodeDto = (n: TaxonomyNode, translations: Record<string, string> = {}): TaxonomyNodeDto => ({
  id: n.id,
  parentId: n.parentId,
  level: n.level,
  name: n.name,
  translations,
  slug: n.slug,
  path: n.path,
  description: n.description ?? null,
  grades: n.grades ?? [],
  boards: n.boards ?? [],
  exams: n.exams ?? [],
  languages: n.languages ?? [],
  status: n.status,
  sortOrder: n.sortOrder,
  createdAt: n.createdAt.toISOString(),
  updatedAt: n.updatedAt.toISOString(),
});

/** Map nodes to DTOs with their translations (all of them when `all`, else just these nodes'). */
const toDtos = async (nodes: readonly TaxonomyNode[], opts: { all?: boolean; t?: Transaction } = {}) => {
  const tr = await repo.findTranslations(opts.all ? undefined : nodes.map((n) => n.id), opts.t);
  return nodes.map((n) => toNodeDto(n, tr.get(n.id)));
};

/** Request body translations → changes for repo.setTranslations ("" means remove). */
const translationChanges = (input: Partial<Record<string, string | null>> | undefined) => {
  const out: Record<string, string | null> = {};
  for (const [locale, v] of Object.entries(input ?? {})) if (v !== undefined) out[locale] = v ? v : null;
  return out;
};

const withBreadcrumb = (
  node: TaxonomyNodeDto,
  byId: ReadonlyMap<string, TaxonomyNodeDto>,
): TaxonomyNodeDetailDto => {
  const breadcrumb = breadcrumbOf(node, byId) as TaxonomyNodeDetailDto['breadcrumb'];
  return { ...node, breadcrumb, pathLabel: pathLabelOf(breadcrumb) };
};

// ---------------------------------------------------------------- reads
const getActiveNodes = () =>
  getOrSetJson(CACHE_KEY, CACHE_TTL_SEC, async () =>
    orderTree(await toDtos(await repo.listByStatus('active'), { all: true })),
  );

/** Drop the cached tree (also used by the seeder after it writes nodes). */
export const invalidateTreeCache = () => invalidate(CACHE_KEY);
const invalidateTree = invalidateTreeCache;

/** GET /taxonomy/tree: flat, ordered, filtered. includeArchived needs taxonomy.manage (checked by caller). */
export const getTree = async (query: TreeQuery) => {
  const nodes = query.includeArchived
    ? orderTree(await toDtos(await repo.listAll(), { all: true }))
    : await getActiveNodes();
  return { nodes: filterTree(nodes, query) };
};

/** GET /taxonomy/search: type-ahead with the full path of each hit. */
export const search = async ({ q, level, limit }: SearchQuery) => {
  const [ids, nodes] = await Promise.all([repo.searchIds(q, level, limit), getActiveNodes()]);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const items = ids.map((id) => byId.get(id)).filter((n): n is TaxonomyNodeDto => !!n);
  return { items: items.map((n) => withBreadcrumb(n, byId)) };
};

/** GET /taxonomy/nodes/:id. Archived nodes are visible only to taxonomy managers. */
export const getNode = async (id: string, canManage: boolean): Promise<TaxonomyNodeDetailDto> => {
  const node = await repo.findById(id);
  if (!node || (node.status !== 'active' && !canManage)) throw notFound('Taxonomy node not found');
  const chain = await toDtos(await repo.findAncestorsOrSelf(node.path));
  const byId = new Map(chain.map((n) => [n.id, n]));
  return withBreadcrumb(byId.get(node.id)!, byId);
};

// ---------------------------------------------------------------- for other modules
export interface SubtopicContext {
  subtopicId: string;
  subject: string;
  chapter: string;
  topic: string;
  subtopic: string;
  pathLabel: string;
  description: string | null;
  grades: number[];
  boards: string[];
  exams: string[];
  languages: string[];
  status: TaxonomyNode['status'];
}

/** Everything the AI prompt needs about a subtopic (BE-plan S1, AI-plan S2). */
export const getSubtopicContext = async (subtopicId: string): Promise<SubtopicContext> => {
  const node = await repo.findById(subtopicId);
  if (!node || node.level !== 'subtopic') throw notFound('Subtopic not found');
  const chain = await repo.findAncestorsOrSelf(node.path);
  const nameAt = (level: TaxonomyLevel) => chain.find((n) => n.level === level)?.name ?? '';
  return {
    subtopicId: node.id,
    subject: nameAt('subject'),
    chapter: nameAt('chapter'),
    topic: nameAt('topic'),
    subtopic: node.name,
    pathLabel: pathLabelOf(chain),
    description: node.description ?? null,
    grades: node.grades,
    boards: node.boards,
    exams: node.exams,
    languages: node.languages,
    status: node.status,
  };
};

/** Subtopic ids at or under any node (for "questions under Trigonometry" filters). */
export const subtopicIdsUnder = (nodeId: string): Promise<string[]> => repo.findSubtopicIdsUnder(nodeId);

/** Questions may only be attached to an active subtopic. */
export const assertActiveSubtopic = async (subtopicId: string): Promise<TaxonomyNodeDto> => {
  const node = await repo.findById(subtopicId);
  if (!node) throw notFound('Subtopic not found');
  if (node.level !== 'subtopic') throw validationFailed('Questions can only be attached to a subtopic');
  if (node.status !== 'active') throw conflict('This subtopic is archived');
  return toNodeDto(node);
};

// ---------------------------------------------------------------- writes: helpers
/** The syllabus is shared by all tenants, so only platform staff may change it. */
const assertCanEdit = async (ctx: Ctx) => {
  if (!(await identity.isPlatformTenant(ctx.tenantId))) {
    throw forbidden('Only Prepjini platform staff can change the syllabus');
  }
};

const assertNameFree = async (
  parentId: string | null,
  name: string,
  excludeId: string | null,
  t: Transaction,
) => {
  if (await repo.siblingNameTaken(parentId, name, excludeId, t)) {
    throw conflict(`A sibling named "${name}" already exists`, { field: 'name' });
  }
};

const subjectIdOf = async (path: string, t: Transaction) =>
  (await repo.findAncestorAtLevel(path, 'subject', t))?.id ?? null;

/** Re-apply the grade rules for the chapter above `path` (if any) and for subject ids given. */
const applyGradeRules = async (path: string, subjectIds: (string | null)[], t: Transaction) => {
  const chapter = await repo.findAncestorAtLevel(path, 'chapter', t);
  if (chapter) await repo.copyChapterGradesDown(chapter.id, t);
  for (const id of new Set(subjectIds)) if (id) await repo.recomputeSubjectGrades(id, t);
};

/** Put `nodeId` at position `index` among its siblings and renumber them 0..n-1. */
const placeAmongSiblings = async (parentId: string | null, nodeId: string, index: number, t: Transaction) => {
  const siblings = orderTree(
    (await repo.findChildren(parentId, t)).map((n) => ({ ...toNodeDto(n), parentId: null })),
  ).filter((n) => n.id !== nodeId);
  const ids = siblings.map((n) => n.id);
  ids.splice(Math.min(index, ids.length), 0, nodeId);
  await repo.setSortOrders(ids, t);
};

const nextSortOrder = async (parentId: string | null, t: Transaction) => {
  const siblings = await repo.findChildren(parentId, t);
  return siblings.reduce((max, n) => Math.max(max, n.sortOrder + 1), 0);
};

// ---------------------------------------------------------------- writes
/** POST /taxonomy/nodes */
export const createNode = async (ctx: Ctx, body: CreateNodeBody): Promise<TaxonomyNodeDto> => {
  await assertCanEdit(ctx);

  const created = await sequelize.transaction(async (t) => {
    let parent: TaxonomyNode | null = null;
    if (body.parentId) {
      parent = await repo.findByIdForUpdate(body.parentId, t);
      if (!parent) throw notFound('Parent node not found');
      if (parent.status !== 'active') throw conflict('The parent node is archived');
    }
    const level = parent ? childLevel(parent.level) : 'subject';
    if (!level) throw validationFailed('Subtopics cannot have children');

    if (level === 'chapter' && !body.grades?.length) {
      throw validationFailed('A chapter needs at least one grade', { field: 'grades' });
    }
    if (level !== 'chapter' && body.grades) {
      throw validationFailed('Grades can only be set on chapters (topics and subtopics inherit them)', {
        field: 'grades',
      });
    }
    const grades =
      level === 'chapter' ? normalizeGrades(body.grades!) : level === 'subject' ? [] : parent!.grades;

    const parentId = parent?.id ?? null;
    await assertNameFree(parentId, body.name, null, t);
    const slug = uniqueSlug(slugify(body.name), await repo.siblingSlugs(parentId, null, t));

    const node = await repo.createNode(
      {
        parentId,
        level,
        name: body.name,
        slug,
        path: parent ? `${parent.path}.${slug}` : slug,
        description: body.description ?? null,
        grades,
        boards: body.boards ?? parent?.boards ?? [],
        exams: body.exams ?? parent?.exams ?? [],
        languages: body.languages ?? parent?.languages ?? ['en'],
        status: 'active',
        sortOrder: await nextSortOrder(parentId, t),
      },
      t,
    );
    if (body.sortOrder !== undefined) await placeAmongSiblings(parentId, node.id, body.sortOrder, t);
    if (level === 'chapter') await repo.recomputeSubjectGrades(parentId!, t);
    const translations = Object.fromEntries(
      Object.entries(translationChanges(body.translations)).filter(([, v]) => v !== null),
    );
    if (Object.keys(translations).length) await repo.setTranslations(node.id, translations, t);

    await node.reload({ transaction: t });
    const [dto] = await toDtos([node], { t });
    await audit.record(ctx, 'taxonomy.create', 'taxonomy_node', node.id, null, dto, { transaction: t });
    return dto;
  });

  await invalidateTree();
  return created;
};

/**
 * PATCH /taxonomy/nodes/:id: rename, edit tags/grades, reorder, move, archive/restore.
 * Order inside the transaction: restore → move → rename → fields → grades → reorder → archive.
 */
export const updateNode = async (ctx: Ctx, id: string, body: UpdateNodeBody): Promise<TaxonomyNodeDto> => {
  await assertCanEdit(ctx);

  const updated = await sequelize.transaction(async (t) => {
    const node = await repo.findByIdForUpdate(id, t);
    if (!node) throw notFound('Taxonomy node not found');
    const [before] = await toDtos([node], { t });
    const changes: string[] = [];
    const subjectsToRecompute: (string | null)[] = [];

    // ---- restore (first, so other edits apply to an active node)
    if (body.status === 'active' && node.status === 'archived') {
      if (node.parentId) {
        const parent = await repo.findById(node.parentId, t);
        if (parent?.status !== 'active') throw conflict('Restore the parent node first');
      }
      await assertNameFree(node.parentId, body.name ?? node.name, node.id, t);
      await repo.setSubtreeStatus(node.path, 'active', t);
      await node.reload({ transaction: t });
      if (node.level === 'chapter') subjectsToRecompute.push(node.parentId);
      changes.push('restore');
    } else if (node.status !== 'active' && body.status !== 'archived') {
      throw conflict('This node is archived; restore it first (status: "active")');
    }

    // ---- move
    if (body.parentId !== undefined && body.parentId !== node.parentId) {
      const wanted = parentLevel(node.level);
      if (!wanted) throw validationFailed('Subjects cannot be moved');
      const newParent = await repo.findByIdForUpdate(body.parentId, t);
      if (!newParent) throw notFound('New parent node not found');
      if (newParent.status !== 'active') throw conflict('The new parent node is archived');
      if (newParent.level !== wanted) {
        throw validationFailed(`A ${node.level} can only be placed under a ${wanted}`, { field: 'parentId' });
      }
      const oldSubjectId = await subjectIdOf(node.path, t);
      const name = body.name ?? node.name;
      await assertNameFree(newParent.id, name, node.id, t);
      const slug = uniqueSlug(slugify(name), await repo.siblingSlugs(newParent.id, node.id, t));
      const newPath = `${newParent.path}.${slug}`;

      await node.update(
        { parentId: newParent.id, slug, name, sortOrder: await nextSortOrder(newParent.id, t) },
        { transaction: t },
      );
      await repo.rewriteSubtreePaths(before.path, newPath, t);
      await node.reload({ transaction: t });
      subjectsToRecompute.push(oldSubjectId, await subjectIdOf(node.path, t));
      changes.push('move');
    }

    // ---- rename (in place)
    if (body.name !== undefined && body.name !== node.name) {
      await assertNameFree(node.parentId, body.name, node.id, t);
      const slug = uniqueSlug(slugify(body.name), await repo.siblingSlugs(node.parentId, node.id, t));
      const oldPath = node.path;
      const oldSlug = node.slug;
      await node.update({ name: body.name, slug }, { transaction: t });
      if (slug !== oldSlug) {
        const parentPath = oldPath.includes('.') ? oldPath.slice(0, oldPath.lastIndexOf('.')) : '';
        await repo.rewriteSubtreePaths(oldPath, parentPath ? `${parentPath}.${slug}` : slug, t);
        await node.reload({ transaction: t });
      }
      changes.push('rename');
    }

    // ---- plain fields
    const fields: Partial<Pick<TaxonomyNode, 'description' | 'boards' | 'exams' | 'languages'>> = {};
    if (body.description !== undefined) fields.description = body.description;
    if (body.boards !== undefined) fields.boards = body.boards;
    if (body.exams !== undefined) fields.exams = body.exams;
    if (body.languages !== undefined) fields.languages = body.languages;
    const trChanges = translationChanges(body.translations);
    const trChanged = Object.entries(trChanges).some(([locale, v]) => (before.translations[locale] ?? null) !== v);
    if (trChanged) await repo.setTranslations(node.id, trChanges, t);
    if (Object.keys(fields).length) await node.update(fields, { transaction: t });
    if (Object.keys(fields).length || trChanged) changes.push('edit');

    // ---- grades (chapters only)
    if (body.grades !== undefined) {
      if (node.level !== 'chapter') {
        throw validationFailed('Grades can only be set on chapters (topics and subtopics inherit them)', {
          field: 'grades',
        });
      }
      await node.update({ grades: normalizeGrades(body.grades) }, { transaction: t });
      subjectsToRecompute.push(node.parentId);
      changes.push('grades');
    }

    // ---- reorder
    if (body.sortOrder !== undefined) {
      await placeAmongSiblings(node.parentId, node.id, body.sortOrder, t);
      changes.push('reorder');
    }

    // ---- archive (last, so earlier edits are kept on the archived node)
    if (body.status === 'archived' && node.status !== 'archived') {
      await repo.setSubtreeStatus(node.path, 'archived', t);
      if (node.level === 'chapter') subjectsToRecompute.push(node.parentId);
      changes.push('archive');
    }

    await applyGradeRules(node.path, subjectsToRecompute, t);
    await node.reload({ transaction: t });
    const [after] = await toDtos([node], { t });
    if (changes.length) {
      const action = changes.length === 1 ? `taxonomy.${changes[0]}` : 'taxonomy.update';
      await audit.record(
        ctx,
        action,
        'taxonomy_node',
        node.id,
        before,
        { ...after, changes },
        { transaction: t },
      );
    }
    return after;
  });

  await invalidateTree();
  return updated;
};
