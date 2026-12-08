import { defineConfig } from 'oxlint';

export default defineConfig({
  ignorePatterns: ['**/build/**', '**/dist/**', '**/data/**'],
  categories: { correctness: 'error' },
  options: { typeAware: true },
  rules: {
    'eslint/prefer-const': 'error',
    'eslint/eqeqeq': ['error', 'always', { null: 'ignore' }],
    'eslint/no-duplicate-imports': ['error', { allowSeparateTypeImports: true }],
    'typescript/consistent-type-imports': ['error', { disallowTypeAnnotations: false }],
    'typescript/no-floating-promises': 'error',
    'typescript/no-misused-promises': 'error',
    'typescript/await-thenable': 'error',
  },
});
