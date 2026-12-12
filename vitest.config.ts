import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['{apps,packages}/*/{src,test,tests}/**/*.{test,spec}.{ts,tsx}'],
    environment: 'node',
  },
});
