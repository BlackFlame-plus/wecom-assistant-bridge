import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  Cmd,
  buildPingFrame,
  buildRespondStreamFrame,
  buildSendMsgFrame,
  buildSubscribeFrame,
  generateReqId,
  isAckOk,
  parseFrame,
  serializeFrame,
} from './protocol.js';
import { createLogger } from './logger.js';

/**
 * Thin WeCom aibot WebSocket client with optional auto-reconnect.
 * Does not log botId/secret. Tests must not connect to the real host.
 */
export class WeComClient extends EventEmitter {
  constructor(options) {
    super();
    this.wsUrl = options.wsUrl;
    this.botId = options.botId;
    this.botSecret = options.botSecret;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30000;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30000;
    // Silent-stall threshold: no inbound traffic while "connected".
    this.stallTimeoutMs =
      options.stallTimeoutMs ??
      Math.max(this.heartbeatIntervalMs * 3, 90000);
    this.logger = options.logger ?? createLogger('wecom');

    this.ws = null;
    this.heartbeatTimer = null;
    this.authenticated = false;
    this._closing = false;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._lastRxAt = 0;
    this._pendingPingAt = 0;
    this._connectGeneration = 0;
  }

  connect() {
    if (this._closing) {
      throw new Error('Client is shut down; create a new instance to connect');
    }
    if (this.ws) {
      throw new Error('Already connected or connecting');
    }

    this._clearReconnectTimer();
    const generation = ++this._connectGeneration;
    this.logger.info('Connecting to WebSocket endpoint', {
      attempt: this._reconnectAttempt || 1,
    });
    this.ws = new WebSocket(this.wsUrl);

    this.ws.on('open', () => {
      if (generation !== this._connectGeneration) return;
      this.logger.info('WebSocket open; sending aibot_subscribe');
      this._lastRxAt = Date.now();
      this._pendingPingAt = 0;
      try {
        this._send(
          buildSubscribeFrame({
            botId: this.botId,
            secret: this.botSecret,
          }),
        );
        this._startHeartbeat();
        this.emit('open');
      } catch (err) {
        this.logger.error('Failed after open', { error: err.message });
        this._forceDead('open_send_failed');
      }
    });

    this.ws.on('message', (data) => {
      if (generation !== this._connectGeneration) return;
      this._noteRx();
      let frame;
      try {
        frame = parseFrame(data);
      } catch (err) {
        this.logger.warn('Failed to parse frame', { error: err.message });
        return;
      }
      this._handleFrame(frame);
    });

    this.ws.on('close', (code, reason) => {
      if (generation !== this._connectGeneration) return;
      this._stopHeartbeat();
      this.authenticated = false;
      this.ws = null;
      this.logger.info('WebSocket closed', {
        code,
        reason: reason?.toString?.() || '',
      });
      this.emit('close', { code, reason: reason?.toString?.() || '' });
      if (!this._closing && this.autoReconnect) {
        this._scheduleReconnect('websocket_close');
      }
    });

    this.ws.on('error', (err) => {
      if (generation !== this._connectGeneration) return;
      this.logger.error('WebSocket error', { error: err.message });
      this.emit('error', err);
    });

    return this;
  }

  /**
   * Intentional shutdown: do not reconnect.
   */
  disconnect() {
    this._closing = true;
    this._clearReconnectTimer();
    this._stopHeartbeat();
    this._teardownSocket();
    this.authenticated = false;
  }

  replyStream({ reqId, streamId, content, finish = false }) {
    const frame = buildRespondStreamFrame({
      reqId,
      streamId,
      content,
      finish,
    });
    this._send(frame);
    return frame;
  }

  sendMessage({ chatid, chatType = 0, content }) {
    const frame = buildSendMsgFrame({ chatid, chatType, content });
    this._send(frame);
    return frame;
  }

  _send(frame) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open');
    }
    const safeCmd = frame.cmd ?? '(ack)';
    this.logger.debug('Sending frame', {
      cmd: safeCmd,
      req_id: frame.headers?.req_id,
    });
    this.ws.send(serializeFrame(frame));
    this.emit('sent', frame);
  }

  _noteRx() {
    this._lastRxAt = Date.now();
    this._pendingPingAt = 0;
  }

  _handleFrame(frame) {
    const cmd = frame.cmd;

    if (!cmd && frame.headers?.req_id) {
      this.logger.debug('Received ack', {
        req_id: frame.headers.req_id,
        errcode: frame.errcode,
      });
      if (isAckOk(frame) && !this.authenticated) {
        this.authenticated = true;
        this._reconnectAttempt = 0;
        this.logger.info('Authenticated (subscribe ack)');
        this.emit('authenticated', frame);
      }
      this.emit('ack', frame);
      return;
    }

    switch (cmd) {
      case Cmd.MSG_CALLBACK:
        this.logger.info('Inbound aibot_msg_callback', {
          req_id: frame.headers?.req_id,
          msgid: frame.body?.msgid,
          chattype: frame.body?.chattype,
          msgtype: frame.body?.msgtype,
        });
        this.emit('message', frame);
        break;
      case Cmd.EVENT_CALLBACK: {
        const eventtype = frame.body?.event?.eventtype;
        this.logger.info('Inbound aibot_event_callback', {
          req_id: frame.headers?.req_id,
          eventtype,
        });
        this.emit('event', frame);
        if (eventtype === 'disconnected_event') {
          // Another long connection took over (or gateway disconnected us).
          this._forceDead('disconnected_event');
        }
        break;
      }
      case 'pong':
        this.logger.debug('Received pong', { req_id: frame.headers?.req_id });
        this.emit('pong', frame);
        break;
      case Cmd.SUBSCRIBE:
        break;
      default: {
        this.logger.debug('Unhandled frame cmd', { cmd });
        this.emit('frame', frame);
        break;
      }
    }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this._heartbeatTick();
    }, this.heartbeatIntervalMs);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  _heartbeatTick() {
    if (this._closing || !this.ws) return;

    const now = Date.now();
    if (this._lastRxAt > 0 && now - this._lastRxAt > this.stallTimeoutMs) {
      this._forceDead('stall_no_inbound');
      return;
    }
    if (this._pendingPingAt > 0 && now - this._pendingPingAt > this.stallTimeoutMs) {
      this._forceDead('stall_ping_unacked');
      return;
    }

    try {
      const ping = buildPingFrame(generateReqId('ping'));
      this._pendingPingAt = now;
      this._send(ping);
    } catch (err) {
      this.logger.warn('Heartbeat failed', { error: err.message });
      this._forceDead('heartbeat_send_failed');
    }
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _teardownSocket() {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try {
      // terminate() drops a hung TCP session immediately (silent stall case).
      if (typeof ws.terminate === 'function') {
        ws.terminate();
      } else {
        ws.close();
      }
    } catch {
      // ignore
    }
  }

  /**
   * Mark the connection dead, drop the socket, and schedule reconnect.
   * Used for stalls and disconnected_event; close handler also schedules.
   */
  _forceDead(reason) {
    if (this._closing) return;
    this.logger.warn('Connection considered dead; tearing down', { reason });
    this.authenticated = false;
    this._stopHeartbeat();
    // Invalidate handlers before terminate so a synchronous close does not
    // schedule a second reconnect with reason websocket_close.
    this._connectGeneration += 1;
    const hadSocket = Boolean(this.ws);
    this._teardownSocket();
    if (this.autoReconnect) {
      this._scheduleReconnect(reason);
    } else if (hadSocket) {
      this.emit('close', { code: 4000, reason });
    }
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _scheduleReconnect(reason) {
    if (this._closing || !this.autoReconnect) return;
    if (this._reconnectTimer) return;

    this._reconnectAttempt += 1;
    const exp = Math.min(this._reconnectAttempt - 1, 5);
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** exp,
    );
    this.logger.info('Scheduling reconnect', {
      reason,
      attempt: this._reconnectAttempt,
      delay_ms: delay,
    });
    this.emit('reconnecting', {
      reason,
      attempt: this._reconnectAttempt,
      delayMs: delay,
    });

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._doReconnect();
    }, delay);
    // Do NOT unref: while reconnecting there is no open socket, and an
    // unref'd timer lets Node exit before the reconnect runs.
  }

  _doReconnect() {
    if (this._closing || !this.autoReconnect) return;
    if (this.ws) {
      this._teardownSocket();
    }
    this.authenticated = false;
    this.logger.info('Reconnecting WebSocket', {
      attempt: this._reconnectAttempt,
    });
    try {
      this.connect();
    } catch (err) {
      this.logger.error('Reconnect connect() failed', { error: err.message });
      this._scheduleReconnect('connect_failed');
    }
  }
}
