import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  timeout: 20_000,
  retries: 0,
  workers: 1,
  use: {
    headless: true,
    baseURL: process.env.BASE_URL ?? 'http://127.0.0.1:4100',
  },
});
