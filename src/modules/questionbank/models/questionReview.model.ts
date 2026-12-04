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
  REPORT_REASONS,
  REPORT_STATUSES,
  REVIEW_ACTIONS,
  type ReportReason,
  type ReportStatus,
  type ReviewAction,
} from '../../../shared/enums';

/** Spec §5.4 question_reviews. */
export class QuestionReview extends Model<
  InferAttributes<QuestionReview>,
  InferCreationAttributes<QuestionReview>
> {
  declare id: CreationOptional<string>;
  declare questionId: string;
  declare reviewerId: string;
  declare action: ReviewAction;
  declare comment: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;
}

QuestionReview.init(
  {
    id: uuidPk(),
    questionId: fk('questions'),
    reviewerId: fk('users'),
    action: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [REVIEW_ACTIONS as unknown as string[]] },
    },
    comment: { type: DataTypes.TEXT, allowNull: true },
    createdAt: timestampNow(),
  },
  { sequelize, tableName: 'question_reviews', modelName: 'QuestionReview', updatedAt: false },
);

/** Spec §5.4 question_reports. */
export class QuestionReport extends Model<
  InferAttributes<QuestionReport>,
  InferCreationAttributes<QuestionReport>
> {
  declare id: CreationOptional<string>;
  declare questionId: string;
  declare reportedBy: string;
  declare reason: ReportReason;
  declare details: CreationOptional<string | null>;
  declare status: CreationOptional<ReportStatus>;
  declare resolvedBy: CreationOptional<string | null>;
  /** When it was resolved or dismissed (null while open, and for rows resolved before this column existed). */
  declare resolvedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
}

QuestionReport.init(
  {
    id: uuidPk(),
    questionId: fk('questions'),
    reportedBy: fk('users'),
    reason: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [REPORT_REASONS as unknown as string[]] },
    },
    details: { type: DataTypes.TEXT, allowNull: true, validate: { len: [0, 500] } },
    status: {
      type: DataTypes.TEXT,
      allowNull: false,
      defaultValue: 'open',
      validate: { isIn: [REPORT_STATUSES as unknown as string[]] },
    },
    resolvedBy: fk('users', { allowNull: true }),
    resolvedAt: { type: DataTypes.DATE, allowNull: true },
    createdAt: timestampNow(),
  },
  { sequelize, tableName: 'question_reports', modelName: 'QuestionReport', updatedAt: false },
);
