// HTTP layer for /papers: read req, call service, send envelope. No logic here.
import type { Request, Response } from 'express';
import { ctxFromReq } from '../../shared/ctx';
import { sendSuccess } from '../../shared/response';
import type { ListPapersQuery } from './schemas';
import * as service from './service';

const id = (req: Request) => String(req.params.id);

export const list = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'Papers',
    await service.listPapers(ctxFromReq(req), req.query as unknown as ListPapersQuery),
  );

export const get = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Paper', await service.getPaper(ctxFromReq(req), id(req)));

export const create = async (req: Request, res: Response) =>
  sendSuccess(res, 201, 'Paper created', await service.createPaper(ctxFromReq(req), req.body));

export const update = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Paper updated', await service.updatePaper(ctxFromReq(req), id(req), req.body));

export const fill = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Paper filled', await service.refillPaper(ctxFromReq(req), id(req)));

export const replace = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'Question replaced',
    await service.replaceItem(ctxFromReq(req), id(req), String(req.params.itemId)),
  );

export const ready = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Paper ready', await service.markReady(ctxFromReq(req), id(req)));

export const remove = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Paper deleted', await service.deletePaper(ctxFromReq(req), id(req)));
