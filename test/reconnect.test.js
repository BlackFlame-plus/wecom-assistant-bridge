import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockWeComServer } from '../src/mock-server.js';
import { WeComClient } from '../src/wecom-client.js';
import { Cmd } from '../src/protocol.js';

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor timeout');
}

async function withMockClient(clientOptions, fn) {
  const mockWecom = new MockWeComServer({ port: 0 });
  await mockWecom.start();
  const client = new WeComClient({
    wsUrl: mockWecom.url,
    botId: 'test-bot',
    botSecret: 'test-secret',
    ...clientOptions,
  });
  try {
    return await fn({ mockWecom, client });
  } finally {
    client.disconnect();
    await mockWecom.stop();
  }
}

test('reconnects after clean WebSocket close', async () => {
  await withMockClient(
    {
      autoReconnect: true,
      reconnectBaseMs: 50,
      reconnectMaxMs: 200,
      heartbeatIntervalMs: 60_000,
      stallTimeoutMs: 60_000,
    },
    async ({ mockWecom, client }) => {
      const authCount = { n: 0 };
      const reconnectReasons = [];
      client.on('authenticated', () => {
        authCount.n += 1;
      });
      client.on('reconnecting', (info) => {
        reconnectReasons.push(info.reason);
      });

      client.connect();
      await waitFor(() => authCount.n >= 1);

      mockWecom.dropClients();
      await waitFor(() => authCount.n >= 2, { timeoutMs: 3000 });

      assert.ok(
        reconnectReasons.some((r) =>
          ['websocket_close', 'sdk_reconnect'].includes(r),
        ),
        `unexpected reasons: ${reconnectReasons.join(',')}`,
      );
      assert.equal(client.authenticated, true);
      assert.ok(
        mockWecom.received.filter((f) => f.cmd === Cmd.SUBSCRIBE).length >= 2,
      );
    },
  );
});

test('reconnects after disconnected_event', async () => {
  await withMockClient(
    {
      autoReconnect: true,
      reconnectBaseMs: 50,
      reconnectMaxMs: 200,
      heartbeatIntervalMs: 60_000,
      stallTimeoutMs: 60_000,
    },
    async ({ mockWecom, client }) => {
      const authCount = { n: 0 };
      const reconnectReasons = [];
      client.on('authenticated', () => {
        authCount.n += 1;
      });
      client.on('reconnecting', (info) => {
        reconnectReasons.push(info.reason);
      });

      client.connect();
      await waitFor(() => authCount.n >= 1);

      mockWecom.pushEvent({ eventtype: 'disconnected_event' });
      await waitFor(() => authCount.n >= 2, { timeoutMs: 3000 });

      assert.ok(
        reconnectReasons.some((r) =>
          ['disconnected_event', 'sdk_reconnect', 'websocket_close'].includes(r),
        ),
        `unexpected reasons: ${reconnectReasons.join(',')}`,
      );
      assert.equal(client.authenticated, true);
    },
  );
});

test('reconnects after silent stall (no ping ack / no inbound)', async () => {
  await withMockClient(
    {
      autoReconnect: true,
      reconnectBaseMs: 50,
      reconnectMaxMs: 200,
      heartbeatIntervalMs: 80,
      stallTimeoutMs: 150,
    },
    async ({ mockWecom, client }) => {
      mockWecom.silentToPing = true;

      const authCount = { n: 0 };
      const reconnectReasons = [];
      client.on('authenticated', () => {
        authCount.n += 1;
      });
      client.on('reconnecting', (info) => {
        reconnectReasons.push(info.reason);
      });

      client.connect();
      await waitFor(() => authCount.n >= 1);

      // After auth, mock stays silent to pings; SDK stall detector should tear down.
      await waitFor(() => authCount.n >= 2, { timeoutMs: 5000 });

      assert.ok(
        reconnectReasons.some((r) =>
          [
            'stall_no_inbound',
            'stall_ping_unacked',
            'sdk_reconnect',
            'websocket_close',
          ].includes(r),
        ),
        `unexpected reasons: ${reconnectReasons.join(',')}`,
      );
      assert.equal(client.authenticated, true);
    },
  );
});

test('disconnect() does not schedule reconnect', async () => {
  await withMockClient(
    {
      autoReconnect: true,
      reconnectBaseMs: 50,
      heartbeatIntervalMs: 60_000,
    },
    async ({ client }) => {
      const reconnectReasons = [];
      client.on('reconnecting', (info) => {
        reconnectReasons.push(info.reason);
      });

      const authed = new Promise((resolve) => client.once('authenticated', resolve));
      client.connect();
      await authed;
      client.disconnect();
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(reconnectReasons, []);
    },
  );
});
