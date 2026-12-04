import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { fk, timestampNow, uuidPk } from '../../../db/columns';

/**
 * The name of a syllabus node in one UI language other than English
 * (English lives in taxonomy_nodes.name).
 *
 * There is one row per (node, locale), so adding a UI language adds rows, not columns. The
 * unique (node_id, locale) index and the locale CHECK are in src/db/bootstrap.sql.
 */
export class TaxonomyNodeTranslation extends Model<
  InferAttributes<TaxonomyNodeTranslation>,
  InferCreationAttributes<TaxonomyNodeTranslation>
> {
  declare id: CreationOptional<string>;
  declare nodeId: string;
  declare locale: string;
  declare name: string;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

TaxonomyNodeTranslation.init(
  {
    id: uuidPk(),
    nodeId: fk('taxonomy_nodes', { onDelete: 'CASCADE' }),
    locale: { type: DataTypes.TEXT, allowNull: false },
    name: { type: DataTypes.TEXT, allowNull: false },
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  { sequelize, tableName: 'taxonomy_node_translations', modelName: 'TaxonomyNodeTranslation' },
);
