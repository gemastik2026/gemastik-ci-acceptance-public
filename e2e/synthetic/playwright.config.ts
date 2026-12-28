import path from "node:path";
import process from "node:process";
import { defineConfig } from "playwright/test";

const reportDir = process.env["E2E_REPORT_DIR"]
  ? path.resolve(process.env["E2E_REPORT_DIR"])
  : path.resolve(import.meta.dirname, "..", "..", "test-results", "e2e-synthetic");

export default defineConfig({
  testDir: path.resolve(import.meta.dirname, "tests"),
  outputDir: path.join(reportDir, "artifacts"),
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"], ["json", { outputFile: path.join(reportDir, "playwright.json") }]],
  use: {
    headless: true,
    locale: "id-ID",
    viewport: { width: 1440, height: 1000 },
    actionTimeout: 20_000,
    navigationTimeout: 60_000,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "off",
  },
});
