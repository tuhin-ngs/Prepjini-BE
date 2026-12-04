/**
 * Pure helpers for the cached tree: ordering, filtering and breadcrumbs.
 * The tree is returned FLAT (parents before children, siblings by sortOrder then name);
 * the FE nests it using parentId.
 */
export interface TreeNodeLike {
  id: string;
  parentId: string | null;
  level: string;
  name: string;
  path: string;
  sortOrder: number;
  grades: number[];
  boards: string[];
  exams: string[];
}

/** GET /taxonomy/tree filters (all optional). */
export interface TreeFilters {
  subject?: string; // subject node id
  grade?: number;
  board?: string;
  exam?: string;
}

/** Depth-first order: each parent, then its children by (sortOrder, name). */
export const orderTree = <T extends TreeNodeLike>(nodes: readonly T[]): T[] => {
  const ids = new Set(nodes.map((n) => n.id));
  const children = new Map<string | null, T[]>();
  for (const n of nodes) {
    // a node whose parent is not in the list is treated as a root (e.g. filtered views)
    const key = n.parentId && ids.has(n.parentId) ? n.parentId : null;
    (children.get(key) ?? children.set(key, []).get(key)!).push(n);
  }
  for (const list of children.values()) {
    list.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  }
  const out: T[] = [];
  const walk = (parentId: string | null) => {
    for (const n of children.get(parentId) ?? []) {
      out.push(n);
      walk(n.id);
    }
  };
  walk(null);
  return out;
};

/**
 * Apply tree filters.
 * - subject: only that subject's subtree.
 * - grade / board / exam: keep nodes whose own tags match ALL given filters, plus their
 *   ancestors (so the result is still a connected tree).
 */
export const filterTree = <T extends TreeNodeLike>(nodes: readonly T[], f: TreeFilters): T[] => {
  let scoped = [...nodes];
  if (f.subject) {
    const subject = nodes.find((n) => n.id === f.subject);
    if (!subject) return [];
    scoped = scoped.filter((n) => n.path === subject.path || n.path.startsWith(`${subject.path}.`));
  }
  if (f.grade === undefined && !f.board && !f.exam) return scoped;

  const matches = (n: T) =>
    (f.grade === undefined || n.grades.includes(f.grade)) &&
    (!f.board || n.boards.includes(f.board)) &&
    (!f.exam || n.exams.includes(f.exam));

  const byId = new Map(scoped.map((n) => [n.id, n]));
  const keep = new Set<string>();
  for (const n of scoped) {
    if (!matches(n)) continue;
    for (let cur: T | undefined = n; cur && !keep.has(cur.id); cur = byId.get(cur.parentId ?? '')) {
      keep.add(cur.id);
    }
  }
  return scoped.filter((n) => keep.has(n.id));
};

/** One step of a breadcrumb (subject → … → node). */
export interface Crumb {
  id: string;
  name: string;
  translations: Record<string, string>;
  level: string;
}

/** Root-to-node list of names, e.g. Maths › Trigonometry › Heights and distances. */
export const breadcrumbOf = <T extends TreeNodeLike & { translations?: Record<string, string> }>(
  node: T,
  byId: ReadonlyMap<string, T>,
): Crumb[] => {
  const crumbs: Crumb[] = [];
  for (let cur: T | undefined = node; cur; cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
    crumbs.unshift({ id: cur.id, name: cur.name, translations: cur.translations ?? {}, level: cur.level });
  }
  return crumbs;
};

/** Separator in path labels: "Maths › Trigonometry". */
export const PATH_SEPARATOR = ' › ';
export const pathLabelOf = (crumbs: readonly Pick<Crumb, 'name'>[]) => crumbs.map((c) => c.name).join(PATH_SEPARATOR);
