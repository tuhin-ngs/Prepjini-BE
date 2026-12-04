import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { fk, textArray, timestampNow, uuidPk } from '../../../db/columns';
import {
  BLOOM_LEVELS,
  LANGUAGES,
  QUESTION_SOURCES,
  QUESTION_STATUSES,
  VERIFIED_VIA,
  type BloomLevel,
  type Language,
  type QuestionSource,
  type QuestionStatus,
  type VerifiedVia,
} from '../../../shared/enums';

/**
 * Spec §5.3 questions, including `embedding vector(768)` (added by the AI developer; the HNSW
 * index is in bootstrap.sql). Because schema is synced with alter, a column added only in SQL
 * would be dropped, so it must stay declared here.
 * The default scope leaves `embedding` out (~10 KB per row); the AI code reads/writes it with
 * raw SQL through questionbank/service.ts.
 */
export class Question extends Model<InferAttributes<Question>, InferCreationAttributes<Question>> {
  declare id: CreationOptional<string>;
  declare ownerTenantId: CreationOptional<string | null>;
  declare subtopicId: string;
  declare language: Language;
  declare difficulty: number;
  declare bloomLevel: CreationOptional<BloomLevel | null>;
  declare contentFormat: CreationOptional<string>;
  declare stem: string;
  declare explanation: string;
  declare source: QuestionSource;
  declare status: QuestionStatus;
  declare adminVerified: CreationOptional<boolean>;
  declare version: CreationOptional<number>;
  declare rootQuestionId: CreationOptional<string | null>;
  declare previousVersionId: CreationOptional<string | null>;
  declare contentHash: string;
  declare generationJobId: CreationOptional<string | null>;
  declare aiModel: CreationOptional<string | null>;
  declare verification: CreationOptional<Record<string, unknown> | null>;
  /** pgvector text form '[0.1,0.2,…]'; null until embedded. Excluded by the default scope. */
  declare embedding: CreationOptional<string | null>;
  declare tags: CreationOptional<string[]>;
  declare createdBy: CreationOptional<string | null>;
  declare approvedBy: CreationOptional<string | null>;
  declare approvedAt: CreationOptional<Date | null>;
  /**
   * How the question got published: 'ai' = the AI verifier agreed (admin exact-N generation;
   * `verifiedModel` names the verifier model, approvedBy stays null); 'human' = a person approved
   * it (approvedBy / approvedAt say who and when). Null while unpublished.
   */
  declare verifiedVia: CreationOptional<VerifiedVia | null>;
  /** Verifier model id when verifiedVia = 'ai', else null. */
  declare verifiedModel: CreationOptional<string | null>;
  declare retiredReason: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

Question.init(
  {
    id: uuidPk(),
    ownerTenantId: fk('tenants', { allowNull: true }), // NULL = shared platform bank
    subtopicId: fk('taxonomy_nodes'),
    language: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [LANGUAGES as unknown as string[]] },
    },
    difficulty: { type: DataTypes.SMALLINT, allowNull: false, validate: { min: 1, max: 3 } },
    bloomLevel: {
      type: DataTypes.TEXT,
      allowNull: true,
      validate: { isIn: [BLOOM_LEVELS as unknown as string[]] },
    },
    contentFormat: { type: DataTypes.TEXT, allowNull: false, defaultValue: 'md_katex_v1' },
    stem: { type: DataTypes.TEXT, allowNull: false },
    explanation: { type: DataTypes.TEXT, allowNull: false },
    source: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [QUESTION_SOURCES as unknown as string[]] },
    },
    status: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [QUESTION_STATUSES as unknown as string[]] },
    },
    adminVerified: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
    rootQuestionId: fk('questions', { allowNull: true }),
    previousVersionId: fk('questions', { allowNull: true }),
    contentHash: { type: DataTypes.CHAR(64), allowNull: false },
    generationJobId: { type: DataTypes.UUID, allowNull: true },
    aiModel: { type: DataTypes.TEXT, allowNull: true },
    verification: { type: DataTypes.JSONB, allowNull: true },
    // dimension = EMBEDDING_DIM (768); changing it needs a re-embed of every question.
    // The type is a raw string because Sequelize has no pgvector type; the `vector` extension
    // must be installed (it is in REQUIRED_EXTENSIONS, src/db/index.ts).
    embedding: { type: 'VECTOR(768)', allowNull: true },
    tags: textArray(),
    createdBy: fk('users', { allowNull: true }),
    approvedBy: fk('users', { allowNull: true }),
    approvedAt: { type: DataTypes.DATE, allowNull: true },
    verifiedVia: {
      type: DataTypes.TEXT,
      allowNull: true,
      validate: { isIn: [VERIFIED_VIA as unknown as string[]] },
    },
    verifiedModel: { type: DataTypes.TEXT, allowNull: true },
    retiredReason: { type: DataTypes.TEXT, allowNull: true },
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  {
    sequelize,
    tableName: 'questions',
    modelName: 'Question',
    // Normal queries never load the ~10 KB embedding. To read it, use raw SQL
    // (repo.embeddingOfSystem) rather than the model.
    defaultScope: { attributes: { exclude: ['embedding'] } },
  },
);
