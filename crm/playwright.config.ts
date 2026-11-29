// Browser tests: drive the production build in Chromium against a throwaway database.
// `pnpm build` first, then `pnpm e2e` (DATABASE_URL must point at a migrated, seeded test database; never the real one).
import { defineConfig, devices } from "@playwright/test";

const PORT = 4014;
const baseURL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  // One server, one database: tests that create rows run in order inside their file; files run side by side.
  fullyParallel: false,
  workers: process.env.CI ? 2 : 3,
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  timeout: 60_000, // a busy machine, not a slow page
  expect: { timeout: 20_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  // The business's zone: the calendar draws times in the browser's zone, and CI runners are on UTC.
  use: { baseURL, trace: "retain-on-failure", ...devices["Desktop Chrome"], timezoneId: "America/Edmonton" },
  webServer: {
    command: `pnpm exec next start -p ${PORT} -H 127.0.0.1`,
    url: `${baseURL}/login`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    // Never send mail or run the scheduler from a test server; links in emails point back here.
    env: { CRON_DISABLED: "1", APP_URL: baseURL, MEDIA_SIGNING_SECRET: process.env.MEDIA_SIGNING_SECRET ?? "e2e-only-signing-secret-not-for-real-use" },
  },
});
