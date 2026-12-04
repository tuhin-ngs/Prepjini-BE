import { Op, QueryTypes, type CreationAttributes, type Transaction } from 'sequelize';
import { sequelize } from '../../config/db.config';
import type { TaxonomyLevel, TaxonomyStatus } from '../../shared/enums';
import { TaxonomyNode } from './models/taxonomyNode.model';
import { TaxonomyNodeTranslation } from './models/taxonomyNodeTranslation.model';

/**
 * Taxonomy repository.
 *
 * Exception to the "every repo function takes ctx" rule: the syllabus is ONE platform-wide tree
 * shared by all tenants (spec §5.2 has no tenant_id on taxonomy_nodes). Who may write is
 * checked in the service (taxonomy.manage + platform tenant).
 *
 * Subtree operations use the ltree `path`: `path <@ X` = X and everything under it,
 * `path @> X` = X and all its ancestors.
 */

export const findById = (id: string, t?: Transaction) => TaxonomyNode.findByPk(id, { transaction: t });

/** Row-locks the node for the rest of the transaction (concurrent edits of one node queue up). */
export const findByIdForUpdate = (id: string, t: Transaction) =>
  TaxonomyNode.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });

/** All nodes with this status (the cached tree uses 'active'). */
export const listByStatus = (status: TaxonomyStatus) => TaxonomyNode.findAll({ where: { status } });

/** Every node incl. archived (admin "includeArchived" view). */
export const listAll = () => TaxonomyNode.findAll();

/** The node and all its ancestors, root first. */
export const findAncestorsOrSelf = (path: string, t?: Transaction) =>
  TaxonomyNode.findAll({
    where: sequelize.literal(`path @> ${sequelize.escape(path)}::ltree`),
    order: [[sequelize.literal('nlevel(path)'), 'ASC']],
    transaction: t,
  });

/** The ancestor-or-self of `path` at `level` (e.g. the chapter above a subtopic). */
export const findAncestorAtLevel = (path: string, level: TaxonomyLevel, t?: Transaction) =>
  TaxonomyNode.findOne({
    where: { [Op.and]: [{ level }, sequelize.literal(`path @> ${sequelize.escape(path)}::ltree`)] },
    transaction: t,
  });

/** Ids of the subtopics at or under a node (any status). */
export const findSubtopicIdsUnder = async (nodeId: string): Promise<string[]> => {
  const rows = await sequelize.query<{ id: string }>(
    `SELECT d.id FROM taxonomy_nodes d
       JOIN taxonomy_nodes n ON n.id = :nodeId
      WHERE d.path <@ n.path AND d.level = 'subtopic'`,
    { replacements: { nodeId }, type: QueryTypes.SELECT },
  );
  return rows.map((r) => r.id);
};

/** Insert a node (the service has already computed level, slug, path and grades). */
export const createNode = (data: CreationAttributes<TaxonomyNode>, t: Transaction) =>
  TaxonomyNode.create(data, { transaction: t });

/** Direct children of a node (parentId null = the subjects). */
export const findChildren = (parentId: string | null, t?: Transaction) =>
  TaxonomyNode.findAll({ where: { parentId }, transaction: t });

/** Is `name` already used by a non-archived sibling (case-insensitive)? */
export const siblingNameTaken = async (
  parentId: string | null,
  name: string,
  excludeId: string | null,
  t?: Transaction,
): Promise<boolean> => {
  const row = await TaxonomyNode.findOne({
    where: {
      [Op.and]: [
        { parentId },
        { status: { [Op.ne]: 'archived' } },
        sequelize.where(sequelize.fn('lower', sequelize.col('name')), name.toLowerCase()),
        ...(excludeId ? [{ id: { [Op.ne]: excludeId } }] : []),
      ],
    },
    attributes: ['id'],
    transaction: t,
  });
  return row !== null;
};

/** Slugs used by siblings in any status (the unique index on (parent, slug) covers archived rows too). */
export const siblingSlugs = async (
  parentId: string | null,
  excludeId: string | null,
  t?: Transaction,
): Promise<Set<string>> => {
  const rows = await TaxonomyNode.findAll({
    where: { parentId, ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}) },
    attributes: ['slug'],
    transaction: t,
  });
  return new Set(rows.map((r) => r.slug));
};

/** Rewrite the path of a node and every descendant after a rename or move. */
export const rewriteSubtreePaths = async (oldPath: string, newPath: string, t: Transaction) => {
  await sequelize.query(
    `UPDATE taxonomy_nodes
        SET path = CASE WHEN path = CAST(:oldPath AS ltree) THEN CAST(:newPath AS ltree)
                        ELSE CAST(:newPath AS ltree) || subpath(path, nlevel(CAST(:oldPath AS ltree))) END,
            updated_at = now()
      WHERE path <@ CAST(:oldPath AS ltree)`,
    { replacements: { oldPath, newPath }, transaction: t },
  );
};

/** Archive or restore a node and its whole subtree. Proposed nodes are left alone. */
export const setSubtreeStatus = async (path: string, status: 'active' | 'archived', t: Transaction) => {
  const from = status === 'archived' ? 'active' : 'archived';
  await sequelize.query(
    `UPDATE taxonomy_nodes SET status = :status, updated_at = now()
      WHERE path <@ CAST(:path AS ltree) AND status = :from`,
    { replacements: { path, status, from }, transaction: t },
  );
};

/** Grade rule: every node under a chapter carries exactly the chapter's grades. */
export const copyChapterGradesDown = async (chapterId: string, t: Transaction) => {
  await sequelize.query(
    `UPDATE taxonomy_nodes d
        SET grades = c.grades, updated_at = now()
       FROM taxonomy_nodes c
      WHERE c.id = :chapterId AND d.path <@ c.path AND d.id <> c.id AND d.grades IS DISTINCT FROM c.grades`,
    { replacements: { chapterId }, transaction: t },
  );
};

/** Grade rule: a subject's grades are the sorted union of its ACTIVE chapters' grades. */
export const recomputeSubjectGrades = async (subjectId: string, t: Transaction) => {
  await sequelize.query(
    `UPDATE taxonomy_nodes s
        SET grades = u.grades, updated_at = now()
       FROM (SELECT CAST(COALESCE(array_agg(DISTINCT g ORDER BY g), '{}') AS smallint[]) AS grades
               FROM taxonomy_nodes c, unnest(c.grades) AS g
              WHERE c.parent_id = :subjectId AND c.level = 'chapter' AND c.status = 'active') u
      WHERE s.id = :subjectId AND s.grades IS DISTINCT FROM u.grades`,
    { replacements: { subjectId }, transaction: t },
  );
};

/** Set sortOrder = position for each id, only where it changed. */
export const setSortOrders = async (orderedIds: readonly string[], t: Transaction) => {
  if (!orderedIds.length) return;
  // :ids expands to 'id1','id2',...; WITH ORDINALITY numbers them from 1
  await sequelize.query(
    `UPDATE taxonomy_nodes n SET sort_order = CAST(v.ord - 1 AS int), updated_at = now()
       FROM unnest(CAST(ARRAY[:ids] AS uuid[])) WITH ORDINALITY AS v(id, ord)
      WHERE n.id = v.id AND n.sort_order <> (v.ord - 1)`,
    { replacements: { ids: [...orderedIds] }, transaction: t },
  );
};

/** Trigram + substring search over active nodes; returns ids, best match first. */
export const searchIds = async (q: string, level: TaxonomyLevel | undefined, limit: number) => {
  const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const rows = await sequelize.query<{ id: string }>(
    `SELECT id FROM taxonomy_nodes
      WHERE status = 'active'
        AND (name ILIKE :like OR name % :q
             OR EXISTS (SELECT 1 FROM taxonomy_node_translations tr
                         WHERE tr.node_id = taxonomy_nodes.id AND tr.name ILIKE :like))
        ${level ? 'AND level = :level' : ''}
      ORDER BY (lower(name) = lower(:q)) DESC, similarity(name, :q) DESC, nlevel(path), name
      LIMIT :limit`,
    { replacements: { q, like, level: level ?? null, limit }, type: QueryTypes.SELECT },
  );
  return rows.map((r) => r.id);
};

// ---------------------------------------------------------------- translations
export type TranslationMap = Map<string, Record<string, string>>;

/** Translated names grouped by node id. Without `nodeIds`, the whole (small) table is loaded. */
export const findTranslations = async (nodeIds?: readonly string[], t?: Transaction): Promise<TranslationMap> => {
  if (nodeIds && !nodeIds.length) return new Map();
  const rows = await TaxonomyNodeTranslation.findAll({
    where: nodeIds ? { nodeId: [...nodeIds] } : {},
    attributes: ['nodeId', 'locale', 'name'],
    transaction: t,
  });
  const out: TranslationMap = new Map();
  for (const r of rows) (out.get(r.nodeId) ?? out.set(r.nodeId, {}).get(r.nodeId)!)[r.locale] = r.name;
  return out;
};

/** Set (upsert) or remove (null) the translated name of a node per locale. */
export const setTranslations = async (
  nodeId: string,
  changes: Readonly<Record<string, string | null>>,
  t: Transaction,
) => {
  for (const [locale, name] of Object.entries(changes)) {
    if (name === null) {
      await TaxonomyNodeTranslation.destroy({ where: { nodeId, locale }, transaction: t });
      continue;
    }
    await sequelize.query(
      `INSERT INTO taxonomy_node_translations (id, node_id, locale, name)
       VALUES (pj_uuidv7(), :nodeId, :locale, :name)
       ON CONFLICT (node_id, locale) DO UPDATE SET name = EXCLUDED.name, updated_at = now()
        WHERE taxonomy_node_translations.name IS DISTINCT FROM EXCLUDED.name`,
      { replacements: { nodeId, locale, name }, transaction: t },
    );
  }
};
