import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { fk, uuidPk } from '../../../db/columns';

/**
 * Spec §5.3 question_options. "Exactly 4 options, exactly 1 correct" is enforced by the
 * service AND by a deferrable constraint trigger in bootstrap.sql (checked at COMMIT), so
 * options must be inserted in the same transaction as their question.
 */
export class QuestionOption extends Model<
  InferAttributes<QuestionOption>,
  InferCreationAttributes<QuestionOption>
> {
  declare id: CreationOptional<string>;
  declare questionId: string;
  declare canonicalPos: number;
  declare content: string;
  declare isCorrect: boolean;
  declare rationale: CreationOptional<string | null>;
}

QuestionOption.init(
  {
    id: uuidPk(),
    questionId: fk('questions', { onDelete: 'CASCADE' }),
    canonicalPos: { type: DataTypes.SMALLINT, allowNull: false, validate: { min: 0, max: 3 } },
    content: { type: DataTypes.TEXT, allowNull: false },
    isCorrect: { type: DataTypes.BOOLEAN, allowNull: false },
    rationale: { type: DataTypes.TEXT, allowNull: true },
  },
  { sequelize, tableName: 'question_options', modelName: 'QuestionOption', timestamps: false },
);
