import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "apps/control-plane/test/**/*.test.ts",
      "apps/runtime-host/test/**/*.test.ts",
      "apps/player-runtime/test/**/*.test.ts",
      "apps/web-ui/test/**/*.test.ts",
      "scripts/*/test/**/*.test.ts",
      "test/**/*.test.ts",
    ],
    environment: "node",
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
