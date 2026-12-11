import { EventEmitter } from 'node:events';
import AiBot, { generateReqId as sdkGenerateReqId } from '@wecom/aibot-node-sdk';
import { createLogger } from './logger.js';
import { generateReqId, isAckOk } from './protocol.js';

/**
 * Compatibility wrapper around official @wecom/aibot-node-sdk WSClient.
 * Keeps the bridge/outbox/test surface (replyStreamAndWait, sendMessage shape,
 * authenticated flag, ack/sent/reconnecting events) while unlocking welcome /
 * template cards / media upload-download from the SDK.
 */
export class WeComClient extends EventEmitter {
  constructor(options) {
    super();
    this.logger = options.logger ?? createLogger('wecom');
    this.autoReconnect = options.autoReconnect ?? true;
    this.authenticated = false;
    this._closing = false;
    this._framesByReqId = new Map();
    this._reconnectAttempt = 0;

    const maxReconnectAttempts = this.autoReconnect ? -1 : 0;

    this._sdk = new AiBot.WSClient({
      botId: options.botId,
      secret: options.botSecret,
      wsUrl: options.wsUrl,
      heartbeatInterval: options.heartbeatIntervalMs ?? 30000,
      reconnectInterval: options.reconnectBaseMs ?? 1000,
      maxReconnectAttempts,
      maxAuthFailureAttempts: -1,
      logger: {
        debug: (msg, ...args) => this.logger.debug(String(msg), ...flattenArgs(args)),
        info: (msg, ...args) => this.logger.info(String(msg), ...flattenArgs(args)),
        warn: (msg, ...args) => this.logger.warn(String(msg), ...flattenArgs(args)),
        error: (msg, ...args) => this.logger.error(String(msg), ...flattenArgs(args)),
      },
    });

    this._wireSdk();
  }

  get isConnected() {
    return Boolean(this._sdk?.isConnected);
  }

  connect() {
    if (this._closing) {
      throw new Error('Client is shut down; create a new instance to connect');
    }
    this.logger.info('Connecting to WebSocket endpoint', {
      attempt: this._reconnectAttempt || 1,
    });
    this._sdk.connect();
    return this;
  }

  disconnect() {
    this._closing = true;
    this.authenticated = false;
    this._sdk.disconnect();
  }

  /**
   * Compatibility: replyStream({ reqId, streamId, content, finish, msgItem, feedback })
   */
  replyStream({
    reqId,
    streamId,
    content,
    finish = false,
    msgItem,
    feedback,
  }) {
    const frame = this._requireFrame(reqId);
    const outbound = {
      cmd: 'aibot_respond_msg',
      headers: { req_id: reqId },
      body: {
        msgtype: 'stream',
        stream: {
          id: streamId,
          finish: Boolean(finish),
          content: String(content ?? ''),
        },
      },
    };
    this.emit('sent', outbound);
    const pending = this._sdk.replyStream(
      frame,
      streamId,
      String(content ?? ''),
      Boolean(finish),
      msgItem,
      feedback,
    );
    pending
      .then((ack) => {
        this.emit('ack', ack);
        if (!isAckOk(ack)) {
          this.logger.warn('Received ack', {
            req_id: reqId,
            errcode: ack?.errcode,
            errmsg: ack?.errmsg,
          });
        }
      })
      .catch((err) => {
        this.logger.error('replyStream failed', { req_id: reqId, error: err.message });
        this.emit('error', err);
      });
    return outbound;
  }

  async replyStreamAndWait({
    reqId,
    streamId,
    content,
    finish = false,
    msgItem,
    feedback,
    timeoutMs = 8000,
  }) {
    const frame = this._requireFrame(reqId);
    const outbound = {
      cmd: 'aibot_respond_msg',
      headers: { req_id: reqId },
      body: {
        msgtype: 'stream',
        stream: {
          id: streamId,
          finish: Boolean(finish),
          content: String(content ?? ''),
        },
      },
    };

    const ack = await withTimeout(
      this._sdk.replyStream(
        frame,
        streamId,
        String(content ?? ''),
        Boolean(finish),
        msgItem,
        feedback,
      ),
      timeoutMs,
      `Ack timeout for req_id=${reqId}`,
    );
    // Emit after the wire send + ack so tests/teardown don't race the SDK queue.
    this.emit('sent', outbound);
    this.emit('ack', ack);
    if (!isAckOk(ack)) {
      throw new Error(
        `aibot_respond_msg rejected: errcode=${ack?.errcode} errmsg=${ack?.errmsg ?? ''}`,
      );
    }
    this.logger.info('respond_msg ack ok', {
      req_id: reqId,
      finish: Boolean(finish),
      errcode: ack?.errcode ?? 0,
    });
    return ack;
  }

  async replyWelcome(frameOrReqId, body) {
    const frame = this._asFrame(frameOrReqId);
    const ack = await this._sdk.replyWelcome(frame, body);
    this.emit('ack', ack);
    return ack;
  }

  async replyTemplateCard(frameOrReqId, templateCard, feedback) {
    const frame = this._asFrame(frameOrReqId);
    const ack = await this._sdk.replyTemplateCard(frame, templateCard, feedback);
    this.emit('ack', ack);
    return ack;
  }

  async replyStreamWithCard(frameOrReqId, streamId, content, finish = false, options) {
    const frame = this._asFrame(frameOrReqId);
    const ack = await this._sdk.replyStreamWithCard(
      frame,
      streamId,
      content,
      finish,
      options,
    );
    this.emit('ack', ack);
    return ack;
  }

  async updateTemplateCard(frameOrReqId, templateCard, userids) {
    const frame = this._asFrame(frameOrReqId);
    const ack = await this._sdk.updateTemplateCard(frame, templateCard, userids);
    this.emit('ack', ack);
    return ack;
  }

  async replyMedia(frameOrReqId, mediaType, mediaId, videoOptions) {
    const frame = this._asFrame(frameOrReqId);
    const ack = await this._sdk.replyMedia(frame, mediaType, mediaId, videoOptions);
    this.emit('ack', ack);
    return ack;
  }

  /**
   * Compatibility sendMessage({ chatid, chatType, content }) plus rich body.
   * Also accepts SDK-style sendMessage(chatid, body).
   */
  async sendMessage(chatidOrOpts, maybeBody) {
    let chatid;
    let body;
    let syncCompatFrame = null;

    if (typeof chatidOrOpts === 'object' && chatidOrOpts && maybeBody === undefined) {
      const opts = chatidOrOpts;
      chatid = opts.chatid;
      if (opts.body) {
        body = opts.body;
      } else if (opts.msgtype) {
        body = { ...opts };
        delete body.chatid;
        delete body.chatType;
        delete body.chat_type;
      } else {
        body = {
          msgtype: 'markdown',
          markdown: { content: String(opts.content ?? '') },
        };
        if (opts.chatType != null || opts.chat_type != null) {
          body.chat_type = Number(opts.chatType ?? opts.chat_type);
        }
      }
      syncCompatFrame = {
        cmd: 'aibot_send_msg',
        headers: { req_id: generateReqId('send') },
        body: {
          chatid,
          chat_type: body.chat_type ?? opts.chatType ?? opts.chat_type ?? 0,
          ...body,
        },
      };
      this.emit('sent', syncCompatFrame);
    } else {
      chatid = chatidOrOpts;
      body = maybeBody;
    }

    const ack = await this._sdk.sendMessage(chatid, body);
    this.emit('ack', ack);
    if (syncCompatFrame && ack?.headers?.req_id) {
      syncCompatFrame.headers.req_id = ack.headers.req_id;
      syncCompatFrame.errcode = ack.errcode;
      syncCompatFrame.errmsg = ack.errmsg;
    }
    // Prefer ack (has errcode); keep compat frame fields for callers that read body.
    return ack ?? syncCompatFrame;
  }

  async sendMediaMessage(chatid, mediaType, mediaId, videoOptions) {
    const ack = await this._sdk.sendMediaMessage(
      chatid,
      mediaType,
      mediaId,
      videoOptions,
    );
    this.emit('ack', ack);
    return ack;
  }

  async uploadMedia(fileBuffer, options) {
    return this._sdk.uploadMedia(fileBuffer, options);
  }

  async downloadFile(url, aesKey) {
    return this._sdk.downloadFile(url, aesKey);
  }

  waitForAck(reqId, { timeoutMs = 8000 } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('ack', onAck);
        reject(new Error(`Ack timeout for req_id=${reqId}`));
      }, timeoutMs);

      const onAck = (frame) => {
        if (frame?.headers?.req_id !== reqId) return;
        clearTimeout(timer);
        this.off('ack', onAck);
        resolve(frame);
      };
      this.on('ack', onAck);
    });
  }

  _wireSdk() {
    this._sdk.on('connected', () => {
      this.logger.info('WebSocket open; sending aibot_subscribe');
      this.emit('open');
    });

    this._sdk.on('authenticated', () => {
      this.authenticated = true;
      this._reconnectAttempt = 0;
      this.logger.info('Authenticated (subscribe ack)');
      this.emit('authenticated');
    });

    this._sdk.on('disconnected', (reason) => {
      this.authenticated = false;
      this.logger.info('WebSocket closed', { reason: String(reason ?? '') });
      this.emit('close', { code: 0, reason: String(reason ?? '') });
    });

    this._sdk.on('reconnecting', (attempt) => {
      this._reconnectAttempt = Number(attempt) || this._reconnectAttempt + 1;
      const info = {
        reason: 'sdk_reconnect',
        attempt: this._reconnectAttempt,
        delayMs: null,
      };
      this.logger.info('Scheduling reconnect', info);
      this.emit('reconnecting', info);
    });

    this._sdk.on('error', (err) => {
      this.logger.error('WebSocket error', { error: err?.message || String(err) });
      this.emit('error', err);
    });

    this._sdk.on('message', (frame) => {
      this._rememberFrame(frame);
      this.logger.info('Inbound aibot_msg_callback', {
        req_id: frame?.headers?.req_id,
        msgid: frame?.body?.msgid,
        chattype: frame?.body?.chattype,
        msgtype: frame?.body?.msgtype,
      });
      this.emit('message', frame);
    });

    this._sdk.on('event', (frame) => {
      this._rememberFrame(frame);
      const eventtype = frame?.body?.event?.eventtype;
      this.logger.info('Inbound aibot_event_callback', {
        req_id: frame?.headers?.req_id,
        eventtype,
      });
      this.emit('event', frame);
      if (eventtype) {
        this.emit(`event.${eventtype}`, frame);
      }
    });

    // Official SDK deliberately does NOT auto-reconnect after disconnected_event
    // (avoids fighting the new owner). This bridge wants the opposite: reclaim
    // the long connection when WorkBuddy / another client kicks us.
    this._sdk.on('event.disconnected_event', () => {
      if (this._closing || !this.autoReconnect) return;
      this.authenticated = false;
      this._reconnectAttempt += 1;
      this.logger.warn('Connection considered dead; tearing down', {
        reason: 'disconnected_event',
      });
      this.emit('reconnecting', {
        reason: 'disconnected_event',
        attempt: this._reconnectAttempt,
        delayMs: 100,
      });
      try {
        this._sdk.disconnect();
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (this._closing) return;
        try {
          this._sdk.connect();
        } catch (err) {
          this.logger.error('Reconnect after disconnected_event failed', {
            error: err.message,
          });
        }
      }, 100);
    });
  }

  _rememberFrame(frame) {
    const reqId = frame?.headers?.req_id;
    if (!reqId) return;
    this._framesByReqId.set(reqId, frame);
    // Bound memory for long-running processes.
    if (this._framesByReqId.size > 2000) {
      const first = this._framesByReqId.keys().next().value;
      this._framesByReqId.delete(first);
    }
  }

  _requireFrame(reqId) {
    const frame = this._framesByReqId.get(reqId);
    if (!frame) {
      // Synthetic headers-only frame — SDK reply methods mainly need req_id.
      return { headers: { req_id: reqId } };
    }
    return frame;
  }

  _asFrame(frameOrReqId) {
    if (typeof frameOrReqId === 'string') {
      return this._requireFrame(frameOrReqId);
    }
    if (frameOrReqId?.headers?.req_id) {
      this._rememberFrame(frameOrReqId);
      return frameOrReqId;
    }
    throw new Error('frame or reqId required');
  }
}

export { sdkGenerateReqId as sdkGenerateReqId };

function flattenArgs(args) {
  if (!args?.length) return [];
  // Our logger expects a single meta object; SDK may pass multiple values.
  if (args.length === 1 && args[0] && typeof args[0] === 'object') {
    return [args[0]];
  }
  return [{ detail: args.map(String).join(' ') }];
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
