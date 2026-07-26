import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      ".tools/**",
      "data/**",
      "**/*.js",
      "**/*.cjs",
      "**/*.mjs",
    ],
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "no-console": "error",
      eqeqeq: ["error", "smart"],
    },
  },
  {
    // 入口脚本、探针与测试允许 console（面向操作者的直接输出）
    files: [
      "scripts/**",
      "**/test/**",
      "test/**",
      "apps/*/src/main.ts",
      "apps/web-ui/**",
    ],
    rules: { "no-console": "off" },
  },
);
