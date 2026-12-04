import fs from 'fs';
import path from 'path';
import { sequelize } from '../config/db.config';
import { env } from '../config/env';
import { logger } from '../config/logger';

// Import every model here so sync() knows about all tables (LearnJini-BE src/db/index.ts pattern).
import { Tenant } from '../modules/identity/models/tenant.model';
import { User } from '../modules/identity/models/user.model';
import { TaxonomyNode } from '../modules/taxonomy/models/taxonomyNode.model';
import { TaxonomyNodeTranslation } from '../modules/taxonomy/models/taxonomyNodeTranslation.model';
import { Question } from '../modules/questionbank/models/question.model';
import { QuestionOption } from '../modules/questionbank/models/questionOption.model';
import { QuestionReport, QuestionReview } from '../modules/questionbank/models/questionReview.model';
import { QuestionEvent } from '../modules/questionbank/models/questionEvent.model';
import { AuditLog } from '../modules/admin/models/auditLog.model';
// AI generation models: job rows, one ledger row per AI call (cost metering), admin AI settings.
import { GenerationJob } from '../modules/generation/models/generationJob.model';
import { AiUsageLedger } from '../modules/generation/models/aiUsageLedger.model';
import { AppSetting } from '../modules/generation/models/appSetting.model';
// Question papers (built from the bank) and teachers' requests for more questions.
import { QuestionPaper, QuestionPaperItem, QuestionPaperRow } from '../modules/papers/models/paper.model';
import { QuestionRequest } from '../modules/requests/models/questionRequest.model';

/**
 * Every model, so sync() creates its table. A NEW model (e.g. the AI dev's GenerationJob) must
 * be imported above and added here, and its associations added below.
 */
export const models = {
  Tenant,
  User,
  TaxonomyNode,
  TaxonomyNodeTranslation,
  Question,
  QuestionOption,
  QuestionReview,
  QuestionReport,
  QuestionEvent,
  AuditLog,
  GenerationJob,
  AiUsageLedger,
  AppSetting,
  QuestionPaper,
  QuestionPaperRow,
  QuestionPaperItem,
  QuestionRequest,
};

// ---- Associations live in ONE place; models never import each other. ----
let associated = false;
const defineAssociations = () => {
  if (associated) return;
  associated = true;
  Tenant.hasMany(User, { foreignKey: 'tenantId', as: 'users' });
  User.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });

  TaxonomyNode.belongsTo(TaxonomyNode, { foreignKey: 'parentId', as: 'parent' });
  TaxonomyNode.hasMany(TaxonomyNode, { foreignKey: 'parentId', as: 'children' });
  TaxonomyNode.hasMany(TaxonomyNodeTranslation, { foreignKey: 'nodeId', as: 'translations', onDelete: 'CASCADE' });
  TaxonomyNodeTranslation.belongsTo(TaxonomyNode, { foreignKey: 'nodeId', as: 'node' });

  Question.belongsTo(TaxonomyNode, { foreignKey: 'subtopicId', as: 'subtopic' });
  Question.hasMany(QuestionOption, { foreignKey: 'questionId', as: 'options', onDelete: 'CASCADE' });
  QuestionOption.belongsTo(Question, { foreignKey: 'questionId', as: 'question' });
  Question.hasMany(QuestionReview, { foreignKey: 'questionId', as: 'reviews' });
  Question.hasMany(QuestionReport, { foreignKey: 'questionId', as: 'reports' });
  Question.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
};
defineAssociations();

// pgvector is required since the AI work added questions.embedding (README "First-time setup").
// Without it the `VECTOR(768)` column cannot be created, so boot must fail loudly (a failed
// CREATE EXTENSION here throws). OPTIONAL_EXTENSIONS is kept (now empty) for future extensions
// that the app can run without.
const REQUIRED_EXTENSIONS = ['pgcrypto', 'citext', 'ltree', 'pg_trgm', 'vector'];
const OPTIONAL_EXTENSIONS: string[] = [];

const ensureExtensions = async () => {
  for (const ext of REQUIRED_EXTENSIONS) {
    await sequelize.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
  }
  for (const ext of OPTIONAL_EXTENSIONS) {
    try {
      await sequelize.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
    } catch (err) {
      logger.warn(`[db] optional extension "${ext}" is not installed; AI dedupe (S2) will need it`, {
        error: (err as Error).message,
      });
    }
  }
};

const bootstrapSqlPath = () => {
  // src/db/bootstrap.sql in dev (ts-node); build/db/bootstrap.sql after `npm run build`.
  const local = path.join(__dirname, 'bootstrap.sql');
  return fs.existsSync(local) ? local : path.resolve(process.cwd(), 'src/db/bootstrap.sql');
};

/** Apply src/db/bootstrap.sql (CHECKs, special indexes, triggers). Idempotent. */
export const runBootstrapSql = async () => {
  const sql = fs.readFileSync(bootstrapSqlPath(), 'utf8');
  await sequelize.query(sql); // multi-statement; no replacements, so pg runs it as one simple query
};

/**
 * Connect, and (when DB_SYNC=true and `sync` is requested) create extensions, sync models
 * with alter, then apply bootstrap.sql. Only the API process syncs; the worker just connects.
 * Unlike LearnJini-BE, a failed connection throws so the process exits instead of serving errors.
 */
export const initDb = async ({ sync }: { sync: boolean }) => {
  await sequelize.authenticate();
  logger.info('[db] connected', { host: env.DB_HOST, database: env.DB_NAME });

  if (sync && env.DB_SYNC) {
    const started = Date.now();
    await ensureExtensions();
    await sequelize.sync({ alter: true });
    await runBootstrapSql();
    logger.info(`[db] schema synced (alter) + bootstrap.sql applied in ${Date.now() - started} ms`);
  }
};

/** true if Postgres answers (used by /health). */
export const pingDb = async (): Promise<boolean> => {
  try {
    await sequelize.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
};

/** Close the connection pool (graceful shutdown, tests). */
export const closeDb = () => sequelize.close();
