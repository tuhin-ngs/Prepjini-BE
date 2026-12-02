// HTTP layer for /taxonomy: read req, call service, send envelope. No logic here.
import type { Request, Response } from 'express';
import { ctxFromReq } from '../../shared/ctx';
import { forbidden } from '../../shared/errors';
import { can } from '../../shared/permissions';
import { sendSuccess } from '../../shared/response';
import type { SearchQuery, TreeQuery } from './schemas';
import * as service from './service';

const canManage = (req: Request) => !!req.user && can(req.user.role, 'taxonomy.manage');

export const getTree = async (req: Request, res: Response) => {
  const query = req.query as unknown as TreeQuery;
  if (query.includeArchived && !canManage(req))
    throw forbidden('Only taxonomy managers can see archived nodes');
  return sendSuccess(res, 200, 'Taxonomy tree', await service.getTree(query));
};

export const search = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Taxonomy search', await service.search(req.query as unknown as SearchQuery));

export const getNode = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Taxonomy node', await service.getNode(String(req.params.id), canManage(req)));

export const createNode = async (req: Request, res: Response) =>
  sendSuccess(res, 201, 'Taxonomy node created', await service.createNode(ctxFromReq(req), req.body));

export const updateNode = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'Taxonomy node updated',
    await service.updateNode(ctxFromReq(req), String(req.params.id), req.body),
  );
