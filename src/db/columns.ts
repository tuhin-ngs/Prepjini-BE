import { DataTypes, Sequelize, type ModelAttributeColumnOptions } from 'sequelize';
import { newId } from '../shared/ids';

/**
 * Column helpers shared by all models.
 *
 * Rules for models (because the schema is managed with sync({ alter: true })):
 * - Every column that exists in the DB MUST be declared in its model, or alter will DROP it.
 *   (The AI developer adds `questions.embedding` to the Question model, not only in SQL.)
 * - Do NOT use `unique: true` on attributes (alter re-adds duplicate constraints each boot).
 *   Put unique/partial/GIN/GiST indexes and CHECK constraints in src/db/bootstrap.sql.
 * - Do NOT use DataTypes.ENUM; use TEXT + a CHECK in bootstrap.sql + zod/isIn validation.
 */

/** Column type for ltree paths (taxonomy). Declared as a string so sync({alter}) keeps it. */
export const LTREE = 'LTREE';

/**
 * UUID v7 primary key. Sequelize fills it in Node (newId) on build/create/bulkCreate.
 * A JS-function default is not written to the DB schema by sync, so bootstrap.sql sets
 * `DEFAULT pj_uuidv7()` on every uuid `id` column after sync (covers raw SQL inserts).
 */
export const uuidPk = (): ModelAttributeColumnOptions => ({
  type: DataTypes.UUID,
  primaryKey: true,
  allowNull: false,
  defaultValue: newId,
});

/** Foreign-key uuid column to `table`.id (NOT NULL unless allowNull). */
export const fk = (
  table: string,
  opts: { allowNull?: boolean; onDelete?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION' } = {},
): ModelAttributeColumnOptions => ({
  type: DataTypes.UUID,
  allowNull: opts.allowNull ?? false,
  references: { model: table, key: 'id' },
  onDelete: opts.onDelete ?? 'NO ACTION',
  onUpdate: 'NO ACTION',
});

/** timestamptz NOT NULL DEFAULT now(): use for createdAt / updatedAt. */
export const timestampNow = (): ModelAttributeColumnOptions => ({
  type: DataTypes.DATE, // timestamptz on Postgres
  allowNull: false,
  defaultValue: Sequelize.literal('now()'),
});

/** text[] NOT NULL with a default (e.g. tags, boards). */
export const textArray = (defaultValue: string[] = []): ModelAttributeColumnOptions => ({
  type: DataTypes.ARRAY(DataTypes.TEXT),
  allowNull: false,
  defaultValue,
});

/** smallint[] NOT NULL with a default (e.g. taxonomy grades). */
export const smallintArray = (defaultValue: number[] = []): ModelAttributeColumnOptions => ({
  type: DataTypes.ARRAY(DataTypes.SMALLINT),
  allowNull: false,
  defaultValue,
});
