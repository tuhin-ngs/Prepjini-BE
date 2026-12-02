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
 */
export class AppSetting extends Model<InferAttributes<AppSetting>, InferCreationAttributes<AppSetting>> {
  declare key: string;
  declare value: unknown;
  declare updatedBy: string | null;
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
