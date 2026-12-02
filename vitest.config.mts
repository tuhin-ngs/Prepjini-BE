import { defineConfig } from 'vitest/config';

// Unit tests need no DB or Redis. Integration tests (*.int.test.ts) use prepjini_test + Redis db 15
// and read connection settings from .env.test (see README).
const unitEnv = {
  NODE_ENV: 'test',
  DB_NAME: 'prepjini_unit_not_used',
  DB_USER: 'postgres',
  JWT_SECRET: 'unit-test-secret-unit-test-secret-0123456789',
  REDIS_PORT: '6399', // nothing listens here: proves unit tests never need Redis
  FE_ORIGINS: 'http://localhost:3000',
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['src/**/*.test.ts', 'tests/unit/**/*.test.ts'],
          exclude: ['**/*.int.test.ts'],
          env: unitEnv,
        },
      },
      {
        test: {
          name: 'integration',
          environment: 'node',
          include: ['tests/integration/**/*.int.test.ts'],
          // AI: fake provider, verification inline (no worker in tests)
          env: { NODE_ENV: 'test', AI_PROVIDER: 'fake', AI_VERIFY_INLINE: 'true' },
          pool: 'forks',
          poolOptions: { forks: { singleFork: true } },
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
