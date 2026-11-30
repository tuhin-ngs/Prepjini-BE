import { Sequelize } from 'sequelize';
import { env } from './env';
import { logger } from './logger';

// Same shape as LearnJini-BE src/config/db.config.ts (pool sizes kept), minus the credential logging.
export const sequelize = new Sequelize({
  dialect: 'postgres',
  host: env.DB_HOST,
  port: env.DB_PORT,
  database: env.DB_NAME,
  username: env.DB_USER,
  password: env.DB_PASSWORD,
  logging: env.DB_LOGGING ? (sql: string) => logger.debug(sql) : false,
  dialectOptions: env.DB_SSL ? { ssl: { require: true, rejectUnauthorized: false } } : {},
  pool: { max: env.DB_POOL_MAX, min: 2, acquire: 30000, idle: 10000 },
  define: {
    underscored: true, // camelCase attributes <-> snake_case columns
    freezeTableName: true,
  },
});

export default sequelize;
