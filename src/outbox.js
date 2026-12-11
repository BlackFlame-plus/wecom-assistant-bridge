import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { createLogger } from './logger.js';
import { isAckOk } from './protocol.js';
import { WINDOW_MS } from './conversations.js';

function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function isCandidate(name) {
  return (
    name &&
    name.endsWith('.json') &&
    !name.startsWith('.') &&
    !name.endsWith('.tmp')
  );
}

/**
 * Watches <outboxDir>/*.json and proactively pushes each one with
 * aibot_send_msg over the existing long connection.
 *
 * Outbox file:
 *   { "to": "last" | "<request_id>", "content": "..." }
 *   or explicit { "chatid": "...", "chat_type": 1|2, "content": "..." }
 *
 * Result: moved to outbox/sent/ or outbox/failed/ with a result block.
 */
export class OutboxSender {
  constructor({
    client,
    conversations,
    outboxDir,
    pollMs = 500,
    ackTimeoutMs = 15_000,
    windowMs = WINDOW_MS,
    logger = createLogger('outbox'),
  }) {
    this.client = client;
    this.conversations = conversations;
    this.outboxDir = outboxDir;
    this.sentDir = join(outboxDir, 'sent');
    this.failedDir = join(outboxDir, 'failed');
    this.pollMs = pollMs;
    this.ackTimeoutMs = ackTimeoutMs;
    this.windowMs = windowMs;
    this.logger = logger;
    this.watcher = null;
    this.pollTimer = null;
    this.queue = Promise.resolve();
    this.inFlight = new Set();
  }

  start() {
    ensureDir(this.outboxDir);
    ensureDir(this.sentDir);
    ensureDir(this.failedDir);
    try {
      this.watcher = watch(this.outboxDir, { persistent: false }, () => this.scan());
    } catch (err) {
      this.logger.warn('fs.watch unavailable for outbox; polling only', {
        error: err.message,
      });
    }
    this.pollTimer = setInterval(() => this.scan(), this.pollMs);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
    this.logger.info('Outbox watching for proactive sends', {
      outbox_dir: this.outboxDir,
    });
    this.scan();
  }

  stop() {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  scan() {
    let names = [];
    try {
      names = readdirSync(this.outboxDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!isCandidate(name)) continue;
      const file = join(this.outboxDir, name);
      if (this.inFlight.has(file)) continue;
      this.inFlight.add(file);
      this.queue = this.queue
        .then(() => this.processFile(file))
        .catch((err) => {
          this.logger.error('Outbox processing error', { error: err.message });
        })
        .finally(() => this.inFlight.delete(file));
    }
  }

  resolveRecipient(data) {
    if (data.chatid) {
      const chatType = Number(data.chat_type ?? 1);
      return { chatid: String(data.chatid), chat_type: chatType, received_at: null };
    }
    const to = data.to ?? data.reply_to_request_id ?? 'last';
    const entry =
      String(to) === 'last'
        ? this.conversations.getLast()
        : this.conversations.getByRequest(String(to));
    if (!entry) return null;
    return {
      chatid: entry.send_chatid,
      chat_type: entry.chat_type,
      received_at: entry.received_at,
      request_id: entry.request_id,
    };
  }

  waitForAck(reqId) {
    return new Promise((resolve) => {
      const onAck = (frame) => {
        if (frame?.headers?.req_id !== reqId) return;
        cleanup();
        resolve({ ok: isAckOk(frame), errcode: frame.errcode, errmsg: frame.errmsg });
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve({ ok: false, timeout: true });
      }, this.ackTimeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.client.off('ack', onAck);
      };
      this.client.on('ack', onAck);
    });
  }

  finish(file, dir, data, result) {
    const out = { ...data, result: { ...result, finished_at: new Date().toISOString() } };
    const target = join(dir, basename(file));
    writeFileSync(file, JSON.stringify(out, null, 2), 'utf8');
    renameSync(file, target);
  }

  async processFile(file) {
    if (!existsSync(file)) return;
    let data;
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      // Might still be writing; retry on next scan unless it's clearly broken.
      this.logger.debug('Outbox file not readable yet', { error: err.message });
      return;
    }
    if (!data || typeof data !== 'object') {
      this.finish(file, this.failedDir, { raw: data }, { ok: false, error: 'not a JSON object' });
      return;
    }
    if (data.result) {
      // Already processed before a crash between writing the result and moving.
      this.finish(file, data.result.ok ? this.sentDir : this.failedDir, data, data.result);
      return;
    }
    const msgtype = data.msgtype || (data.template_card ? 'template_card' : 'markdown');
    const content = data.content ?? data.text;
    const needsText = msgtype === 'markdown' || msgtype === 'text' || msgtype === 'stream';
    if (needsText && (content == null || String(content).trim() === '')) {
      this.finish(file, this.failedDir, data, { ok: false, error: 'missing content' });
      return;
    }
    if (msgtype === 'template_card' && !data.template_card) {
      this.finish(file, this.failedDir, data, {
        ok: false,
        error: 'missing template_card',
      });
      return;
    }
    if (
      (msgtype === 'image' ||
        msgtype === 'file' ||
        msgtype === 'voice' ||
        msgtype === 'video') &&
      !data.media_id
    ) {
      this.finish(file, this.failedDir, data, { ok: false, error: 'missing media_id' });
      return;
    }

    const rcpt = this.resolveRecipient(data);
    if (!rcpt || !rcpt.chatid) {
      this.finish(file, this.failedDir, data, {
        ok: false,
        error: `找不到目标会话：${data.to ?? data.reply_to_request_id ?? 'last'}`,
      });
      this.logger.warn('Outbox target not found', { file: basename(file) });
      return;
    }

    if (rcpt.received_at) {
      const age = Date.now() - Date.parse(rcpt.received_at);
      if (Number.isFinite(age) && age > this.windowMs) {
        this.finish(file, this.failedDir, data, {
          ok: false,
          error: '对方最近一次给机器人发消息已超过 24 小时，企微不允许主动推送',
        });
        return;
      }
    }

    let ack;
    try {
      if (
        msgtype === 'image' ||
        msgtype === 'file' ||
        msgtype === 'voice' ||
        msgtype === 'video'
      ) {
        ack = await this.client.sendMediaMessage(
          rcpt.chatid,
          msgtype,
          data.media_id,
          {
            title: data.video_title || data.title || undefined,
            description: data.video_description || data.description || undefined,
          },
        );
      } else if (msgtype === 'template_card') {
        ack = await this.client.sendMessage(rcpt.chatid, {
          msgtype: 'template_card',
          chat_type: rcpt.chat_type,
          template_card: data.template_card,
        });
      } else {
        ack = await this.client.sendMessage({
          chatid: rcpt.chatid,
          chatType: rcpt.chat_type,
          content: String(content),
        });
      }
    } catch (err) {
      this.finish(file, this.failedDir, data, { ok: false, error: err.message });
      this.logger.error('Outbox send failed', { error: err.message });
      return;
    }

    const sendReqId = ack?.headers?.req_id;
    const ok = isAckOk(ack);
    const result = {
      ok,
      send_req_id: sendReqId,
      chat_type: rcpt.chat_type,
      target_request_id: rcpt.request_id ?? null,
      msgtype,
    };
    if (!ok) {
      result.error =
        `企微返回错误 errcode=${ack?.errcode} ${ack?.errmsg ?? ''}`.trim();
    }
    this.finish(file, ok ? this.sentDir : this.failedDir, data, result);
    this.logger.info(ok ? 'Outbox proactive send ok' : 'Outbox proactive send failed', {
      file: basename(file),
      send_req_id: sendReqId,
      error: result.error,
    });
  }
}
