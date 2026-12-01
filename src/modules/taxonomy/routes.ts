import { Router } from 'express';
import { docRoute } from '../../config/openapi';
import { authenticate } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/requirePermission';
import { validate } from '../../middlewares/validate';
import * as c from './controller';
import {
  CreateNodeBody,
  NodeIdParams,
  SearchQuery,
  SearchResultDto,
  TaxonomyNodeDetailDto,
  TaxonomyNodeDto,
  TreeDto,
  TreeQuery,
  UpdateNodeBody,
} from './schemas';

// =============================================================== /taxonomy
// Reads: any logged-in user (teachers and students use the picker).
// Writes: taxonomy.manage (content admin / super admin) of the platform tenant (checked in service).
export const taxonomyRouter = Router();
taxonomyRouter.use(authenticate);

taxonomyRouter.get('/tree', validate({ query: TreeQuery }), c.getTree);
docRoute({
  method: 'get',
  path: '/taxonomy/tree',
  tag: 'Taxonomy',
  errors: [403],
  summary: 'Syllabus tree (cached), optionally filtered by subject / grade / board / exam',
  description:
    'Flat list ordered parents-first; nest it with parentId. Grade/board/exam filters keep matching ' +
    'nodes plus their ancestors.',
  query: TreeQuery,
  response: TreeDto,
});

taxonomyRouter.get('/search', validate({ query: SearchQuery }), c.search);
docRoute({
  method: 'get',
  path: '/taxonomy/search',
  tag: 'Taxonomy',
  summary: 'Type-ahead search across all levels, with the full path of each hit',
  query: SearchQuery,
  response: SearchResultDto,
});

taxonomyRouter.get('/nodes/:id', validate({ params: NodeIdParams }), c.getNode);
docRoute({
  method: 'get',
  path: '/taxonomy/nodes/:id',
  tag: 'Taxonomy',
  errors: [404],
  summary: 'One node with its breadcrumb (archived nodes: taxonomy managers only)',
  params: NodeIdParams,
  response: TaxonomyNodeDetailDto,
});

taxonomyRouter.post(
  '/nodes',
  requirePermission('taxonomy.manage'),
  validate({ body: CreateNodeBody }),
  c.createNode,
);
docRoute({
  method: 'post',
  path: '/taxonomy/nodes',
  tag: 'Taxonomy',
  successStatus: 201,
  errors: [403, 404, 409],
  summary: 'Create a node one level below its parent (parentId null = subject)',
  description: 'grades are required on chapters and rejected on other levels.',
  body: CreateNodeBody,
  response: TaxonomyNodeDto,
});

taxonomyRouter.patch(
  '/nodes/:id',
  requirePermission('taxonomy.manage'),
  validate({ params: NodeIdParams, body: UpdateNodeBody }),
  c.updateNode,
);
docRoute({
  method: 'patch',
  path: '/taxonomy/nodes/:id',
  tag: 'Taxonomy',
  errors: [403, 404, 409],
  summary: 'Rename, edit tags/grades, reorder, move, archive or restore a node',
  description:
    "Rename and move rewrite the path of the whole subtree. Changing a chapter's grades copies them " +
    "to its topics/subtopics and recomputes the subject's grades.",
  params: NodeIdParams,
  body: UpdateNodeBody,
  response: TaxonomyNodeDto,
});
