import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { API_PORT, API_URL, WEB_PORT, WEB_URL } from './e2e/config';

// Each run starts a fresh coverage log (e2e/contract.ts). Workers load this file too, so only
// the main process, which has no TEST_WORKER_INDEX, clears it. A `--list` run (the order guard
// in src/e2e-order.test.ts) runs no tests, so it keeps the last run's log.
if (process.env['TEST_WORKER_INDEX'] === undefined && !process.argv.includes('--list')) {
  rmSync(resolve(import.meta.dirname, 'e2e-results', 'coverage'), { recursive: true, force: true });
}

/** The Round 23 viewport sweep runs on its own width projects only, not at the default 1280. */
const VIEWPORT_SWEEP = /cross\/viewport-sweep\.spec\.ts$/;

/**
 * End-to-end suite for the web app against the LOCAL fake stack (not the staging suite
 * at the repo root). `webServer` builds the stack from scratch: e2e/stack.ts resets the
 * database, migrates, seeds and starts the API, then Vite serves the app and proxies
 * /api to it. Run with `npm run test:e2e`.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '*.spec.ts',
  outputDir: './e2e-results/output',
  timeout: 90_000,
  // The whole run: under the CI job's 90 min cap (.github/workflows/verify.yml), so a slow run
  // ends here with a report and artifacts instead of a cancelled job.
  globalTimeout: 80 * 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  reporter: [['list'], ['html', { outputFolder: './e2e-results/report', open: 'never' }]],
  use: {
    baseURL: WEB_URL,
    viewport: { width: 1280, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: VIEWPORT_SWEEP,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 900 },
        // The licence selfie is camera only (R10.1 L2.2): Chrome's fake camera, no prompt.
        launchOptions: {
          args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
        },
      },
    },
    // Only the viewport sweep runs at these widths; phone-390 also runs its landscape cases and
    // laptop-1024 its 200% zoom cases.
    {
      name: 'phone-390',
      testMatch: VIEWPORT_SWEEP,
      grepInvert: /@zoom/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
    {
      name: 'tablet-768',
      testMatch: VIEWPORT_SWEEP,
      grepInvert: /@zoom|@landscape/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 768, height: 1024 } },
    },
    {
      name: 'laptop-1024',
      testMatch: VIEWPORT_SWEEP,
      grepInvert: /@landscape/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1024, height: 768 } },
    },
    {
      name: 'webkit-390',
      testMatch: VIEWPORT_SWEEP,
      grepInvert: /@zoom|@landscape/,
      use: { ...devices['iPhone 13'] },
    },
  ],
  webServer: [
    {
      command: 'node --import tsx/esm e2e/stack.ts',
      url: `${API_URL}/api/v0/health`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: 'pipe',
      stderr: 'pipe',
    },
    {
      command: `npm run dev -- --port ${String(WEB_PORT)}`,
      url: WEB_URL,
      timeout: 60_000,
      reuseExistingServer: false,
      env: { SUAS_API_PORT: String(API_PORT) },
    },
  ],
});
