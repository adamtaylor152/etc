import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// .env for local runs (CI sets the variables directly); integration tests need DATABASE_URL. Never overrides.
if (existsSync(".env")) process.loadEnvFile(".env");

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  // 30s: the integration tests drive a real database, and 5s is too short on a busy machine.
  test: { include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"], environment: "node", testTimeout: 30_000, globalSetup: "tests/global-setup.ts" },
});
