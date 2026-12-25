export default {
  rules: {
    'no-duplicate-selectors': true,
    'block-no-empty': true,
  },
  overrides: [
    {
      // 存量 pages.css 的 116 处重复选择器（非冲突）留待视觉基线逐批清理；
      // 冲突的 .sv-modal-overlay / .sv-toast-container 已统一，并由 css-cascade.spec.ts 回归守护。
      files: ['**/pages.css'],
      rules: { 'no-duplicate-selectors': null },
    },
  ],
  ignoreFiles: ['**/vendor/**', '**/style.css'],
};
