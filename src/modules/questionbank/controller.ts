// HTTP layer for /questions, /review-queue, /buckets: read req, call service, send envelope. No logic here.
import type { Request, Response } from 'express';
import { ctxFromReq } from '../../shared/ctx';
import { sendSuccess } from '../../shared/response';
import type { ListQuestionsQuery, ReviewQueueQuery } from './schemas';
import * as service from './service';

const id = (req: Request) => String(req.params.id);

export const list = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'Questions',
    await service.listQuestions(ctxFromReq(req), req.query as unknown as ListQuestionsQuery),
  );

export const get = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Question', await service.getQuestion(ctxFromReq(req), id(req)));

export const history = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Question history', await service.getHistory(ctxFromReq(req), id(req)));

export const create = async (req: Request, res: Response) =>
  sendSuccess(res, 201, 'Question created', await service.createQuestion(ctxFromReq(req), req.body));

export const update = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Question updated', await service.updateQuestion(ctxFromReq(req), id(req), req.body));

export const review = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Review recorded', await service.reviewQuestion(ctxFromReq(req), id(req), req.body));

export const bulkReview = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Bulk review done', await service.bulkApprove(ctxFromReq(req), req.body));

export const report = async (req: Request, res: Response) =>
  sendSuccess(res, 201, 'Report submitted', await service.createReport(ctxFromReq(req), id(req), req.body));

export const resolveReport = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Report updated', await service.resolveReport(ctxFromReq(req), id(req), req.body));

export const reviewQueue = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'Review queue',
    await service.reviewQueue(ctxFromReq(req), req.query as unknown as ReviewQueueQuery),
  );

export const bucketHealth = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'Bucket health',
    await service.bucketHealth(ctxFromReq(req), String(req.params.subtopicId)),
  );
