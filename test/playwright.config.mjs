import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const port = Number(process.env.STUDY_BROWSER_WEB_PORT ?? 35173);
const origin = 'http://127.0.0.1:' + port;

export default defineConfig({
  testDir: './browser',
  outputDir: '../test-results',
  timeout: 25_000,
  expect: { timeout: 7_500 },
  forbidOnly: !!process.env.CI,
  workers: 2,
  reporter: 'list',
  use: {
    baseURL: origin,
    viewport: { width: 1366, height: 900 },
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } } },
    { name: 'webkit', use: { ...devices['Desktop Safari'], viewport: { width: 1366, height: 900 } } },
  ],
  webServer: {
    command: 'node test/browser/serve.mjs',
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    url: origin + '/api/health',
    timeout: 180_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 12_000 },
  },
});
