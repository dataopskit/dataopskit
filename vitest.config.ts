import { UnitTimings } from './tests/timing-report.ts';
import { availableParallelism } from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    ...(process.env.GITHUB_STEP_SUMMARY || process.env.DOK_TEST_SUMMARY
      ? { reporters: [...configDefaults.reporters, new UnitTimings()] } : {}),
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
    // Locally, use at most 5 workers, so tests that start DuckDB don't time out when other work
    // shares the machine. Never more than Vitest's own default, one fewer than the cores. Keep CI's
    // default unchanged and allow CLI --maxWorkers=N to override.
    ...(process.env.CI ? {} : { maxWorkers: Math.min(5, Math.max(1, availableParallelism() - 1)) }),
  },
});
