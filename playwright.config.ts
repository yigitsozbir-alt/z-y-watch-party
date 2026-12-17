import { defineConfig, devices } from "@playwright/test";

// End-to-end tests run against a TEST build (NEXT_PUBLIC_ZY_TEST_MODE=1): a fake
// YouTube player and an in-browser transport stand in for YouTube and Supabase.
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    ...devices["iPhone 13"],
    browserName: "chromium",
    baseURL: "http://127.0.0.1:3100",
    trace: "off",
    deviceScaleFactor: 1,
  },
  webServer: {
    command: "npm run build:test && npm run start:test",
    url: "http://127.0.0.1:3100",
    reuseExistingServer: true,
    timeout: 300_000,
  },
});
