import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockWeComServer, MockWebhookServer } from '../src/mock-server.js';
import { WeComClient } from '../src/wecom-client.js';
import { Bridge } from '../src/bridge.js';
import {
  Cmd,
  buildSubscribeFrame,
  buildRespondStreamFrame,
  buildPingFrame,
  buildSendMsgFrame,
  extractTextContent,
} from '../src/protocol.js';
import { redact } from '../src/logger.js';
import { parseReplyFile, replyFilePath } from '../src/reply-watcher.js';
import { loadConfig } from '../src/config.js';

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor timeout');
}

test('protocol frames use official command names and shapes', () => {
  const sub = buildSubscribeFrame({ botId: 'b', secret: 's', reqId: 'r1' });
  assert.equal(sub.cmd, Cmd.SUBSCRIBE);
  assert.equal(sub.body.bot_id, 'b');
  assert.equal(sub.body.secret, 's');

  const stream = buildRespondStreamFrame({
    reqId: 'cb1',
    streamId: 'st1',
    content: '收到，稍等',
    finish: false,
  });
  assert.equal(stream.cmd, Cmd.RESPOND_MSG);
  assert.equal(stream.body.msgtype, 'stream');
  assert.equal(stream.body.stream.id, 'st1');
  assert.equal(stream.body.stream.finish, false);
  assert.equal(stream.body.stream.content, '收到，稍等');

  const ping = buildPingFrame('p1');
  assert.equal(ping.cmd, Cmd.PING);

  const send = buildSendMsgFrame({
    chatid: 'u1',
    chatType: 1,
    content: 'async',
    reqId: 's1',
  });
  assert.equal(send.cmd, Cmd.SEND_MSG);
  assert.equal(send.body.chat_type, 1);
  assert.equal(send.body.msgtype, 'markdown');
});

test('extractTextContent reads text bodies', () => {
  assert.equal(
    extractTextContent({ msgtype: 'text', text: { content: 'hi' } }),
    'hi',
  );
  assert.equal(extractTextContent({ msgtype: 'image' }), '[image]');
});

test('logger redact hides secrets', () => {
  const cleaned = redact({
    botId: 'abc123secret',
    bot_secret: 'super-secret-value',
    webhookSenderKey: 'key-12345',
    request_id: 'req_ok',
  });
  assert.match(cleaned.botId, /\*\*\*/);
  assert.match(cleaned.bot_secret, /\*\*\*/);
  assert.match(cleaned.webhookSenderKey, /\*\*\*/);
  assert.equal(cleaned.request_id, 'req_ok');
  assert.doesNotMatch(JSON.stringify(cleaned), /super-secret-value/);
});

test('loadConfig defaults to mock mode and 20-minute reply timeout', () => {
  const cfg = loadConfig({
    cwd: process.cwd(),
    envPath: join(process.cwd(), '.env.does-not-exist'),
    overrides: {},
  });
  assert.equal(cfg.mode, 'mock');
  assert.equal(cfg.placeholderText, '收到，稍等');
  assert.equal(cfg.replyTimeoutMs, 1_200_000);
  assert.equal(cfg.autoReconnect, true);
  assert.equal(cfg.stallTimeoutMs, 90_000);
});

test('handoff flow: placeholder → webhook → reply file → final stream', async () => {
  const replyDir = mkdtempSync(join(tmpdir(), 'wecom-bridge-replies-'));
  const mockWecom = new MockWeComServer({ port: 0 });
  const mockWebhook = new MockWebhookServer({
    port: 0,
    expectedKey: 'test-sender-key',
  });

  await mockWecom.start();
  await mockWebhook.start();

  const client = new WeComClient({
    wsUrl: mockWecom.url,
    botId: 'test-bot',
    botSecret: 'test-secret',
    heartbeatIntervalMs: 60_000,
    autoReconnect: false,
  });

  const bridge = new Bridge({
    client,
    config: {
      mode: 'mock',
      webhookUrl: mockWebhook.url,
      webhookSenderKey: 'test-sender-key',
      replyDir,
      placeholderText: '收到，稍等',
      replyTimeoutMs: 5000,
    },
  });

  const sent = [];
  client.on('sent', (frame) => sent.push(frame));

  try {
    const authed = new Promise((resolve) => client.once('authenticated', resolve));
    bridge.start();
    client.connect();
    await authed;

    const reqId = 'req_test_handoff_001';
    mockWecom.pushUserMessage({
      reqId,
      content: '请帮我查一下',
      chattype: 'single',
      chatid: 'user_a',
      userid: 'user_a',
    });

    await waitFor(() => mockWebhook.requests.length >= 1);

    const webhookReq = mockWebhook.requests[0];
    assert.equal(webhookReq.keyMatches, true);
    assert.equal(webhookReq.body.request_id, reqId);
    assert.equal(webhookReq.body.content, '请帮我查一下');
    assert.equal(webhookReq.body.reply_file, replyFilePath(replyDir, reqId));

    await waitFor(() =>
      sent.some(
        (f) =>
          f.cmd === Cmd.RESPOND_MSG &&
          f.headers.req_id === reqId &&
          f.body.stream.finish === false &&
          f.body.stream.content === '收到，稍等',
      ),
    );

    const placeholder = sent.find(
      (f) =>
        f.cmd === Cmd.RESPOND_MSG &&
        f.headers.req_id === reqId &&
        f.body.stream.finish === false,
    );
    assert.ok(placeholder);
    const streamId = placeholder.body.stream.id;

    writeFileSync(
      replyFilePath(replyDir, reqId),
      JSON.stringify({
        request_id: reqId,
        content: '这是助手的最终答复',
      }),
      'utf8',
    );

    await waitFor(() =>
      sent.some(
        (f) =>
          f.cmd === Cmd.RESPOND_MSG &&
          f.headers.req_id === reqId &&
          f.body.stream.finish === true &&
          f.body.stream.content === '这是助手的最终答复',
      ),
    );

    const finalFrame = sent.find(
      (f) =>
        f.cmd === Cmd.RESPOND_MSG &&
        f.headers.req_id === reqId &&
        f.body.stream.finish === true,
    );
    assert.equal(finalFrame.body.stream.id, streamId);
    assert.equal(finalFrame.headers.req_id, reqId);

    await waitFor(() => mockWecom.findRespondFrames(reqId).length >= 2);
    const respondOnServer = mockWecom.findRespondFrames(reqId);
    assert.ok(respondOnServer.length >= 2);

    const parsed = parseReplyFile(replyFilePath(replyDir, reqId));
    assert.equal(parsed.request_id, reqId);
  } finally {
    bridge.stop();
    client.disconnect();
    await mockWecom.stop();
    await mockWebhook.stop();
    rmSync(replyDir, { recursive: true, force: true });
  }
});

test('reply watcher ignores file whose body request_id does not match', async () => {
  const replyDir = mkdtempSync(join(tmpdir(), 'wecom-bridge-mismatch-'));
  const { waitForReplyFile } = await import('../src/reply-watcher.js');

  const waitPromise = waitForReplyFile({
    replyDir,
    requestId: 'req_expected',
    timeoutMs: 400,
    pollMs: 40,
  });

  writeFileSync(
    replyFilePath(replyDir, 'req_expected'),
    JSON.stringify({ request_id: 'req_other', content: 'nope' }),
    'utf8',
  );

  await assert.rejects(() => waitPromise, /Timed out/);
  rmSync(replyDir, { recursive: true, force: true });
});
