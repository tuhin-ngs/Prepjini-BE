import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { timestampNow } from '../../../db/columns';

/**
 * Runtime-editable settings (US-10.1 / US-2.6): key → JSON value. Values here override the
 * env defaults; read through generation/settings.ts (cached ≤ 60 s), never directly.
 * A missing row means "use the env default". Rows have no createdAt (`createdAt: false`).
 */
export class AppSetting extends Model<InferAttributes<AppSetting>, InferCreationAttributes<AppSetting>> {
  /** Setting name, e.g. 'aiDailyBudgetUsd' (a key of AiSettings). Primary key. */
  declare key: string;
  /** The value as JSON (number, array, object…). Validated by settings.ts mergeSettings before use. */
  declare value: unknown;
  /** User id of the admin who last changed it, or null. */
  declare updatedBy: string | null;
  /** When it was last changed. */
  declare updatedAt: CreationOptional<Date>;
}

AppSetting.init(
  {
    key: { type: DataTypes.TEXT, primaryKey: true, allowNull: false },
    value: { type: DataTypes.JSONB, allowNull: false },
    updatedBy: { type: DataTypes.UUID, allowNull: true },
    updatedAt: timestampNow(),
  },
  { sequelize, tableName: 'app_settings', modelName: 'AppSetting', createdAt: false },
);
