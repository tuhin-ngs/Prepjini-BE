import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { timestampNow } from '../../../db/columns';
import {
  EVENT_ACTOR_KINDS,
  QUESTION_EVENTS,
  type EventActorKind,
  type QuestionEventType,
  type QuestionStatus,
} from '../../../shared/enums';

/**
 * question_events: a question's lifecycle, one row per step (created, AI-checked, edited with a
 * content diff, approved, reported…). Keyed by `rootQuestionId` so every version of a question
 * shares one timeline. Written by questionbank/events.ts in the same transaction as the change.
 * No FKs on purpose (like audit_log): history must survive anything.
 * The CHECKs and indexes are in bootstrap.sql.
 */
export class QuestionEvent extends Model<
  InferAttributes<QuestionEvent>,
  InferCreationAttributes<QuestionEvent>
> {
  declare id: CreationOptional<string>; // bigserial comes back as string from pg
  declare rootQuestionId: string;
  declare questionId: string;
  declare tenantId: string | null;
  declare actorId: string | null;
  declare actorKind: EventActorKind;
  declare event: QuestionEventType;
  declare fromStatus: QuestionStatus | null;
  declare toStatus: QuestionStatus | null;
  declare comment: string | null;
  declare meta: Record<string, unknown> | null;
  declare createdAt: CreationOptional<Date>;
}

QuestionEvent.init(
  {
    id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
    rootQuestionId: { type: DataTypes.UUID, allowNull: false },
    questionId: { type: DataTypes.UUID, allowNull: false },
    tenantId: { type: DataTypes.UUID, allowNull: true },
    actorId: { type: DataTypes.UUID, allowNull: true },
    actorKind: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [EVENT_ACTOR_KINDS as unknown as string[]] },
    },
    event: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [QUESTION_EVENTS as unknown as string[]] },
    },
    fromStatus: { type: DataTypes.TEXT, allowNull: true },
    toStatus: { type: DataTypes.TEXT, allowNull: true },
    comment: { type: DataTypes.TEXT, allowNull: true },
    meta: { type: DataTypes.JSONB, allowNull: true },
    createdAt: timestampNow(),
  },
  { sequelize, tableName: 'question_events', modelName: 'QuestionEvent', updatedAt: false },
);
