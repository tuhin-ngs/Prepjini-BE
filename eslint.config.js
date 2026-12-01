// @ts-check
const js = require('@eslint/js');
const tseslint = require('typescript-eslint');
const prettier = require('eslint-config-prettier');

module.exports = tseslint.config(
  { ignores: ['build/**', 'node_modules/**', 'coverage/**', 'logs/**', 'docs/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    languageOptions: {
      globals: { require: 'readonly', module: 'writable', process: 'readonly', __dirname: 'readonly' },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-namespace': 'off', // Express Request augmentation
      '@typescript-eslint/no-require-imports': 'off',
      'no-console': ['warn', { allow: ['error'] }],
    },
  },
  {
    // Modules talk only through exported services (spec §4.1): no reaching into another module's repo.
    files: ['src/modules/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../*/repo', '../../*/repo', '../*/repo.ts'],
              message: "Use the other module's service.ts",
            },
          ],
        },
      ],
    },
  },
);
