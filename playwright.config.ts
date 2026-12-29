import { defineConfig } from '@playwright/test';

/**
 * Playwright E2E configuration for Biddalok (browser/PWA build over `dist/`).
 *
 * Prerequisites:
 *   npm run build          (creates dist/ from the current source)
 *   npx playwright install chromium   (one-time browser download)
 *
 * Run:
 *   npm run test:e2e       (builds, then runs the suite)
 *   npx playwright test    (runs against the existing dist/ build)
 *
 * Tests use only synthetic data, a fresh browser context per test (isolated
 * IndexedDB state) and no external network access.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    viewport: { width: 1440, height: 900 },
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  webServer: {
    command: 'node scripts/e2e-static-server.cjs',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: true,
    timeout: 30_000,
    env: {
      E2E_PORT: '4173',
      E2E_HOST: '127.0.0.1',
    },
  },
});
