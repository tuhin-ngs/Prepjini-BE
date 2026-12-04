import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { fk, timestampNow, uuidPk } from '../../../db/columns';
import {
  LANGUAGES,
  QUESTION_REQUEST_STATUSES,
  type Language,
  type QuestionRequestStatus,
} from '../../../shared/enums';

/**
 * A teacher's request for more questions in one bucket (subtopic + language + difficulty),
 * usually raised from a short question-paper row. An admin fulfils it with an exact generation
 * job (generation_jobs.request_id) or rejects it. CHECKs + indexes are in bootstrap.sql.
 *
 * Status: pending → generating (job started) → fulfilled | partially_fulfilled;
 *         pending → rejected; a failed / cancelled job puts it back to pending.
 */
export class QuestionRequest extends Model<
  InferAttributes<QuestionRequest>,
  InferCreationAttributes<QuestionRequest>
> {
  declare id: CreationOptional<string>;
  /** School of the teacher who asked. */
  declare tenantId: string;
  declare requestedBy: string;
  /** The paper the shortage came from, if any. */
  declare paperId: CreationOptional<string | null>;
  declare subtopicId: string;
  declare language: Language;
  declare difficulty: number;
  /** How many more questions are wanted (1–200). */
  declare requestedCount: number;
  /** Teacher's note to the admin. */
  declare note: CreationOptional<string | null>;
  declare status: CreationOptional<QuestionRequestStatus>;
  /** The exact job that fulfils it (latest one). */
  declare generationJobId: CreationOptional<string | null>;
  /** Admin who started the job or rejected the request. */
  declare handledBy: CreationOptional<string | null>;
  /** Admin's note (e.g. the reject reason). */
  declare adminNote: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

QuestionRequest.init(
  {
    id: uuidPk(),
    tenantId: fk('tenants'),
    requestedBy: fk('users'),
    paperId: { type: DataTypes.UUID, allowNull: true },
    subtopicId: fk('taxonomy_nodes'),
    language: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [LANGUAGES as unknown as string[]] },
    },
    difficulty: { type: DataTypes.SMALLINT, allowNull: false, validate: { min: 1, max: 3 } },
    requestedCount: { type: DataTypes.INTEGER, allowNull: false },
    note: { type: DataTypes.TEXT, allowNull: true },
    status: {
      type: DataTypes.TEXT,
      allowNull: false,
      defaultValue: 'pending',
      validate: { isIn: [QUESTION_REQUEST_STATUSES as unknown as string[]] },
    },
    generationJobId: { type: DataTypes.UUID, allowNull: true },
    handledBy: fk('users', { allowNull: true }),
    adminNote: { type: DataTypes.TEXT, allowNull: true },
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  { sequelize, tableName: 'question_requests', modelName: 'QuestionRequest' },
);
