import { randomUUID } from 'node:crypto';

/** Official default endpoint from WeCom docs. */
export const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';

export const Cmd = Object.freeze({
  SUBSCRIBE: 'aibot_subscribe',
  MSG_CALLBACK: 'aibot_msg_callback',
  EVENT_CALLBACK: 'aibot_event_callback',
  RESPOND_MSG: 'aibot_respond_msg',
  RESPOND_WELCOME: 'aibot_respond_welcome_msg',
  RESPOND_UPDATE: 'aibot_respond_update_msg',
  SEND_MSG: 'aibot_send_msg',
  PING: 'ping',
});

export function generateReqId(prefix = 'req') {
  return `${prefix}_${randomUUID().replace(/-/g, '')}`;
}

export function parseFrame(raw) {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  const frame = JSON.parse(text);
  if (!frame || typeof frame !== 'object') {
    throw new Error('Invalid frame: not an object');
  }
  return frame;
}

export function serializeFrame(frame) {
  return JSON.stringify(frame);
}

export function buildSubscribeFrame({ botId, secret, reqId = generateReqId('sub') }) {
  return {
    cmd: Cmd.SUBSCRIBE,
    headers: { req_id: reqId },
    body: {
      bot_id: botId,
      secret,
    },
  };
}

export function buildPingFrame(reqId = generateReqId('ping')) {
  return {
    cmd: Cmd.PING,
    headers: { req_id: reqId },
  };
}

/**
 * Stream reply (aibot_respond_msg). Same stream.id refreshes the bubble;
 * finish=true ends it. Content is full replacement each time.
 */
export function buildRespondStreamFrame({
  reqId,
  streamId,
  content,
  finish = false,
}) {
  return {
    cmd: Cmd.RESPOND_MSG,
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
}

/**
 * Proactive push (aibot_send_msg). Official docs: usable after the user has
 * messaged the bot in that chat; reply window up to 24 hours from callback.
 * chat_type: 1=single (userid), 2=group.
 */
export function buildSendMsgFrame({
  chatid,
  chatType = 0,
  content,
  reqId = generateReqId('send'),
}) {
  return {
    cmd: Cmd.SEND_MSG,
    headers: { req_id: reqId },
    body: {
      chatid,
      chat_type: chatType,
      msgtype: 'markdown',
      markdown: { content: String(content ?? '') },
    },
  };
}

export function extractTextContent(body = {}) {
  const msgtype = body.msgtype;
  switch (msgtype) {
    case 'text':
      return body.text?.content ?? '';
    case 'mixed': {
      const items = body.mixed?.msg_item ?? body.mixed?.item ?? [];
      return items
        .filter((item) => item?.msgtype === 'text' || item?.type === 'text')
        .map((item) => item.text?.content ?? item.content ?? '')
        .join('\n');
    }
    case 'voice':
      return body.voice?.content ? String(body.voice.content) : '[voice]';
    case 'image':
      return '[image]';
    case 'file':
      return '[file]';
    case 'video':
      return '[video]';
    case 'event':
      return `[event:${body.event?.eventtype ?? 'unknown'}]`;
    case undefined:
      return '';
    default: {
      const _exhaustive = msgtype;
      return `[unsupported:${_exhaustive}]`;
    }
  }
}

/**
 * Extract media download hints for webhook assistants (url + aeskey).
 * Does not download; caller may use client.downloadFile.
 */
export function extractMediaMeta(body = {}) {
  const msgtype = body.msgtype;
  if (msgtype === 'image' && body.image) {
    return {
      media_type: 'image',
      url: body.image.url ?? null,
      aeskey: body.image.aeskey ?? null,
    };
  }
  if (msgtype === 'file' && body.file) {
    return {
      media_type: 'file',
      url: body.file.url ?? null,
      aeskey: body.file.aeskey ?? null,
    };
  }
  if (msgtype === 'video' && body.video) {
    return {
      media_type: 'video',
      url: body.video.url ?? null,
      aeskey: body.video.aeskey ?? null,
    };
  }
  if (msgtype === 'mixed') {
    const items = body.mixed?.msg_item ?? [];
    return {
      media_type: 'mixed',
      items: items.map((item) => {
        if (item?.msgtype === 'image' && item.image) {
          return {
            msgtype: 'image',
            url: item.image.url ?? null,
            aeskey: item.image.aeskey ?? null,
          };
        }
        return {
          msgtype: item?.msgtype ?? 'text',
          content: item?.text?.content ?? null,
        };
      }),
    };
  }
  return null;
}

export function chatTypeToSendType(chattype) {
  if (chattype === 'single') return 1;
  if (chattype === 'group') return 2;
  return 0;
}

export function isAckOk(frame) {
  if (!frame) return false;
  if (frame.errcode == null) return true;
  return Number(frame.errcode) === 0;
}
