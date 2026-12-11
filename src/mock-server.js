import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import {
  Cmd,
  generateReqId,
  parseFrame,
  serializeFrame,
} from './protocol.js';
import { createLogger } from './logger.js';

/**
 * Local fake WeCom aibot WebSocket server for dry-run / tests.
 * Never talks to openws.work.weixin.qq.com.
 */
export class MockWeComServer {
  constructor(options = {}) {
    this.logger = options.logger ?? createLogger('mock-wecom');
    this.port = options.port ?? 0;
    /** When true, ignore ping frames (no pong) to simulate a silent stall. */
    this.silentToPing = options.silentToPing ?? false;
    this.httpServer = null;
    this.wss = null;
    this.sockets = new Set();
    this.received = [];
  }

  async start() {
    this.httpServer = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('mock-wecom-ok');
    });

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.port, '127.0.0.1', resolve);
    });

    this.port = this.httpServer.address().port;
    this.wss = new WebSocketServer({ server: this.httpServer });

    this.wss.on('connection', (socket) => {
      this.sockets.add(socket);
      this.logger.info('Mock client connected');

      socket.on('message', (data) => {
        let frame;
        try {
          frame = parseFrame(data);
        } catch (err) {
          this.logger.warn('Bad frame from client', { error: err.message });
          return;
        }
        this.received.push(frame);
        this._handleClientFrame(socket, frame);
      });

      socket.on('close', () => {
        this.sockets.delete(socket);
      });
    });

    return this;
  }

  get url() {
    return `ws://127.0.0.1:${this.port}`;
  }

  async stop() {
    for (const socket of this.sockets) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    await new Promise((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    await new Promise((resolve) => {
      if (!this.httpServer) return resolve();
      this.httpServer.close(() => resolve());
    });
    this.wss = null;
    this.httpServer = null;
  }

  /**
   * Push a fake inbound user message to all connected clients.
   */
  pushUserMessage({
    reqId = generateReqId('cb'),
    content = 'hello',
    chattype = 'single',
    chatid = 'CHAT_DEMO',
    userid = 'user_demo',
    msgid = generateReqId('msg'),
  } = {}) {
    const frame = {
      cmd: Cmd.MSG_CALLBACK,
      headers: { req_id: reqId },
      body: {
        msgid,
        aibotid: 'MOCK_BOT',
        chatid,
        chattype,
        from: { userid },
        msgtype: 'text',
        text: { content },
      },
    };
    this._broadcast(frame);
    return frame;
  }

  /**
   * Push aibot_event_callback, e.g. disconnected_event when another client
   * takes over the bot long connection.
   */
  pushEvent({
    reqId = generateReqId('evt'),
    eventtype = 'disconnected_event',
    chattype = 'single',
    chatid = 'CHAT_DEMO',
    userid = 'user_demo',
    msgid = generateReqId('msg'),
    /** When true (default for disconnected_event), close sockets after push. */
    closeAfter = eventtype === 'disconnected_event',
  } = {}) {
    const frame = {
      cmd: Cmd.EVENT_CALLBACK,
      headers: { req_id: reqId },
      body: {
        msgid,
        aibotid: 'MOCK_BOT',
        chatid,
        chattype,
        from: { userid },
        msgtype: 'event',
        event: { eventtype },
      },
    };
    this._broadcast(frame);
    if (closeAfter) {
      // Mirror real WeCom: after disconnected_event the server drops the socket.
      setTimeout(() => this.dropClients(), 0);
    }
    return frame;
  }

  /** Close all client sockets (clean close path). */
  dropClients() {
    for (const socket of [...this.sockets]) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
  }

  _broadcast(frame) {
    const payload = serializeFrame(frame);
    for (const socket of this.sockets) {
      socket.send(payload);
    }
  }

  _handleClientFrame(socket, frame) {
    const cmd = frame.cmd;
    const reqId = frame.headers?.req_id ?? generateReqId('ack');

    switch (cmd) {
      case Cmd.SUBSCRIBE: {
        // Do not echo secret; only ack.
        const hasCreds = Boolean(frame.body?.bot_id && frame.body?.secret);
        socket.send(
          serializeFrame({
            headers: { req_id: reqId },
            errcode: hasCreds ? 0 : 40013,
            errmsg: hasCreds ? 'ok' : 'invalid secret',
          }),
        );
        break;
      }
      case Cmd.PING: {
        if (this.silentToPing) {
          // Swallow ping: simulates ESTAB TCP with no inbound acks.
          break;
        }
        socket.send(
          serializeFrame({
            cmd: 'pong',
            headers: { req_id: reqId },
            errcode: 0,
            errmsg: 'ok',
          }),
        );
        break;
      }
      case Cmd.RESPOND_MSG:
      case Cmd.SEND_MSG:
      case Cmd.RESPOND_WELCOME:
      case Cmd.RESPOND_UPDATE:
      case 'aibot_upload_media_init':
      case 'aibot_upload_media_chunk':
      case 'aibot_upload_media_finish': {
        const ackBody =
          cmd === 'aibot_upload_media_finish'
            ? { media_id: `media_${reqId}` }
            : cmd === 'aibot_upload_media_init'
              ? { upload_id: `upload_${reqId}` }
              : undefined;
        socket.send(
          serializeFrame({
            headers: { req_id: reqId },
            errcode: 0,
            errmsg: 'ok',
            ...(ackBody ? { body: ackBody } : {}),
          }),
        );
        break;
      }
      default: {
        socket.send(
          serializeFrame({
            headers: { req_id: reqId },
            errcode: 0,
            errmsg: 'ok',
          }),
        );
        break;
      }
    }
  }

  findRespondFrames(reqId) {
    return this.received.filter(
      (f) => f.cmd === Cmd.RESPOND_MSG && f.headers?.req_id === reqId,
    );
  }
}

/**
 * Tiny local webhook receiver for mock/dry-run.
 */
export class MockWebhookServer {
  constructor(options = {}) {
    this.logger = options.logger ?? createLogger('mock-webhook');
    this.port = options.port ?? 0;
    this.expectedKey = options.expectedKey ?? '';
    this.requests = [];
    this.server = null;
  }

  async start() {
    this.server = createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end('method not allowed');
        return;
      }

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = { raw };
      }

      const keyHeader = req.headers['x-webhook-key'] || '';
      const auth = req.headers.authorization || '';
      const record = {
        path: req.url,
        keyHeader: keyHeader ? '(present)' : '',
        authPresent: Boolean(auth),
        keyMatches: this.expectedKey
          ? keyHeader === this.expectedKey || auth === `Bearer ${this.expectedKey}`
          : true,
        body,
      };
      this.requests.push(record);
      this.logger.info('Webhook POST received', {
        path: req.url,
        request_id: body?.request_id,
        keyMatches: record.keyMatches,
      });

      res.writeHead(record.keyMatches ? 200 : 401, {
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify({ ok: record.keyMatches }));
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '127.0.0.1', resolve);
    });
    this.port = this.server.address().port;
    return this;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/assistant-wakeup`;
  }

  async stop() {
    await new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
    this.server = null;
  }
}
