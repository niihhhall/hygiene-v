import { defineConfig } from "vitest/config";

/** Coverage bar from docs/CONSTRAINTS.md — do not lower without a dated entry there. */
const AGENTS_AND_SHARED = { lines: 90, branches: 85 };
const SERVICES = { lines: 70 };

export default defineConfig({
  test: {
    projects: ["apps/*", "packages/*"],
    coverage: {
      provider: "v8",
      include: ["apps/worker/src/**/*.ts", "packages/shared/src/**/*.ts"],
      exclude: ["**/*.test.ts", "**/index.ts", "**/types/**"],
      thresholds: {
        "apps/worker/src/agents/**": AGENTS_AND_SHARED,
        "packages/shared/src/**": AGENTS_AND_SHARED,
        "apps/worker/src/services/**": SERVICES,
        "apps/worker/src/pipeline/**": SERVICES,
      },
    },
  },
});
