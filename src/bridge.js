import {
  chatTypeToSendType,
  extractMediaMeta,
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
 * reply file → finish stream / card / media (or aibot_send_msg fallback).
 * Also handles enter_chat welcome when configured.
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
    this._onEnterChat = (frame) => {
      this.handleEnterChat(frame).catch((err) => {
        this.logger.error('Welcome handling failed', {
          error: err.message,
          req_id: frame?.headers?.req_id,
        });
      });
    };
    this._onTemplateCard = (frame) => {
      this.handleTemplateCardEvent(frame).catch((err) => {
        this.logger.error('Template card event handling failed', {
          error: err.message,
          req_id: frame?.headers?.req_id,
        });
      });
    };
  }

  start() {
    ensureReplyDir(this.config.replyDir);
    this.client.on('message', this._onMessage);
    this.client.on('event.enter_chat', this._onEnterChat);
    this.client.on('event.template_card_event', this._onTemplateCard);
    this.logger.info('Bridge listening for aibot_msg_callback', {
      mode: this.config.mode,
      replyDir: this.config.replyDir,
      placeholder: this.config.placeholderText,
      welcome: Boolean(this.config.welcomeText || this.config.welcomeCard),
    });
  }

  stop() {
    this.client.off('message', this._onMessage);
    this.client.off('event.enter_chat', this._onEnterChat);
    this.client.off('event.template_card_event', this._onTemplateCard);
    this.pending.clear();
  }

  async handleEnterChat(frame) {
    const welcomeCard = this.config.welcomeCard;
    const welcomeText = this.config.welcomeText;
    if (!welcomeCard && !welcomeText) {
      this.logger.debug('enter_chat ignored (no WELCOME_TEXT / welcomeCard)');
      return;
    }
    if (welcomeCard) {
      await this.client.replyWelcome(frame, {
        msgtype: 'template_card',
        template_card: welcomeCard,
      });
    } else {
      await this.client.replyWelcome(frame, {
        msgtype: 'text',
        text: { content: String(welcomeText) },
      });
    }
    this.logger.info('Sent welcome reply', {
      req_id: frame?.headers?.req_id,
      kind: welcomeCard ? 'template_card' : 'text',
    });
  }

  /**
   * Forward template_card_event to webhook so the assistant can write an
   * update file; if reply arrives as template_card, call updateTemplateCard.
   */
  async handleTemplateCardEvent(frame) {
    const reqId = frame?.headers?.req_id;
    if (!reqId || !this.config.webhookUrl) return;

    const body = frame.body ?? {};
    const event = body.event ?? {};
    const replyPath = replyFilePath(this.config.replyDir, reqId);

    await postWebhook({
      url: this.config.webhookUrl,
      senderKey: this.config.webhookSenderKey,
      payload: {
        request_id: reqId,
        eventtype: 'template_card_event',
        msgid: body.msgid,
        chatid: body.chatid,
        chattype: body.chattype,
        from_userid: body.from?.userid,
        task_id: event.task_id ?? event.taskid,
        event_key: event.event_key ?? event.eventkey,
        reply_file: replyPath,
      },
      fetchImpl: this.fetchImpl,
      logger: this.logger,
    });

    try {
      const reply = await waitForReplyFile({
        replyDir: this.config.replyDir,
        requestId: reqId,
        timeoutMs: Math.min(this.config.replyTimeoutMs, 5000),
        logger: this.logger,
      });
      if (reply.msgtype === 'template_card' && reply.template_card) {
        await this.client.updateTemplateCard(frame, reply.template_card);
        this.logger.info('Updated template card from reply file', {
          req_id: reqId,
        });
      }
    } catch (err) {
      this.logger.warn('No template card update reply in time', {
        req_id: reqId,
        error: err.message,
      });
    }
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
    const media = extractMediaMeta(body);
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
      await this.client.replyStreamAndWait({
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
          media: media ?? null,
          // Raw media blocks so assistants can download even if extractMediaMeta misses a shape.
          image: body.image ?? null,
          file: body.file ?? null,
          voice: body.voice ?? null,
          video: body.video ?? null,
          mixed: body.mixed ?? null,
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

      // 4) Deliver final reply (stream / card / media).
      await this._deliverReply(frame, reqId, streamId, reply);
    } catch (err) {
      this.logger.error('Handoff failed; attempting stream error notice / send_msg', {
        req_id: reqId,
        error: err.message,
      });
      try {
        await this.client.replyStreamAndWait({
          reqId,
          streamId,
          content: `处理失败：${err.message}`,
          finish: true,
        });
      } catch (sendErr) {
        const chatType = chatTypeToSendType(body.chattype);
        const chatid =
          body.chattype === 'group' ? body.chatid : body.from?.userid || body.chatid;
        this.logger.error('Stream failure notice failed; trying aibot_send_msg', {
          req_id: reqId,
          error: sendErr.message,
          chatid,
          chat_type: chatType,
        });
        try {
          if (chatid) {
            await this.client.sendMessage({
              chatid,
              chatType,
              content: `处理失败：${err.message}`,
            });
          }
        } catch (pushErr) {
          this.logger.error('send_msg fallback also failed', {
            req_id: reqId,
            error: pushErr.message,
          });
        }
      }
      throw err;
    } finally {
      this.pending.delete(reqId);
    }
  }

  async _deliverReply(frame, reqId, streamId, reply) {
    const msgtype = reply.msgtype || 'stream';

    if (msgtype === 'template_card' && reply.template_card) {
      // Finish the placeholder stream first, then send card via respond.
      await this.client.replyStreamAndWait({
        reqId,
        streamId,
        content: reply.content || this.config.placeholderText,
        finish: true,
      });
      await this.client.replyTemplateCard(frame, reply.template_card, reply.feedback);
      this.logger.info('Sent template card reply', { req_id: reqId });
      return;
    }

    if (
      msgtype === 'image' ||
      msgtype === 'file' ||
      msgtype === 'voice' ||
      msgtype === 'video'
    ) {
      await this.client.replyStreamAndWait({
        reqId,
        streamId,
        content: reply.content || `【${msgtype}】`,
        finish: true,
      });
      await this.client.replyMedia(frame, msgtype, reply.media_id, {
        title: reply.video_title || undefined,
        description: reply.video_description || undefined,
      });
      this.logger.info('Sent media reply', {
        req_id: reqId,
        media_type: msgtype,
      });
      return;
    }

    // Default: stream finish (optionally with msg_item for mixed).
    await this.client.replyStreamAndWait({
      reqId,
      streamId,
      content: reply.content ?? '',
      finish: true,
      msgItem: reply.msg_item || undefined,
      feedback: reply.feedback || undefined,
    });
    this.logger.info('Sent final stream reply', {
      req_id: reqId,
      stream_id: streamId,
      chars: (reply.content ?? '').length,
    });
  }
}
