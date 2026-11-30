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
  type BloomLevel,
  type Language,
  type QuestionSource,
  type QuestionStatus,
} from '../../../shared/enums';

/**
 * Spec §5.3 questions, WITHOUT the `embedding` column. The AI developer adds
 * `embedding: { type: 'VECTOR(768)' }` here (and the HNSW index in bootstrap.sql).
 * Because schema is synced with alter, a column added only in SQL would be dropped.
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
  declare tags: CreationOptional<string[]>;
  declare createdBy: CreationOptional<string | null>;
  declare approvedBy: CreationOptional<string | null>;
  declare approvedAt: CreationOptional<Date | null>;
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
    tags: textArray(),
    createdBy: fk('users', { allowNull: true }),
    approvedBy: fk('users', { allowNull: true }),
    approvedAt: { type: DataTypes.DATE, allowNull: true },
    retiredReason: { type: DataTypes.TEXT, allowNull: true },
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  { sequelize, tableName: 'questions', modelName: 'Question' },
);
