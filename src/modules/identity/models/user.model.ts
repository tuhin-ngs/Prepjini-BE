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
  ROLES,
  USER_STATUSES,
  type Language,
  type Role,
  type UserStatus,
} from '../../../shared/enums';

/** Spec §5.1 users + standalone-auth columns from BE-plan §4 S0.5. */
export class User extends Model<InferAttributes<User>, InferCreationAttributes<User>> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare email: string | null;
  declare phone: CreationOptional<string | null>;
  declare fullName: string;
  declare role: Role;
  declare grade: CreationOptional<number | null>;
  declare preferredLanguage: CreationOptional<Language>;
  declare dateOfBirth: CreationOptional<string | null>;
  declare guardianEmail: CreationOptional<string | null>;
  declare guardianConsentAt: CreationOptional<Date | null>;
  declare status: CreationOptional<UserStatus>;
  // standalone auth
  declare passwordHash: CreationOptional<string | null>;
  declare passwordChangedAt: CreationOptional<Date | null>;
  declare emailVerifiedAt: CreationOptional<Date | null>;
  declare lastLoginAt: CreationOptional<Date | null>;
  // future SSO link with LearnJini
  declare externalProvider: CreationOptional<string | null>;
  declare externalId: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

User.init(
  {
    id: uuidPk(),
    tenantId: fk('tenants'),
    email: { type: DataTypes.CITEXT, allowNull: true },
    phone: { type: DataTypes.TEXT, allowNull: true },
    fullName: { type: DataTypes.TEXT, allowNull: false },
    role: { type: DataTypes.TEXT, allowNull: false, validate: { isIn: [ROLES as unknown as string[]] } },
    grade: { type: DataTypes.SMALLINT, allowNull: true },
    preferredLanguage: {
      type: DataTypes.TEXT,
      allowNull: false,
      defaultValue: 'en',
      validate: { isIn: [LANGUAGES as unknown as string[]] },
    },
    dateOfBirth: { type: DataTypes.DATEONLY, allowNull: true },
    guardianEmail: { type: DataTypes.CITEXT, allowNull: true },
    guardianConsentAt: { type: DataTypes.DATE, allowNull: true },
    status: {
      type: DataTypes.TEXT,
      allowNull: false,
      defaultValue: 'active',
      validate: { isIn: [USER_STATUSES as unknown as string[]] },
    },
    passwordHash: { type: DataTypes.TEXT, allowNull: true },
    passwordChangedAt: { type: DataTypes.DATE, allowNull: true },
    emailVerifiedAt: { type: DataTypes.DATE, allowNull: true },
    lastLoginAt: { type: DataTypes.DATE, allowNull: true },
    externalProvider: { type: DataTypes.TEXT, allowNull: true },
    externalId: { type: DataTypes.TEXT, allowNull: true },
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  { sequelize, tableName: 'users', modelName: 'User' },
);
