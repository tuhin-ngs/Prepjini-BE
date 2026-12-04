// HTTP layer for /question-requests: read req, call service, send envelope. No logic here.
import type { Request, Response } from 'express';
import { ctxFromReq } from '../../shared/ctx';
import { sendSuccess } from '../../shared/response';
import type { ListRequestsQuery } from './schemas';
import * as service from './service';

const id = (req: Request) => String(req.params.id);

export const create = async (req: Request, res: Response) =>
  sendSuccess(res, 201, 'Request sent', await service.createRequest(ctxFromReq(req), req.body));

export const list = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'Question requests',
    await service.listRequests(ctxFromReq(req), req.query as unknown as ListRequestsQuery),
  );

export const get = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Question request', await service.getRequest(ctxFromReq(req), id(req)));

export const reject = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Request rejected', await service.rejectRequest(ctxFromReq(req), id(req), req.body));
