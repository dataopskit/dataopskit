import { createServer } from 'node:net';
import { once } from 'node:events';

export async function previewPort(override?: string): Promise<string> {
  if (override !== undefined) {
    if (!/^\d+$/.test(override) || Number(override) < 1024 || Number(override) > 65535) {
      throw new Error('PW_PORT must be a port number from 1024 to 65535, not "' + override + '".');
    }
    return String(Number(override));
  }

  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No IPv4 preview port was allocated.');
    return String(address.port);
  } finally {
    server.close();
    await once(server, 'close');
  }
}
