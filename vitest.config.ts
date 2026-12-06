import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "text"],
      // Floor near the level measured after #76 (89.1 % lines, 79.3 % branches,
      // 95.8 % functions). Raise it when coverage improves; never lower it to merge.
      thresholds: {
        lines: 85,
        statements: 85,
        branches: 75,
        functions: 92,
      },
    },
  },
});
