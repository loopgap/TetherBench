import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createGatewayServer } from '../apps/gateway/server.ts';
import { P4Bridge } from '../apps/gateway/p4-bridge.ts';
import { P4LinkError } from '../apps/gateway/p4-tblk.ts';

test('P4 PING reports typed transport failures without hiding them as internal errors', async () => {
  let code = 'p4_link_offline';
  const port = Object.assign(new PassThrough(), {
    isOpen: true,
    set(_options: unknown, done: (error: Error | null) => void) { done(null); },
    close(done?: (error: Error | null) => void): void { port.isOpen = false; port.destroy(); done?.(null); },
  });
  const bridge = new P4Bridge({
    ports: { async list() { return [{ path: 'P4' }]; }, async open() { return port; } },
    createClient: () => ({ async ping() { throw new P4LinkError(code, 'Link failure: ' + code); },
      async rpc() { throw new Error('Unexpected RPC'); }, close() {} }),
  });
  await bridge.connect('P4');
  const server = createGatewayServer({ p4Bridge: bridge });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    for (const [failure, status] of [
      ['p4_link_offline', 503], ['p4_disconnected', 503], ['p4_link_not_ready', 503],
      ['p4_timeout', 504], ['p4_link_timeout', 504], ['p4_link_busy', 409],
      ['p4_queue_full', 409], ['p4_frame_invalid', 502],
    ] as const) {
      code = failure;
      const response = await fetch(base + '/api/v1/p4/ping', { method: 'POST' });
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { error: { code, message: 'Link failure: ' + code } });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
