#!/usr/bin/env node
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, assertLiveConfig } from './config.js';
import { WeComClient } from './wecom-client.js';
import { Bridge } from './bridge.js';
import { MockWeComServer, MockWebhookServer } from './mock-server.js';
import { createLogger } from './logger.js';
import { ConversationStore } from './conversations.js';
import { OutboxSender } from './outbox.js';

function parseArgs(argv) {
  const out = { mode: null, help: false, demoMessage: '你好，这是一条模拟消息' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--mode' && argv[i + 1]) {
      out.mode = argv[++i];
    } else if (arg.startsWith('--mode=')) {
      out.mode = arg.slice('--mode='.length);
    } else if (arg === '--demo-message' && argv[i + 1]) {
      out.demoMessage = argv[++i];
    }
  }
  return out;
}

function printHelp() {
  console.log(`wecom-assistant-bridge

Usage:
  node src/index.js --mode mock     # local fake WeCom + optional mock webhook (default)
  node src/index.js --mode live     # real WeCom (needs WECOM_ALLOW_LIVE=1 + credentials)

Full capability / webhook / reply / outbox contracts: see README.md

Key env (see .env.example):
  WECOM_MODE, WECOM_BOT_ID, WECOM_BOT_SECRET, WECOM_ALLOW_LIVE,
  WEBHOOK_URL, WEBHOOK_SENDER_KEY, REPLY_DIR, OUTBOX_DIR,
  PLACEHOLDER_TEXT, WELCOME_TEXT, WELCOME_CARD_JSON

Passive reply file:
  <REPLY_DIR>/<request_id>.json
  { "request_id": "<req_id>", "content": "..." }
  Also: template_card | image|file|voice|video + media_id

Proactive outbox:
  <OUTBOX_DIR>/*.json  →  aibot_send_msg (to: last | request_id | chatid)

Safety:
  Default mode is mock. Live kicks any other long connection for the same bot.
`);
}

async function runMock(config, args) {
  const logger = createLogger('dry-run');
  const mockWecom = new MockWeComServer({
    port: config.mockWsPort || 0,
    logger: createLogger('mock-wecom'),
  });
  await mockWecom.start();

  let mockWebhook = null;
  let webhookUrl = config.webhookUrl;
  let webhookKey = config.webhookSenderKey;

  if (!webhookUrl) {
    webhookKey = webhookKey || 'mock-sender-key';
    mockWebhook = new MockWebhookServer({
      port: config.mockWebhookPort || 0,
      expectedKey: webhookKey,
      logger: createLogger('mock-webhook'),
    });
    await mockWebhook.start();
    webhookUrl = mockWebhook.url;
    logger.info('Started local mock webhook', { host: '127.0.0.1' });
  }

  const runtimeConfig = {
    ...config,
    mode: 'mock',
    wsUrl: mockWecom.url,
    botId: config.botId || 'mock-bot-id',
    botSecret: config.botSecret || 'mock-bot-secret',
    webhookUrl,
    webhookSenderKey: webhookKey,
  };

  mkdirSync(runtimeConfig.replyDir, { recursive: true });

  const client = new WeComClient({
    wsUrl: runtimeConfig.wsUrl,
    botId: runtimeConfig.botId,
    botSecret: runtimeConfig.botSecret,
    heartbeatIntervalMs: runtimeConfig.heartbeatIntervalMs,
    // Dry-run is a one-shot demo; do not keep reconnecting after teardown.
    autoReconnect: false,
    logger: createLogger('wecom'),
  });

  const bridge = new Bridge({
    client,
    config: runtimeConfig,
    logger: createLogger('bridge'),
  });

  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Dry-run timed out waiting for final reply'));
    }, 15000);

    client.on('authenticated', () => {
      logger.info('Mock subscribe authenticated');
      // Simulate inbound WeCom user message shortly after auth.
      setTimeout(() => {
        const inbound = mockWecom.pushUserMessage({
          content: args.demoMessage,
          chattype: 'single',
          chatid: 'user_demo',
          userid: 'user_demo',
        });
        logger.info('Mock pushed aibot_msg_callback', {
          req_id: inbound.headers.req_id,
        });

        // Simulate the other assistant writing a reply file after webhook.
        const maybeWriteReply = () => {
          const last = mockWebhook?.requests?.at?.(-1);
          const requestId =
            last?.body?.request_id || inbound.headers.req_id;
          if (!requestId) return;
          if (mockWebhook && mockWebhook.requests.length === 0) {
            setTimeout(maybeWriteReply, 50);
            return;
          }
          const replyPath = path.resolve(
            runtimeConfig.replyDir,
            `${requestId}.json`,
          );
          writeFileSync(
            replyPath,
            JSON.stringify(
              {
                request_id: requestId,
                content: `【模拟助手回复】已收到：${args.demoMessage}`,
              },
              null,
              2,
            ),
            'utf8',
          );
          logger.info('Wrote mock assistant reply file', { request_id: requestId });
        };

        // If using external webhook, still write a reply after a short delay
        // using the inbound req_id so dry-run can complete locally.
        setTimeout(() => {
          if (mockWebhook) {
            maybeWriteReply();
          } else {
            const requestId = inbound.headers.req_id;
            const replyPath = path.resolve(
              runtimeConfig.replyDir,
              `${requestId}.json`,
            );
            writeFileSync(
              replyPath,
              JSON.stringify(
                {
                  request_id: requestId,
                  content: `【模拟助手回复】已收到：${args.demoMessage}`,
                },
                null,
                2,
              ),
              'utf8',
            );
            logger.info('Wrote mock assistant reply file', { request_id: requestId });
          }
        }, 150);
      }, 100);
    });

    client.on('sent', (frame) => {
      if (
        frame.cmd === 'aibot_respond_msg' &&
        frame.body?.stream?.finish === true
      ) {
        clearTimeout(timer);
        resolve({
          inboundReqId: frame.headers.req_id,
          finalContent: frame.body.stream.content,
          respondFrames: mockWecom.findRespondFrames(frame.headers.req_id),
          webhookRequests: mockWebhook?.requests ?? null,
        });
      }
    });

    client.on('error', reject);
  });

  bridge.start();
  client.connect();

  try {
    const result = await done;
    logger.info('Dry-run handoff completed', {
      req_id: result.inboundReqId,
      respond_count: result.respondFrames.length,
      webhook_posts: result.webhookRequests?.length ?? '(external)',
      final_chars: result.finalContent.length,
    });
    console.log('\nDry-run OK');
    console.log(`- placeholder then final stream for req_id=${result.inboundReqId}`);
    console.log(`- final content: ${result.finalContent}`);
    if (result.webhookRequests) {
      console.log(`- mock webhook received ${result.webhookRequests.length} POST(s)`);
    }
    return 0;
  } finally {
    bridge.stop();
    client.disconnect();
    await mockWecom.stop();
    if (mockWebhook) await mockWebhook.stop();
  }
}

async function runLive(config) {
  const logger = createLogger('live');
  assertLiveConfig(config);

  // Hard safety: refuse unless explicitly opted in. Prevents accidental kick
  // of an existing WorkBuddy / other long connection.
  if (process.env.WECOM_ALLOW_LIVE !== '1') {
    throw new Error(
      'Refusing live WeCom connection. Set WECOM_ALLOW_LIVE=1 only when you intend to take over the bot long connection.',
    );
  }

  logger.warn(
    'Live mode enabled. This will connect to WeCom and kick any existing long connection for this bot.',
  );

  const client = new WeComClient({
    wsUrl: config.wsUrl,
    botId: config.botId,
    botSecret: config.botSecret,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    autoReconnect: config.autoReconnect,
    stallTimeoutMs: config.stallTimeoutMs,
    reconnectBaseMs: config.reconnectBaseMs,
    reconnectMaxMs: config.reconnectMaxMs,
    logger: createLogger('wecom'),
  });
  const conversations = new ConversationStore({
    dir: config.conversationsDir,
    pendingDir: config.pendingDir,
    logger: createLogger('conversations'),
  });
  const imported = conversations.backfillFromPending();
  if (imported > 0) {
    logger.info('Imported earlier conversations from pending', { count: imported });
  }

  const bridge = new Bridge({
    client,
    config,
    logger: createLogger('bridge'),
    conversations,
  });
  bridge.start();

  const outbox = new OutboxSender({
    client,
    conversations,
    outboxDir: config.outboxDir,
    logger: createLogger('outbox'),
  });
  outbox.start();

  client.on('reconnecting', (info) => {
    logger.info('Live client reconnect scheduled', info);
  });

  client.connect();

  const shutdown = () => {
    logger.info('Shutting down');
    outbox.stop();
    bridge.stop();
    client.disconnect();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }

  const overrides = {};
  if (args.mode) overrides.WECOM_MODE = args.mode;
  const config = loadConfig({ overrides });

  if (config.mode === 'live') {
    await runLive(config);
    return undefined; // stays running
  }

  return runMock(config, args);
}

main()
  .then((code) => {
    if (typeof code === 'number') process.exit(code);
  })
  .catch((err) => {
    console.error(`[fatal] ${err.message}`);
    process.exit(1);
  });
