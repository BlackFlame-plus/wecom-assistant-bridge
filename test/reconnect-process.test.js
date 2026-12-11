import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MockWeComServer, MockWebhookServer } from '../src/mock-server.js';

test('live process stays alive and reconnects after a silent stall', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wecom-proc-'));
  const mockWecom = new MockWeComServer({ port: 0 });
  const mockWebhook = new MockWebhookServer({ port: 0, expectedKey: 'k' });
  await mockWecom.start();
  await mockWebhook.start();
  mockWecom.silentToPing = true;

  const child = spawn(process.execPath, [resolve('src/index.js'), '--mode', 'live'], {
    env: {
      ...process.env,
      WECOM_ALLOW_LIVE: '1',
      WECOM_BOT_ID: 'b',
      WECOM_BOT_SECRET: 's',
      WECOM_WS_URL: mockWecom.url,
      WEBHOOK_URL: mockWebhook.url,
      WEBHOOK_SENDER_KEY: 'k',
      HEARTBEAT_INTERVAL_MS: '80',
      WECOM_STALL_TIMEOUT_MS: '200',
      WECOM_RECONNECT_BASE_MS: '50',
      REPLY_DIR: join(root, 'replies'),
      OUTBOX_DIR: join(root, 'outbox'),
      CONVERSATIONS_DIR: join(root, 'conversations'),
      PENDING_DIR: join(root, 'pending'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  let exited = false;
  child.on('exit', () => (exited = true));

  try {
    const start = Date.now();
    while (Date.now() - start < 8000) {
      const auths = out.split('Authenticated (subscribe ack)').length - 1;
      if (auths >= 2 || exited) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const auths = out.split('Authenticated (subscribe ack)').length - 1;
    assert.equal(exited, false, `process exited:\n${out}`);
    assert.ok(auths >= 2, `expected reconnect + re-auth, got ${auths}:\n${out}`);
  } finally {
    child.kill('SIGTERM');
    await mockWecom.stop();
    await mockWebhook.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
