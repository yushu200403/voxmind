import { defineConfig } from "vitest/config";

// 根 vitest.config.ts 未包含 scripts/*/test；本包测试用本配置运行：
// & $node $pnpm exec vitest run --config scripts/test-mc-client/vitest.config.ts
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    root: import.meta.dirname,
    environment: "node",
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
