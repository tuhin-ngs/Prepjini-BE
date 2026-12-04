import { Router } from 'express';
import { z } from '../../shared/zod';
import { docRoute, pageOf } from '../../config/openapi';
import { authenticate } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/requirePermission';
import { validate } from '../../middlewares/validate';
import * as c from './controller';
import {
  CreatePaperBody,
  ListPapersQuery,
  PaperDto,
  PaperIdParams,
  PaperItemParams,
  PaperSummaryDto,
  UpdatePaperBody,
} from './schemas';

const TAG = 'Question papers';

// =============================================================== /papers
// Teachers and admins (paper.manage). Papers use PUBLISHED bank questions only; no AI calls.
export const papersRouter = Router();
papersRouter.use(authenticate, requirePermission('paper.manage'));

papersRouter.get('/', validate({ query: ListPapersQuery }), c.list);
docRoute({
  method: 'get',
  path: '/papers',
  tag: TAG,
  errors: [403],
  summary: 'My papers (admins: everyone’s unless mine=true), most recently changed first',
  query: ListPapersQuery,
  response: pageOf(PaperSummaryDto),
});

papersRouter.post('/', validate({ body: CreatePaperBody }), c.create);
docRoute({
  method: 'post',
  path: '/papers',
  tag: TAG,
  successStatus: 201,
  errors: [403, 404, 409],
  summary: 'Create a draft paper and fill its rows with random published questions',
  description: 'Rows the bank cannot fill report shortBy > 0; the teacher can then request questions.',
  body: CreatePaperBody,
  response: PaperDto,
});

papersRouter.get('/:id', validate({ params: PaperIdParams }), c.get);
docRoute({
  method: 'get',
  path: '/papers/:id',
  tag: TAG,
  errors: [403, 404],
  summary: 'Paper with rows, picked questions (incl. answer key) and per-row shortage',
  params: PaperIdParams,
  response: PaperDto,
});

papersRouter.patch('/:id', validate({ params: PaperIdParams, body: UpdatePaperBody }), c.update);
docRoute({
  method: 'patch',
  path: '/papers/:id',
  tag: TAG,
  errors: [403, 404],
  summary: 'Edit details / replace rows (matching rows keep their questions); back to draft and refilled',
  params: PaperIdParams,
  body: UpdatePaperBody,
  response: PaperDto,
});

papersRouter.post('/:id/fill', validate({ params: PaperIdParams }), c.fill);
docRoute({
  method: 'post',
  path: '/papers/:id/fill',
  tag: TAG,
  errors: [403, 404],
  summary: 'Top up short rows from the bank (and drop questions that were retired)',
  params: PaperIdParams,
  response: PaperDto,
});

papersRouter.post('/:id/items/:itemId/replace', validate({ params: PaperItemParams }), c.replace);
docRoute({
  method: 'post',
  path: '/papers/:id/items/:itemId/replace',
  tag: TAG,
  errors: [403, 404, 409],
  summary: 'Swap one question for another random published one from the same row',
  params: PaperItemParams,
  response: PaperDto,
});

papersRouter.post('/:id/ready', validate({ params: PaperIdParams }), c.ready);
docRoute({
  method: 'post',
  path: '/papers/:id/ready',
  tag: TAG,
  errors: [403, 404, 409],
  summary: 'Mark ready (409 with details.rows when any row is still short)',
  params: PaperIdParams,
  response: PaperDto,
});

papersRouter.delete('/:id', validate({ params: PaperIdParams }), c.remove);
docRoute({
  method: 'delete',
  path: '/papers/:id',
  tag: TAG,
  errors: [403, 404],
  summary: 'Delete a paper',
  params: PaperIdParams,
  response: z.object({ id: z.uuid() }),
});
