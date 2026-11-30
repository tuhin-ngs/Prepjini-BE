import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { fk, LTREE, textArray, timestampNow, uuidPk } from '../../../db/columns';
import {
  TAXONOMY_LEVELS,
  TAXONOMY_STATUSES,
  type Language,
  type TaxonomyLevel,
  type TaxonomyStatus,
} from '../../../shared/enums';

/** Spec §5.2. Service logic (level rules, path recompute) arrives in S1. */
export class TaxonomyNode extends Model<
  InferAttributes<TaxonomyNode>,
  InferCreationAttributes<TaxonomyNode>
> {
  declare id: CreationOptional<string>;
  declare parentId: string | null;
  declare level: TaxonomyLevel;
  declare name: string;
  declare nameHi: CreationOptional<string | null>;
  declare slug: string;
  declare path: string;
  declare description: CreationOptional<string | null>;
  declare gradeMin: CreationOptional<number | null>;
  declare gradeMax: CreationOptional<number | null>;
  declare boards: CreationOptional<string[]>;
  declare exams: CreationOptional<string[]>;
  declare languages: CreationOptional<Language[]>;
  declare status: CreationOptional<TaxonomyStatus>;
  declare proposedBy: CreationOptional<string | null>;
  declare approvedBy: CreationOptional<string | null>;
  declare sortOrder: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

TaxonomyNode.init(
  {
    id: uuidPk(),
    parentId: fk('taxonomy_nodes', { allowNull: true }),
    level: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [TAXONOMY_LEVELS as unknown as string[]] },
    },
    name: { type: DataTypes.TEXT, allowNull: false },
    nameHi: { type: DataTypes.TEXT, allowNull: true },
    slug: { type: DataTypes.TEXT, allowNull: false },
    path: { type: LTREE, allowNull: false },
    description: { type: DataTypes.TEXT, allowNull: true, validate: { len: [0, 1000] } },
    gradeMin: { type: DataTypes.SMALLINT, allowNull: true },
    gradeMax: { type: DataTypes.SMALLINT, allowNull: true },
    boards: textArray(),
    exams: textArray(),
    languages: textArray(['en']),
    status: {
      type: DataTypes.TEXT,
      allowNull: false,
      defaultValue: 'active',
      validate: { isIn: [TAXONOMY_STATUSES as unknown as string[]] },
    },
    proposedBy: fk('users', { allowNull: true }),
    approvedBy: fk('users', { allowNull: true }),
    sortOrder: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  { sequelize, tableName: 'taxonomy_nodes', modelName: 'TaxonomyNode' },
);
