import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/chaos/**/*.test.ts'],
    globalSetup: ['tests/chaos/setup.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 60_000,
  },
});
