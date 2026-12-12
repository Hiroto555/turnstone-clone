import js from '@eslint/js';
import ts from 'typescript-eslint';

export default [
  { ignores: ['**/dist/', '**/coverage/', '**/playwright-report/', '**/test-results/'] },
  js.configs.recommended,
  ...ts.configs.recommended,
  {
    files: ['apps/desktop/src/preload.cts'],
    rules: {
      '@typescript-eslint/no-require-imports': ['error', { allow: ['^electron$'] }],
    },
  },
  {
    files: ['apps/desktop/src/**/*.tsx'],
    rules: {
      'no-restricted-imports': ['error', { patterns: ['node:*', 'electron', 'electron/*'] }],
    },
  },
];
