import { defineConfig, devices } from '@playwright/test';

// The tests use the built site, as visitors get it: run "npm run build" first.
// E2E_DEV=1 uses the development server instead. It needs no build, but it has no
// offline mode.
const isDev = process.env.E2E_DEV === '1';
// Not the port of "npm run preview", so that a site someone has open is left alone.
const port = Number(process.env.E2E_PORT ?? 4174);
const viewport = { width: 1400, height: 1000 };

export default defineConfig({
  testDir: './e2e',
  outputDir: './e2e/.results',
  // Text recognition takes a while, most of all the first time, when it loads its engine.
  timeout: 300_000,
  expect: { timeout: 20_000 },
  // One at a time: text recognition already uses all cores.
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${port}`,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'], viewport } },
    { name: 'webkit', use: { ...devices['Desktop Safari'], viewport } },
  ],
  webServer: {
    command: `npx vite ${isDev ? '' : 'preview '}--port ${port} --strictPort`,
    url: `http://localhost:${port}/`,
    reuseExistingServer: true,
    timeout: 180_000,
  },
});
