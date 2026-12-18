import globals from 'globals'
import pluginJs from '@eslint/js'
import eslintConfigPrettier from 'eslint-config-prettier'
import tseslint from 'typescript-eslint'
import { importX } from 'eslint-plugin-import-x'

export default [
  { ignores: ['dist/**/*', 'node_modules/**/*', 'coverage/**/*'] },
  { languageOptions: { globals: globals.node } },
  pluginJs.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: { 'import-x': importX },
    rules: {
      'import-x/extensions': ['error', 'ignorePackages'],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_'
        }
      ]
    }
  },
  {
    // The core is the AWS-free part of the service: adapters own every
    // cloud SDK, so the core can run from a CLI against local files.
    files: ['src/core/**/*'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@aws-sdk/*', 'aws-sdk', 'aws-lambda', '**/adapters/**'],
              message:
                'src/core/ must not import AWS or adapter code; add a port instead.'
            }
          ]
        }
      ]
    }
  },
  eslintConfigPrettier
]
