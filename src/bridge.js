import {
  chatTypeToSendType,
  extractTextContent,
  generateReqId,
} from './protocol.js';
import { postWebhook } from './webhook.js';
import {
  ensureReplyDir,
  replyFilePath,
  waitForReplyFile,
} from './reply-watcher.js';
import { createLogger } from './logger.js';

/**
 * Orchestrates: inbound WeCom message → placeholder stream → webhook →
 * reply file → finish stream (or aibot_send_msg fallback later).
 */
export class Bridge {
  constructor({
    client,
    config,
    logger = createLogger('bridge'),
    fetchImpl = globalThis.fetch,
    conversations = null,
  }) {
    this.client = client;
    this.config = config;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.pending = new Map();
    this.conversations = conversations;
    this._onMessage = (frame) => {
      this.handleMessage(frame).catch((err) => {
        this.logger.error('Message handling failed', {
          error: err.message,
          req_id: frame?.headers?.req_id,
        });
      });
    };
  }

  start() {
    ensureReplyDir(this.config.replyDir);
    this.client.on('message', this._onMessage);
    this.logger.info('Bridge listening for aibot_msg_callback', {
      mode: this.config.mode,
      replyDir: this.config.replyDir,
      placeholder: this.config.placeholderText,
    });
  }

  stop() {
    this.client.off('message', this._onMessage);
    this.pending.clear();
  }

  async handleMessage(frame) {
    const reqId = frame.headers?.req_id;
    if (!reqId) {
      this.logger.warn('Ignoring message without req_id');
      return;
    }
    if (this.pending.has(reqId)) {
      this.logger.warn('Duplicate req_id already in flight; ignoring', {
        req_id: reqId,
      });
      return;
    }

    const body = frame.body ?? {};
    const content = extractTextContent(body);
    const streamId = generateReqId('stream');
    const replyPath = replyFilePath(this.config.replyDir, reqId);

    const context = {
      request_id: reqId,
      stream_id: streamId,
      msgid: body.msgid,
      chatid: body.chatid,
      chattype: body.chattype,
      from_userid: body.from?.userid,
      msgtype: body.msgtype,
      content,
      reply_file: replyPath,
    };
    this.pending.set(reqId, context);

    if (this.conversations) {
      try {
        this.conversations.record(context);
      } catch (err) {
        this.logger.warn('Could not record conversation', { error: err.message });
      }
    }

    try {
      // 1) Immediate placeholder via streaming respond (finish=false).
      // Official protocol: same stream.id + finish=true later replaces the bubble.
      this.client.replyStream({
        reqId,
        streamId,
        content: this.config.placeholderText,
        finish: false,
      });
      this.logger.info('Sent placeholder stream', {
        req_id: reqId,
        stream_id: streamId,
      });

      // 2) Wake the assistant via webhook.
      await postWebhook({
        url: this.config.webhookUrl,
        senderKey: this.config.webhookSenderKey,
        payload: {
          request_id: reqId,
          msgid: body.msgid,
          chatid: body.chatid,
          chattype: body.chattype,
          from_userid: body.from?.userid,
          msgtype: body.msgtype,
          content,
          reply_file: replyPath,
          placeholder: this.config.placeholderText,
          stream_id: streamId,
        },
        fetchImpl: this.fetchImpl,
        logger: this.logger,
      });

      // 3) Wait for assistant reply file correlated by request_id.
      const reply = await waitForReplyFile({
        replyDir: this.config.replyDir,
        requestId: reqId,
        timeoutMs: this.config.replyTimeoutMs,
        logger: this.logger,
      });

      // 4) Replace placeholder with final content (finish=true).
      this.client.replyStream({
        reqId,
        streamId,
        content: reply.content,
        finish: true,
      });
      this.logger.info('Sent final stream reply', {
        req_id: reqId,
        stream_id: streamId,
        chars: reply.content.length,
      });
    } catch (err) {
      this.logger.error('Handoff failed; attempting stream error notice', {
        req_id: reqId,
        error: err.message,
      });
      try {
        this.client.replyStream({
          reqId,
          streamId,
          content: `处理失败：${err.message}`,
          finish: true,
        });
      } catch (sendErr) {
        // Optional later path: aibot_send_msg within 24h if stream context expired.
        this.logger.error('Could not send failure stream; send_msg fallback unused', {
          req_id: reqId,
          error: sendErr.message,
          chatid: body.chatid,
          chat_type: chatTypeToSendType(body.chattype),
        });
      }
      throw err;
    } finally {
      this.pending.delete(reqId);
    }
  }
}
