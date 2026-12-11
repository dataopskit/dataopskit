import { expect, it } from 'vitest';
import { catalogDescription } from './catalog-copy.ts';
import { LIVE_TOOLS } from './registry.ts';

it('has concise, complete card copy for every live tool', () => {
  for (const { id } of LIVE_TOOLS) {
    const description = catalogDescription(id);
    expect(description, id).toMatch(/^[^…]+\.$/);
    expect(description?.length, id).toBeLessThanOrEqual(85);
  }
  expect(catalogDescription('unknown')).toBeUndefined();
});
