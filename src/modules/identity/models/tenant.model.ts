import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { timestampNow, uuidPk } from '../../../db/columns';

export class Tenant extends Model<InferAttributes<Tenant>, InferCreationAttributes<Tenant>> {
  declare id: CreationOptional<string>;
  declare name: string;
  declare slug: string;
  declare isPlatform: CreationOptional<boolean>;
  declare createdAt: CreationOptional<Date>;
}

Tenant.init(
  {
    id: uuidPk(),
    name: { type: DataTypes.TEXT, allowNull: false },
    slug: { type: DataTypes.TEXT, allowNull: false },
    isPlatform: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    createdAt: timestampNow(),
  },
  { sequelize, tableName: 'tenants', modelName: 'Tenant', updatedAt: false },
);
