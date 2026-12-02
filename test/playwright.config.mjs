import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const firstWebPort = Number(process.env.STUDY_BROWSER_WEB_PORT ?? 35173);
const firstApiPort = Number(process.env.STUDY_BROWSER_API_PORT ?? 33300);
// Separate fixture APIs keep one browser's requests from consuming the other's limit.
const browsers = [
  { name: 'chromium', device: 'Desktop Chrome' },
  { name: 'webkit', device: 'Desktop Safari' },
].map((browser, offset) => ({
  ...browser,
  origin: 'http://127.0.0.1:' + (firstWebPort + offset),
  env: {
    STUDY_BROWSER_WEB_PORT: String(firstWebPort + offset),
    STUDY_BROWSER_API_PORT: String(firstApiPort + offset),
  },
}));

export default defineConfig({
  testDir: './browser',
  outputDir: '../test-results',
  timeout: 25_000,
  expect: { timeout: 7_500 },
  forbidOnly: !!process.env.CI,
  workers: 2,
  reporter: 'list',
  use: {
    trace: 'retain-on-failure',
  },
  projects: browsers.map(({ name, device, origin }) => ({
    name,
    use: { ...devices[device], baseURL: origin, viewport: { width: 1366, height: 900 } },
  })),
  webServer: browsers.map(({ name, origin, env }) => ({
    name,
    env,
    command: 'node test/browser/serve.mjs',
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    url: origin + '/api/health',
    timeout: 180_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 12_000 },
  })),
});
