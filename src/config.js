import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_WS_URL } from './protocol.js';

function parseEnvFile(filePath) {
  if (!existsSync(filePath)) return {};
  const out = {};
  const text = readFileSync(filePath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function pick(sources, keys, fallback) {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (value !== undefined && value !== null && String(value).trim() !== '') {
        return value;
      }
    }
  }
  return fallback;
}

function toInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Load config from (lowest → highest priority):
 * config.example defaults, optional JSON file, optional .env file, process.env, CLI overrides.
 */
export function loadConfig(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const envPath = resolve(cwd, options.envPath ?? '.env');
  const fileEnv = parseEnvFile(envPath);

  const configPath =
    options.configPath ||
    process.env.CONFIG_PATH ||
    fileEnv.CONFIG_PATH ||
    (existsSync(resolve(cwd, 'config.local.json'))
      ? resolve(cwd, 'config.local.json')
      : existsSync(resolve(cwd, 'config.json'))
        ? resolve(cwd, 'config.json')
        : null);

  let fileConfig = {};
  if (configPath && existsSync(configPath)) {
    fileConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  }

  const sources = [options.overrides ?? {}, process.env, fileEnv, fileConfig];

  const mode = String(
    pick(sources, ['WECOM_MODE', 'mode'], 'mock'),
  ).toLowerCase();

  const config = {
    mode: mode === 'live' ? 'live' : 'mock',
    botId: String(pick(sources, ['WECOM_BOT_ID', 'botId', 'bot_id'], '')),
    botSecret: String(
      pick(sources, ['WECOM_BOT_SECRET', 'botSecret', 'bot_secret', 'secret'], ''),
    ),
    wsUrl: String(pick(sources, ['WECOM_WS_URL', 'wsUrl', 'ws_url'], DEFAULT_WS_URL)),
    webhookUrl: String(pick(sources, ['WEBHOOK_URL', 'webhookUrl', 'webhook_url'], '')),
    webhookSenderKey: String(
      pick(
        sources,
        ['WEBHOOK_SENDER_KEY', 'webhookSenderKey', 'webhook_sender_key'],
        '',
      ),
    ),
    replyDir: resolve(
      cwd,
      String(pick(sources, ['REPLY_DIR', 'replyDir', 'reply_dir'], './replies')),
    ),
    outboxDir: resolve(
      cwd,
      String(pick(sources, ['OUTBOX_DIR', 'outboxDir', 'outbox_dir'], './outbox')),
    ),
    conversationsDir: resolve(
      cwd,
      String(
        pick(
          sources,
          ['CONVERSATIONS_DIR', 'conversationsDir', 'conversations_dir'],
          './conversations',
        ),
      ),
    ),
    pendingDir: resolve(
      cwd,
      String(pick(sources, ['PENDING_DIR', 'pendingDir', 'pending_dir'], './pending')),
    ),
    placeholderText: String(
      pick(sources, ['PLACEHOLDER_TEXT', 'placeholderText'], '收到，稍等'),
    ),
    welcomeText: String(
      pick(sources, ['WELCOME_TEXT', 'welcomeText', 'welcome_text'], ''),
    ),
    welcomeCard: (() => {
      const raw = pick(
        sources,
        ['WELCOME_CARD_JSON', 'welcomeCard', 'welcome_card'],
        '',
      );
      if (!raw) return null;
      if (typeof raw === 'object') return raw;
      try {
        return JSON.parse(String(raw));
      } catch {
        return null;
      }
    })(),
    heartbeatIntervalMs: toInt(
      pick(sources, ['HEARTBEAT_INTERVAL_MS', 'heartbeatIntervalMs'], 30000),
      30000,
    ),
    replyTimeoutMs: toInt(
      pick(sources, ['REPLY_TIMEOUT_MS', 'replyTimeoutMs'], 1_200_000),
      1_200_000,
    ),
    autoReconnect: String(
      pick(sources, ['WECOM_AUTO_RECONNECT', 'autoReconnect'], 'true'),
    ).toLowerCase() !== 'false',
    stallTimeoutMs: toInt(
      pick(sources, ['WECOM_STALL_TIMEOUT_MS', 'stallTimeoutMs'], 90000),
      90000,
    ),
    reconnectBaseMs: toInt(
      pick(sources, ['WECOM_RECONNECT_BASE_MS', 'reconnectBaseMs'], 1000),
      1000,
    ),
    reconnectMaxMs: toInt(
      pick(sources, ['WECOM_RECONNECT_MAX_MS', 'reconnectMaxMs'], 30000),
      30000,
    ),
    mockWsPort: toInt(pick(sources, ['MOCK_WS_PORT', 'mockWsPort'], 0), 0),
    mockWebhookPort: toInt(
      pick(sources, ['MOCK_WEBHOOK_PORT', 'mockWebhookPort'], 0),
      0,
    ),
    configPath: configPath ?? null,
    cwd,
  };

  return config;
}

export function assertLiveConfig(config) {
  if (!config.botId || !config.botSecret) {
    throw new Error(
      'Live mode requires WECOM_BOT_ID and WECOM_BOT_SECRET (or botId/botSecret in config).',
    );
  }
  if (!config.webhookUrl) {
    throw new Error('Live mode requires WEBHOOK_URL.');
  }
}
