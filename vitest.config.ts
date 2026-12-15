import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/core/src/**/*.test.ts',
      'packages/charts/src/**/*.test.{ts,tsx}',
      'packages/ui/src/**/*.test.{ts,tsx}',
      'packages/engines/src/**/*.test.ts',
      'packages/engines/scripts/**/*.test.ts',
      'apps/site/worker/**/*.test.ts',
      'apps/site/src/lib/**/*.test.ts',
      'packages/tools/**/*.test.ts',
      'tests/*.test.ts',
    ],
    environment: 'node',
  },
});
