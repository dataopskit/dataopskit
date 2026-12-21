import { once } from 'node:events';
import { createServer } from 'node:net';
import { expect, it } from 'vitest';
import { previewPort } from './preview-port.ts';

it('gets a free loopback port and releases it for Wrangler', async () => {
  const port = Number(await previewPort());
  expect(port).toBeGreaterThanOrEqual(1024);
  const server = createServer().listen(port, '127.0.0.1');
  await once(server, 'listening');
  server.close();
});

it('respects explicit ports and rejects invalid overrides', async () => {
  expect(await previewPort('8797')).toBe('8797');
  for (const port of ['', '0', '1023', '65536', '1e4', '8787;echo']) {
    await expect(previewPort(port)).rejects.toThrow('PW_PORT');
  }
});
