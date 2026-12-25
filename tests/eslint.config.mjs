import globals from 'globals';

const projectGlobals = {
  ...globals.browser,
  SeedVR2: 'writable',
  SvVisibility: 'readonly',
  htmx: 'readonly',
  bootstrap: 'readonly',
  __seedvr2DraggedMeta: 'writable',
};

export default [
  {
    ignores: ['**/vendor/**', '**/_rendered/**', '**/test-results*/**', '**/*.min.js'],
  },
  {
    files: ['../app/integrated_app/static/js/**/*.js', '../desktop/src/*.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'script', globals: projectGlobals },
    rules: {
      'no-undef': 'error',
      'no-redeclare': 'error',
      'no-unreachable': 'error',
      'no-dupe-keys': 'error',
      'no-constant-condition': ['error', { checkLoops: false }],
    },
  },
  {
    files: ['frontend/*.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: globals.node },
    rules: {
      'no-undef': 'error',
      'no-redeclare': 'error',
      'no-unreachable': 'error',
    },
  },
];
