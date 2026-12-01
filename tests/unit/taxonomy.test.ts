import { describe, expect, it } from 'vitest';
import { slugify, uniqueSlug } from '../../src/modules/taxonomy/slug';
import {
  breadcrumbOf,
  filterTree,
  orderTree,
  pathLabelOf,
  type TreeNodeLike,
} from '../../src/modules/taxonomy/tree';

describe('slugify / uniqueSlug', () => {
  it('reduces a name to an ltree label', () => {
    expect(slugify('Heights and distances')).toBe('heights_and_distances');
    expect(slugify('  C++ & Data-Structures!! ')).toBe('c_data_structures');
    expect(slugify('Résumé writing')).toBe('resume_writing');
  });

  it('gives Devanagari-only names a random but valid label', () => {
    const s = slugify('स्वर संधि');
    expect(s).toMatch(/^n_[0-9a-f]{8}$/);
  });

  it('caps the length', () => {
    expect(slugify('a'.repeat(200)).length).toBeLessThanOrEqual(60);
  });

  it('picks the first free suffix among siblings', () => {
    expect(uniqueSlug('algebra', new Set())).toBe('algebra');
    expect(uniqueSlug('algebra', new Set(['algebra', 'algebra_2']))).toBe('algebra_3');
  });
});

// maths (subject)
//   ├─ trig (chapter, [10])  ── heights (topic) ── elevation (subtopic)
//   └─ algebra (chapter, [8,9])
// english (subject) ── grammar (chapter, [6,7]) [board ICSE]
const n = (
  id: string,
  parentId: string | null,
  level: string,
  path: string,
  sortOrder: number,
  grades: number[],
  boards: string[] = ['CBSE'],
): TreeNodeLike => ({ id, parentId, level, name: id, path, sortOrder, grades, boards, exams: [] });

const NODES: TreeNodeLike[] = [
  n('elevation', 'heights', 'subtopic', 'maths.trig.heights.elevation', 0, [10]),
  n('english', null, 'subject', 'english', 1, [6, 7]),
  n('algebra', 'maths', 'chapter', 'maths.algebra', 0, [8, 9]),
  n('maths', null, 'subject', 'maths', 0, [8, 9, 10]),
  n('heights', 'trig', 'topic', 'maths.trig.heights', 0, [10]),
  n('grammar', 'english', 'chapter', 'english.grammar', 0, [6, 7], ['ICSE']),
  n('trig', 'maths', 'chapter', 'maths.trig', 1, [10]),
];
const ids = (list: TreeNodeLike[]) => list.map((x) => x.id);

describe('tree helpers', () => {
  it('orders parents before children, siblings by sortOrder', () => {
    expect(ids(orderTree(NODES))).toEqual([
      'maths',
      'algebra',
      'trig',
      'heights',
      'elevation',
      'english',
      'grammar',
    ]);
  });

  it('filters by subject', () => {
    const maths = NODES.find((x) => x.id === 'maths')!;
    expect(ids(orderTree(filterTree(NODES, { subject: maths.id })))).toEqual([
      'maths',
      'algebra',
      'trig',
      'heights',
      'elevation',
    ]);
    expect(filterTree(NODES, { subject: 'nope' })).toEqual([]);
  });

  it('filters by grade, keeping ancestors of matches', () => {
    expect(ids(orderTree(filterTree(NODES, { grade: 10 })))).toEqual([
      'maths',
      'trig',
      'heights',
      'elevation',
    ]);
    expect(ids(orderTree(filterTree(NODES, { grade: 8 })))).toEqual(['maths', 'algebra']);
    expect(filterTree(NODES, { grade: 12 })).toEqual([]);
  });

  it('combines filters with AND', () => {
    expect(ids(orderTree(filterTree(NODES, { grade: 6, board: 'ICSE' })))).toEqual(['english', 'grammar']);
    expect(filterTree(NODES, { grade: 10, board: 'ICSE' })).toEqual([]);
  });

  it('builds breadcrumbs and the path label', () => {
    const byId = new Map(NODES.map((x) => [x.id, x]));
    const crumbs = breadcrumbOf(byId.get('elevation')!, byId);
    expect(crumbs.map((c) => c.id)).toEqual(['maths', 'trig', 'heights', 'elevation']);
    expect(pathLabelOf(crumbs)).toBe('maths › trig › heights › elevation');
  });
});
