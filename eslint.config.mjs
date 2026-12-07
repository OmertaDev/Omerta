import tseslint from 'typescript-eslint';
import sonarjs from 'eslint-plugin-sonarjs';

export default tseslint.config(
  {
    ignores: ['node_modules/**', 'public/**', 'test/**', 'tools/**', 'omerta-contracts/**', 'omerta-mcp/**'],
  },
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      sonarjs,
    },
    rules: {
      // Discriminated-union & strict type discipline
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        {
          allowDefaultCaseForExhaustiveSwitch: true,
          considerDefaultExhaustiveForUnions: false,
        },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'separate-type-imports' },
      ],
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-for-in-array': 'error',
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: false, checksConditionals: true },
      ],

      // AI anti-spaghetti & correctness guardrails
      'no-eval': 'error',
      'no-debugger': 'error',
      'no-self-compare': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'sonarjs/no-identical-conditions': 'error',
      'sonarjs/no-element-overwrite': 'error',
      'sonarjs/no-collection-size-mischeck': 'error',

      // Permanent architectural bans (prevent deleted bloat abstractions from returning)
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'pg-mem',
              message: 'pg-mem is banned. Use @electric-sql/pglite in src/db.ts for real PostgreSQL semantics.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "Identifier[name='registerItemTransactionUndo']",
          message: 'Manual in-memory undo stacks are banned; rely on PostgreSQL ACID ROLLBACK.',
        },
        {
          selector: "Identifier[name='dbCaps']",
          message: 'dbCaps compatibility forks are banned; both pg and PGlite execute real PostgreSQL.',
        },
      ],
    },
  },
);
