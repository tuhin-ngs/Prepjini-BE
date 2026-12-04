import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { fk, LTREE, smallintArray, textArray, timestampNow, uuidPk } from '../../../db/columns';
import {
  TAXONOMY_LEVELS,
  TAXONOMY_STATUSES,
  type Language,
  type TaxonomyLevel,
  type TaxonomyStatus,
} from '../../../shared/enums';

/**
 * Spec §5.2, except grades: a `grades` list replaces the spec's grade_min/grade_max.
 * - Chapter: the only level where grades are set (e.g. [9, 10]).
 * - Topic / subtopic: always exactly their chapter's grades (copied down, never edited).
 * - Subject: the union of its chapters' grades (computed, never edited).
 * The rules (levels, path rewrite, grade copy-down) live in ../service.ts. Read nodes through
 * taxonomy/service.ts (getSubtopicContext, assertActiveSubtopic), never this model directly.
 */
export class TaxonomyNode extends Model<
  InferAttributes<TaxonomyNode>,
  InferCreationAttributes<TaxonomyNode>
> {
  declare id: CreationOptional<string>;
  declare parentId: string | null;
  declare level: TaxonomyLevel;
  declare name: string;
  /**
   * @deprecated Replaced by taxonomy_node_translations (locale 'hi'). bootstrap.sql copied the
   * values there; this is still declared only so sync({alter}) doesn't drop the column before that
   * copy has run everywhere. Don't read or write it. Remove it in a follow-up.
   */
  declare nameHi: CreationOptional<string | null>;
  declare slug: string;
  declare path: string;
  declare description: CreationOptional<string | null>;
  declare grades: CreationOptional<number[]>;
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
    grades: smallintArray(),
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
