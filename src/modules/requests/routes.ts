import { Router, type NextFunction, type Request, type Response } from 'express';
import { docRoute, pageOf } from '../../config/openapi';
import { authenticate } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/requirePermission';
import { validate } from '../../middlewares/validate';
import { forbidden } from '../../shared/errors';
import { can } from '../../shared/permissions';
import * as c from './controller';
import {
  CreateRequestBody,
  ListRequestsQuery,
  QuestionRequestDto,
  RejectRequestBody,
  RequestIdParams,
} from './schemas';

const TAG = 'Question requests';

/** Teachers (request.create) or admins (request.manage); the service filters what each sees. */
const requesterOrAdmin = (req: Request, _res: Response, next: NextFunction) => {
  const role = req.user!.role;
  if (!can(role, 'request.create') && !can(role, 'request.manage')) throw forbidden();
  next();
};

// =============================================================== /question-requests
export const questionRequestsRouter = Router();
questionRequestsRouter.use(authenticate);

questionRequestsRouter.post(
  '/',
  requirePermission('request.create'),
  validate({ body: CreateRequestBody }),
  c.create,
);
docRoute({
  method: 'post',
  path: '/question-requests',
  tag: TAG,
  successStatus: 201,
  errors: [403, 404, 409],
  summary: 'Teacher: ask the admins for more questions in one bucket (admins are emailed)',
  description: '409 when the teacher already has an open request for the same bucket (details.requestId).',
  body: CreateRequestBody,
  response: QuestionRequestDto,
});

questionRequestsRouter.get('/', requesterOrAdmin, validate({ query: ListRequestsQuery }), c.list);
docRoute({
  method: 'get',
  path: '/question-requests',
  tag: TAG,
  errors: [403],
  summary: 'Admins: all requests (or mine=true); teachers: their own. Newest first.',
  query: ListRequestsQuery,
  response: pageOf(QuestionRequestDto),
});

questionRequestsRouter.get('/:id', requesterOrAdmin, validate({ params: RequestIdParams }), c.get);
docRoute({
  method: 'get',
  path: '/question-requests/:id',
  tag: TAG,
  errors: [403, 404],
  summary: 'One request (owner or admin)',
  params: RequestIdParams,
  response: QuestionRequestDto,
});

questionRequestsRouter.post(
  '/:id/reject',
  requirePermission('request.manage'),
  validate({ params: RequestIdParams, body: RejectRequestBody }),
  c.reject,
);
docRoute({
  method: 'post',
  path: '/question-requests/:id/reject',
  tag: TAG,
  errors: [403, 404, 409],
  summary: 'Admin: reject a pending request with a note (the teacher is emailed)',
  description:
    'To fulfil a request, start POST /generation/jobs with kind "exact" and requestId; the request ' +
    'moves to generating, then fulfilled / partially_fulfilled when the job ends.',
  params: RequestIdParams,
  body: RejectRequestBody,
  response: QuestionRequestDto,
});
