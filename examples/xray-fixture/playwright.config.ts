import { defineConfig, devices } from '@playwright/test';

// The webServer is launched by Playwright; XRAY_DEMO_MODE selects the backend
// behaviour for the run (healthy | error | schema-change).
export default defineConfig({
  testDir: './tests',
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:879',
    ...devices['Desktop Chrome'],
    headless: true,
  },
  webServer: {
    command: 'node server.mjs',
    url: 'http://localhost:879',
    reuseExistingServer: false,
    env: { XRAY_DEMO_MODE: process.env.XRAY_DEMO_MODE ?? 'healthy' },
  },
});
