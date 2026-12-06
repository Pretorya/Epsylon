import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "text"],
      // Floor near the level measured on 2026-12-06 (84.4 % lines, 73.6 % branches,
      // 93.5 % functions). Raise it when coverage improves; never lower it to merge.
      thresholds: {
        lines: 80,
        statements: 80,
        branches: 70,
        functions: 90,
      },
    },
  },
});
