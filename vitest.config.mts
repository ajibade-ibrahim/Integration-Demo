import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Property tests run 100+ cases each and the suite now shares one Postgres
    // schema across more integration files; 20s was too tight under the full
    // suite's parallelism even though each file passes alone.
    testTimeout: 60_000,
    setupFiles: ["tests/setup.ts"],
    // Builds the throwaway Postgres schema the repository tests use.
    globalSetup: ["tests/global-setup.ts"],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
});
