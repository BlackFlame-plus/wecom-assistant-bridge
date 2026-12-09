import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  writeFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockWeComServer, MockWebhookServer } from '../src/mock-server.js';
import { WeComClient } from '../src/wecom-client.js';
import { Bridge } from '../src/bridge.js';
import { ConversationStore } from '../src/conversations.js';
import { OutboxSender } from '../src/outbox.js';
import { Cmd } from '../src/protocol.js';

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor timeout');
}

function writeOutbox(dir, name, data) {
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(data), 'utf8');
  renameSync(tmp, join(dir, name));
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'wecom-outbox-'));
  const dirs = {
    root,
    replies: join(root, 'replies'),
    outbox: join(root, 'outbox'),
    conversations: join(root, 'conversations'),
    pending: join(root, 'pending'),
  };
  const mockWecom = new MockWeComServer({ port: 0 });
  const mockWebhook = new MockWebhookServer({ port: 0, expectedKey: 'k' });
  await mockWecom.start();
  await mockWebhook.start();
  const client = new WeComClient({
    wsUrl: mockWecom.url,
    botId: 'b',
    botSecret: 's',
    heartbeatIntervalMs: 60_000,
    autoReconnect: false,
  });
  const conversations = new ConversationStore({
    dir: dirs.conversations,
    pendingDir: dirs.pending,
  });
  const bridge = new Bridge({
    client,
    config: {
      mode: 'mock',
      webhookUrl: mockWebhook.url,
      webhookSenderKey: 'k',
      replyDir: dirs.replies,
      placeholderText: '收到，稍等',
      replyTimeoutMs: 5000,
    },
    conversations,
  });
  const outbox = new OutboxSender({
    client,
    conversations,
    outboxDir: dirs.outbox,
    pollMs: 50,
    ackTimeoutMs: 3000,
  });
  const authed = new Promise((r) => client.once('authenticated', r));
  bridge.start();
  client.connect();
  await authed;
  outbox.start();
  return {
    ...dirs,
    mockWecom,
    client,
    conversations,
    outboxSender: outbox,
    async close() {
      outbox.stop();
      bridge.stop();
      client.disconnect();
      await mockWecom.stop();
      await mockWebhook.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function sendMsgFrames(mock) {
  return mock.received.filter((f) => f.cmd === Cmd.SEND_MSG);
}

test('inbound single chat is recorded; outbox "last" pushes aibot_send_msg to that user', async () => {
  const t = await setup();
  try {
    t.mockWecom.pushUserMessage({
      reqId: 'req_single_1',
      content: '测试',
      chattype: 'single',
      chatid: undefined,
      userid: 'user_A',
    });
    await waitFor(() => t.conversations.getLast() !== null);
    const last = t.conversations.getLast();
    assert.equal(last.send_chatid, 'user_A');
    assert.equal(last.chat_type, 1);

    // Finish the normal reply so the stream is closed, like the real case.
    writeFileSync(
      join(t.replies, 'req_single_1.json'),
      JSON.stringify({ request_id: 'req_single_1', content: '收到' }),
    );

    writeOutbox(t.outbox, 'o1.json', { to: 'last', content: '补充一条' });
    await waitFor(() => existsSync(join(t.outbox, 'sent', 'o1.json')));

    const frames = sendMsgFrames(t.mockWecom);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].body.chatid, 'user_A');
    assert.equal(frames[0].body.chat_type, 1);
    assert.equal(frames[0].body.markdown.content, '补充一条');

    const result = JSON.parse(readFileSync(join(t.outbox, 'sent', 'o1.json'), 'utf8'));
    assert.equal(result.result.ok, true);
  } finally {
    await t.close();
  }
});

test('outbox can target a specific earlier request_id from pending records', async () => {
  const t = await setup();
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(t.pending, { recursive: true });
    writeFileSync(
      join(t.pending, 'old_req.json'),
      JSON.stringify({
        request_id: 'old_req',
        chattype: 'single',
        chatid: null,
        from_userid: 'user_old',
        received_at: new Date().toISOString(),
      }),
    );
    writeOutbox(t.outbox, 'o2.json', { to: 'old_req', content: '再发一条' });
    await waitFor(() => existsSync(join(t.outbox, 'sent', 'o2.json')));
    const frames = sendMsgFrames(t.mockWecom);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].body.chatid, 'user_old');
  } finally {
    await t.close();
  }
});

test('unknown target goes to failed and nothing is sent', async () => {
  const t = await setup();
  try {
    writeOutbox(t.outbox, 'o3.json', { to: 'no_such_request', content: 'x' });
    await waitFor(() => existsSync(join(t.outbox, 'failed', 'o3.json')));
    assert.equal(sendMsgFrames(t.mockWecom).length, 0);
    const r = JSON.parse(readFileSync(join(t.outbox, 'failed', 'o3.json'), 'utf8'));
    assert.equal(r.result.ok, false);
  } finally {
    await t.close();
  }
});

test('target older than 24h goes to failed without sending', async () => {
  const t = await setup();
  try {
    t.conversations.record({
      request_id: 'stale_req',
      chattype: 'single',
      from_userid: 'user_stale',
      received_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
    });
    writeOutbox(t.outbox, 'o4.json', { to: 'stale_req', content: 'x' });
    await waitFor(() => existsSync(join(t.outbox, 'failed', 'o4.json')));
    assert.equal(sendMsgFrames(t.mockWecom).length, 0);
  } finally {
    await t.close();
  }
});

test('group chat target uses group chatid with chat_type 2', async () => {
  const t = await setup();
  try {
    t.mockWecom.pushUserMessage({
      reqId: 'req_group_1',
      content: '@bot hi',
      chattype: 'group',
      chatid: 'group_G',
      userid: 'user_B',
    });
    await waitFor(() => t.conversations.getByRequest('req_group_1') !== null);
    writeOutbox(t.outbox, 'o5.json', { to: 'req_group_1', content: '群里补一句' });
    await waitFor(() => existsSync(join(t.outbox, 'sent', 'o5.json')));
    const frames = sendMsgFrames(t.mockWecom);
    assert.equal(frames[0].body.chatid, 'group_G');
    assert.equal(frames[0].body.chat_type, 2);
  } finally {
    await t.close();
  }
});
