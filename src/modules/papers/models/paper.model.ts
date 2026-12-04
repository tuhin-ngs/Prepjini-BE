import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { fk, timestampNow, uuidPk } from '../../../db/columns';
import { LANGUAGES, PAPER_STATUSES, type Language, type PaperStatus } from '../../../shared/enums';

/**
 * A question paper built by a teacher (or admin) from the PUBLISHED bank only; no AI.
 * A paper has rows (bucket + count); each row is filled with random published questions
 * (question_paper_items). A paper can be marked `ready` only when no row is short.
 * CHECKs + indexes: bootstrap.sql ("question papers").
 */
export class QuestionPaper extends Model<
  InferAttributes<QuestionPaper>,
  InferCreationAttributes<QuestionPaper>
> {
  declare id: CreationOptional<string>;
  /** School of the author; papers are private to the author (admins can see all). */
  declare tenantId: string;
  declare createdBy: string;
  declare title: string;
  declare grade: CreationOptional<number | null>;
  declare durationMin: CreationOptional<number | null>;
  /** Marks for a correct answer / for a wrong answer (negative marking, e.g. -0.25). */
  declare marksCorrect: CreationOptional<number>;
  declare marksWrong: CreationOptional<number>;
  declare status: CreationOptional<PaperStatus>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

QuestionPaper.init(
  {
    id: uuidPk(),
    tenantId: fk('tenants'),
    createdBy: fk('users'),
    title: { type: DataTypes.TEXT, allowNull: false },
    grade: { type: DataTypes.SMALLINT, allowNull: true },
    durationMin: { type: DataTypes.INTEGER, allowNull: true },
    marksCorrect: { type: DataTypes.REAL, allowNull: false, defaultValue: 1 },
    marksWrong: { type: DataTypes.REAL, allowNull: false, defaultValue: 0 },
    status: {
      type: DataTypes.TEXT,
      allowNull: false,
      defaultValue: 'draft',
      validate: { isIn: [PAPER_STATUSES as unknown as string[]] },
    },
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  { sequelize, tableName: 'question_papers', modelName: 'QuestionPaper' },
);

/** One row of a paper: "count questions from this subtopic, in this language, at this difficulty". */
export class QuestionPaperRow extends Model<
  InferAttributes<QuestionPaperRow>,
  InferCreationAttributes<QuestionPaperRow>
> {
  declare id: CreationOptional<string>;
  declare paperId: string;
  declare subtopicId: string;
  declare language: Language;
  declare difficulty: number;
  declare count: number;
  declare position: number;
}

QuestionPaperRow.init(
  {
    id: uuidPk(),
    paperId: fk('question_papers', { onDelete: 'CASCADE' }),
    subtopicId: fk('taxonomy_nodes'),
    language: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [LANGUAGES as unknown as string[]] },
    },
    difficulty: { type: DataTypes.SMALLINT, allowNull: false, validate: { min: 1, max: 3 } },
    count: { type: DataTypes.INTEGER, allowNull: false },
    position: { type: DataTypes.INTEGER, allowNull: false },
  },
  { sequelize, tableName: 'question_paper_rows', modelName: 'QuestionPaperRow', timestamps: false },
);

/** One question picked for a paper row. */
export class QuestionPaperItem extends Model<
  InferAttributes<QuestionPaperItem>,
  InferCreationAttributes<QuestionPaperItem>
> {
  declare id: CreationOptional<string>;
  declare paperId: string;
  declare rowId: string;
  declare questionId: string;
  declare position: number;
}

QuestionPaperItem.init(
  {
    id: uuidPk(),
    paperId: fk('question_papers', { onDelete: 'CASCADE' }),
    rowId: fk('question_paper_rows', { onDelete: 'CASCADE' }),
    questionId: fk('questions'),
    position: { type: DataTypes.INTEGER, allowNull: false },
  },
  { sequelize, tableName: 'question_paper_items', modelName: 'QuestionPaperItem', timestamps: false },
);
