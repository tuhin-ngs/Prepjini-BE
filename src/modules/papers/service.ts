import { Op, type WhereOptions } from 'sequelize';
import { sequelize } from '../../config/db.config';
import type { Ctx } from '../../shared/ctx';
import { conflict, notFound, validationFailed } from '../../shared/errors';
import { decodeCursor, toPage, type Page } from '../../shared/pagination';
import { can } from '../../shared/permissions';
import { audit } from '../admin/audit.service';
import * as identity from '../identity/service';
import * as questionbank from '../questionbank/service';
import * as requests from '../requests/service';
import * as taxonomy from '../taxonomy/service';
import { QuestionPaper, QuestionPaperItem, QuestionPaperRow } from './models/paper.model';
import type { CreatePaperBody, ListPapersQuery, PaperDto, PaperSummaryDto, UpdatePaperBody } from './schemas';

/**
 * Question papers (teachers and admins). A paper is a list of rows (bucket + count); each row is
 * filled with random PUBLISHED questions the author's school may use (shared bank + own). No AI
 * is ever called here: when a row is short, a teacher raises a question request
 * (requests module) and an admin generates; "Fill" then tops the row up.
 */

type RowInput = CreatePaperBody['rows'][number];

/** Admins see and edit every paper; everyone else only their own. */
const isAdmin = (ctx: Ctx) => can(ctx.role, 'request.manage');

const loadPaper = async (ctx: Ctx, id: string) => {
  const p = await QuestionPaper.findByPk(id);
  if (!p || (!isAdmin(ctx) && p.createdBy !== ctx.userId)) throw notFound('Paper not found');
  return p;
};

/** Every row must point at an active subtopic offered in the row's language. */
const assertRows = async (rows: RowInput[]) => {
  for (const [i, r] of rows.entries()) {
    const sub = await taxonomy.assertActiveSubtopic(r.subtopicId);
    if (!sub.languages.includes(r.language)) {
      throw validationFailed('This subtopic is not offered in that language', [
        { path: `rows.${i}.language`, message: 'Not offered' },
      ]);
    }
  }
};

/**
 * Bring every row of the paper to its count:
 * 1. drop items whose question is no longer published / usable (retired, superseded…);
 * 2. trim rows that have too many (count lowered);
 * 3. top up with random published questions not already in the paper.
 * Positions are renumbered per row. Returns the total shortfall.
 */
const fillPaper = async (paper: QuestionPaper): Promise<number> => {
  let short = 0;
  await sequelize.transaction(async (t) => {
    const rows = await QuestionPaperRow.findAll({
      where: { paperId: paper.id },
      order: [['position', 'ASC']],
      transaction: t,
    });
    const items = await QuestionPaperItem.findAll({
      where: { paperId: paper.id },
      order: [['position', 'ASC']],
      transaction: t,
    });
    const live = await questionbank.stillPublished(
      items.map((i) => i.questionId),
      paper.tenantId,
    );
    const gone = items.filter((i) => !live.has(i.questionId));
    if (gone.length) {
      await QuestionPaperItem.destroy({ where: { id: gone.map((i) => i.id) }, transaction: t });
    }
    const kept = items.filter((i) => live.has(i.questionId));
    const used = new Set(kept.map((i) => i.questionId));

    for (const row of rows) {
      let mine = kept.filter((i) => i.rowId === row.id);
      if (mine.length > row.count) {
        const extra = mine.slice(row.count);
        await QuestionPaperItem.destroy({ where: { id: extra.map((i) => i.id) }, transaction: t });
        for (const e of extra) used.delete(e.questionId);
        mine = mine.slice(0, row.count);
      }
      const missing = row.count - mine.length;
      const picked = await questionbank.pickForPaper(
        { subtopicId: row.subtopicId, language: row.language, difficulty: row.difficulty },
        paper.tenantId,
        [...used],
        missing,
      );
      for (const q of picked) used.add(q);
      short += missing - picked.length;
      // renumber kept ones, then append the new picks
      for (const [pos, it] of mine.entries()) {
        if (it.position !== pos) await it.update({ position: pos }, { transaction: t });
      }
      if (picked.length) {
        await QuestionPaperItem.bulkCreate(
          picked.map((questionId, k) => ({
            paperId: paper.id,
            rowId: row.id,
            questionId,
            position: mine.length + k,
          })),
          { transaction: t },
        );
      }
    }
    if (short > 0 && paper.status === 'ready') await paper.update({ status: 'draft' }, { transaction: t });
    await paper.update({ updatedAt: new Date() }, { transaction: t });
  });
  // after update() the instance may hold the column's now() literal instead of Dates: re-read
  await paper.reload();
  return short;
};

// ---------------------------------------------------------------- DTOs
const subtopicPaths = async (ids: string[]) => {
  const out = new Map<string, string>();
  for (const id of new Set(ids)) {
    try {
      out.set(id, (await taxonomy.getSubtopicContext(id)).pathLabel);
    } catch {
      out.set(id, '(removed subtopic)');
    }
  }
  return out;
};

const toSummaries = async (papers: QuestionPaper[]): Promise<PaperSummaryDto[]> => {
  const ids = papers.map((p) => p.id);
  const [rows, itemCounts, names] = await Promise.all([
    ids.length ? QuestionPaperRow.findAll({ where: { paperId: ids } }) : Promise.resolve([]),
    ids.length
      ? (QuestionPaperItem.count({ where: { paperId: ids }, group: ['rowId'] }) as unknown as Promise<
          { rowId: string; count: number }[]
        >)
      : Promise.resolve([]),
    identity.getUserNames(papers.map((p) => p.createdBy)),
  ]);
  const have = new Map(itemCounts.map((c) => [c.rowId, Number(c.count)]));
  return papers.map((p) => {
    const mine = rows.filter((r) => r.paperId === p.id);
    return {
      id: p.id,
      title: p.title,
      grade: p.grade ?? null,
      durationMin: p.durationMin ?? null,
      marksCorrect: Number(p.marksCorrect),
      marksWrong: Number(p.marksWrong),
      status: p.status,
      createdBy: p.createdBy,
      createdByName: names.get(p.createdBy) ?? null,
      questionCount: mine.reduce((n, r) => n + r.count, 0),
      shortBy: mine.reduce((n, r) => n + Math.max(0, r.count - (have.get(r.id) ?? 0)), 0),
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
    };
  });
};

const toPaperDto = async (ctx: Ctx, paper: QuestionPaper): Promise<PaperDto> => {
  const [summary] = await toSummaries([paper]);
  const rows = await QuestionPaperRow.findAll({ where: { paperId: paper.id }, order: [['position', 'ASC']] });
  const items = await QuestionPaperItem.findAll({
    where: { paperId: paper.id },
    order: [['position', 'ASC']],
  });
  const [questions, paths, openRequests] = await Promise.all([
    questionbank.summariesByIds(items.map((i) => i.questionId)),
    subtopicPaths(rows.map((r) => r.subtopicId)),
    requests.openRequestsFor(
      ctx.userId,
      rows.map((r) => r.subtopicId),
    ),
  ]);
  const byId = new Map(questions.map((q) => [q.id, q]));
  return {
    ...summary!,
    rows: rows.map((r) => {
      const mine = items.filter((i) => i.rowId === r.id && byId.has(i.questionId));
      const req = openRequests.find(
        (o) => o.subtopicId === r.subtopicId && o.language === r.language && o.difficulty === r.difficulty,
      );
      return {
        id: r.id,
        subtopicId: r.subtopicId,
        subtopicPath: paths.get(r.subtopicId) ?? '',
        language: r.language,
        difficulty: r.difficulty,
        count: r.count,
        have: mine.length,
        shortBy: Math.max(0, r.count - mine.length),
        openRequestId: req?.id ?? null,
        items: mine.map((i) => ({ itemId: i.id, position: i.position, question: byId.get(i.questionId)! })),
      };
    }),
  };
};

// ---------------------------------------------------------------- endpoints
/** POST /papers: create a draft with its rows and fill it from the bank straight away. */
export const createPaper = async (ctx: Ctx, body: CreatePaperBody): Promise<PaperDto> => {
  await assertRows(body.rows);
  const paper = await sequelize.transaction(async (t) => {
    const p = await QuestionPaper.create(
      {
        tenantId: ctx.tenantId,
        createdBy: ctx.userId,
        title: body.title,
        grade: body.grade ?? null,
        durationMin: body.durationMin ?? null,
        marksCorrect: body.marksCorrect ?? 1,
        marksWrong: body.marksWrong ?? 0,
      },
      { transaction: t },
    );
    await QuestionPaperRow.bulkCreate(
      body.rows.map((r, position) => ({ ...r, paperId: p.id, position })),
      { transaction: t },
    );
    return p;
  });
  await fillPaper(paper);
  await audit.record(ctx, 'paper.create', 'question_paper', paper.id, null, { title: paper.title });
  return toPaperDto(ctx, paper);
};

/**
 * PATCH /papers/:id: details and/or rows. `rows` replaces the list: a new row that matches an old
 * one (same subtopic + language + difficulty) keeps that row's questions; others are new.
 * Any change sends the paper back to draft, then it is refilled.
 */
export const updatePaper = async (ctx: Ctx, id: string, body: UpdatePaperBody): Promise<PaperDto> => {
  const paper = await loadPaper(ctx, id);
  if (body.rows) await assertRows(body.rows);
  await sequelize.transaction(async (t) => {
    await paper.update(
      {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.grade !== undefined ? { grade: body.grade } : {}),
        ...(body.durationMin !== undefined ? { durationMin: body.durationMin } : {}),
        ...(body.marksCorrect !== undefined ? { marksCorrect: body.marksCorrect } : {}),
        ...(body.marksWrong !== undefined ? { marksWrong: body.marksWrong } : {}),
        status: 'draft',
      },
      { transaction: t },
    );
    if (!body.rows) return;
    const old = await QuestionPaperRow.findAll({ where: { paperId: paper.id }, transaction: t });
    const free = [...old];
    for (const [position, r] of body.rows.entries()) {
      const i = free.findIndex(
        (o) => o.subtopicId === r.subtopicId && o.language === r.language && o.difficulty === r.difficulty,
      );
      if (i >= 0) {
        const [match] = free.splice(i, 1);
        await match!.update({ count: r.count, position }, { transaction: t });
      } else {
        await QuestionPaperRow.create({ ...r, paperId: paper.id, position }, { transaction: t });
      }
    }
    if (free.length) {
      const gone = free.map((o) => o.id);
      await QuestionPaperItem.destroy({ where: { rowId: gone }, transaction: t });
      await QuestionPaperRow.destroy({ where: { id: gone }, transaction: t });
    }
  });
  await fillPaper(paper);
  await audit.record(ctx, 'paper.update', 'question_paper', paper.id, null, {
    rows: body.rows?.length ?? null,
  });
  return toPaperDto(ctx, paper);
};

/** POST /papers/:id/fill: top up short rows (e.g. after an admin generated questions). */
export const refillPaper = async (ctx: Ctx, id: string): Promise<PaperDto> => {
  const paper = await loadPaper(ctx, id);
  await fillPaper(paper);
  return toPaperDto(ctx, paper);
};

/** POST /papers/:id/items/:itemId/replace: swap one question for another random one from its bucket. */
export const replaceItem = async (ctx: Ctx, id: string, itemId: string): Promise<PaperDto> => {
  const paper = await loadPaper(ctx, id);
  const item = await QuestionPaperItem.findOne({ where: { id: itemId, paperId: paper.id } });
  if (!item) throw notFound('Question not found in this paper');
  const row = await QuestionPaperRow.findByPk(item.rowId);
  if (!row) throw notFound('Row not found');
  const used = (
    await QuestionPaperItem.findAll({ where: { paperId: paper.id }, attributes: ['questionId'] })
  ).map((i) => i.questionId);
  const [next] = await questionbank.pickForPaper(
    { subtopicId: row.subtopicId, language: row.language, difficulty: row.difficulty },
    paper.tenantId,
    used,
    1,
  );
  if (!next) throw conflict('No other published question is available for this row');
  await item.update({ questionId: next });
  await paper.update({ updatedAt: new Date() });
  await paper.reload();
  return toPaperDto(ctx, paper);
};

/** POST /papers/:id/ready: only when no row is short (409 with the short rows otherwise). */
export const markReady = async (ctx: Ctx, id: string): Promise<PaperDto> => {
  const paper = await loadPaper(ctx, id);
  const short = await fillPaper(paper);
  if (short > 0) {
    const dto = await toPaperDto(ctx, paper);
    throw conflict(`This paper is still short by ${short} question(s)`, {
      rows: dto.rows.filter((r) => r.shortBy > 0).map((r) => ({ rowId: r.id, shortBy: r.shortBy })),
    });
  }
  await paper.update({ status: 'ready' });
  // update() leaves updatedAt as the column's now() literal, not a Date: re-read it for the DTO
  await paper.reload();
  await audit.record(ctx, 'paper.ready', 'question_paper', paper.id, null, null);
  return toPaperDto(ctx, paper);
};

/** DELETE /papers/:id */
export const deletePaper = async (ctx: Ctx, id: string) => {
  const paper = await loadPaper(ctx, id);
  await sequelize.transaction(async (t) => {
    await QuestionPaperItem.destroy({ where: { paperId: paper.id }, transaction: t });
    await QuestionPaperRow.destroy({ where: { paperId: paper.id }, transaction: t });
    await paper.destroy({ transaction: t });
  });
  await audit.record(ctx, 'paper.delete', 'question_paper', id, { title: paper.title }, null);
  return { id };
};

/** GET /papers/:id */
export const getPaper = async (ctx: Ctx, id: string) => toPaperDto(ctx, await loadPaper(ctx, id));

/** GET /papers: my papers (admins: everyone's unless mine=true), newest change first. */
export const listPapers = async (ctx: Ctx, q: ListPapersQuery): Promise<Page<PaperSummaryDto>> => {
  const after = decodeCursor<{ u: string; i: string }>(q.cursor);
  const where: WhereOptions = {
    ...(isAdmin(ctx) && !q.mine ? {} : { createdBy: ctx.userId }),
    ...(q.status ? { status: q.status } : {}),
    ...(after
      ? {
          [Op.or]: [
            { updatedAt: { [Op.lt]: new Date(after.u) } },
            { updatedAt: new Date(after.u), id: { [Op.lt]: after.i } },
          ],
        }
      : {}),
  };
  const rows = await QuestionPaper.findAll({
    where,
    order: [
      ['updatedAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit + 1,
  });
  const page = toPage(
    rows,
    q.limit,
    (r) => r,
    (r) => ({ u: r.updatedAt.toISOString(), i: r.id }),
  );
  return { items: await toSummaries(page.items), nextCursor: page.nextCursor };
};
