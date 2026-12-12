import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  workers: 1,
  expect: { timeout: 10_000 },
  timeout: 45_000,
  forbidOnly: !!process.env.CI,
});
