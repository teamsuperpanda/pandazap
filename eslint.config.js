import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';
import { defineConfig } from 'eslint/config';
import obsidianmd from 'eslint-plugin-obsidianmd';

export default defineConfig([
  ...obsidianmd.configs.recommended,
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        project: './tsconfig.json',
      },
      globals: {
        // Node.js globals
        console: 'readonly',
        Buffer: 'readonly',
        process: 'readonly',
        global: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        module: 'readonly',
        require: 'readonly',
        exports: 'readonly',
        // Browser/DOM globals
        document: 'readonly',
        window: 'readonly',
        HTMLElement: 'readonly',
        HTMLInputElement: 'readonly',
        Text: 'readonly',
        Node: 'readonly',
        NodeFilter: 'readonly',
        URL: 'readonly',
        fetch: 'readonly',
        Response: 'readonly',
        AbortController: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        btoa: 'readonly',
        activeWindow: 'readonly',
        activeDocument: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      '@typescript-eslint/no-misused-promises': 'error',
      // The obsidianmd preset already enables this one; keep it explicit so the
      // promise rules stay on if that preset changes.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-non-null-assertion': 'warn',
      'prefer-const': 'warn',
      'no-var': 'error',
      'no-unused-vars': 'off',
      'no-empty': 'warn',
      'no-useless-escape': 'warn',
      'obsidianmd/prefer-file-manager-trash-file': 'error',
      'obsidianmd/sample-names': 'off',
    },
  },
  {
    files: ['src/sync/CardExtractor.ts'],
    rules: {
      // Obsidian 1.16 deprecates Node#instanceOf, but minAppVersion stays below
      // 1.16, where native instanceof is not cross-window safe.
      '@typescript-eslint/no-deprecated': ['warn', { allow: ['instanceOf'] }],
    },
  },
  {
    ignores: ['main.js', 'lib/', 'node_modules/'],
  },
]);
