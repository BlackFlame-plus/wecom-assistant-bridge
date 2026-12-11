import { watch, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from './logger.js';

export function replyFilePath(replyDir, requestId) {
  return join(replyDir, `${requestId}.json`);
}

export function ensureReplyDir(replyDir) {
  if (!existsSync(replyDir)) {
    mkdirSync(replyDir, { recursive: true });
  }
}

/**
 * Parse assistant reply file.
 * Supported shapes:
 * - { request_id, content }                         → stream text finish
 * - { request_id, msgtype:'stream', content, msg_item? }
 * - { request_id, msgtype:'template_card', template_card }
 * - { request_id, msgtype:'image'|'file'|'voice'|'video', media_id, ... }
 * - { request_id, msgtype:'markdown', content }      → stream text (compat)
 */
export function parseReplyFile(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const data = JSON.parse(raw);
  if (!data || typeof data !== 'object') {
    throw new Error('Reply file must be a JSON object');
  }
  const requestId = data.request_id || data.requestId || data.req_id;
  if (!requestId) {
    throw new Error('Reply file missing request_id');
  }

  let msgtype = data.msgtype || null;
  if (!msgtype && data.template_card) msgtype = 'template_card';
  if (!msgtype && data.media_id) msgtype = data.media_type || 'file';
  if (!msgtype) msgtype = 'stream';

  const content = data.content ?? data.reply ?? data.text ?? null;
  const needsText =
    msgtype === 'stream' || msgtype === 'markdown' || msgtype === 'text';
  if (needsText && (content == null || String(content).trim() === '')) {
    throw new Error('Reply file missing content');
  }
  if (msgtype === 'template_card' && !data.template_card) {
    throw new Error('Reply file missing template_card');
  }
  if (
    (msgtype === 'image' ||
      msgtype === 'file' ||
      msgtype === 'voice' ||
      msgtype === 'video') &&
    !data.media_id
  ) {
    throw new Error('Reply file missing media_id');
  }

  return {
    request_id: String(requestId),
    msgtype,
    content: content == null ? null : String(content),
    template_card: data.template_card ?? null,
    media_id: data.media_id ?? null,
    media_type: data.media_type ?? msgtype,
    msg_item: data.msg_item ?? null,
    feedback: data.feedback ?? null,
    video_title: data.video_title ?? data.title ?? null,
    video_description: data.video_description ?? data.description ?? null,
    raw: data,
  };
}

/**
 * Wait until <replyDir>/<requestId>.json appears and is valid.
 */
export function waitForReplyFile({
  replyDir,
  requestId,
  timeoutMs = 1_200_000,
  pollMs = 100,
  logger = createLogger('reply-watcher'),
}) {
  ensureReplyDir(replyDir);
  const target = replyFilePath(replyDir, requestId);

  return new Promise((resolve, reject) => {
    let settled = false;
    let watcher = null;
    let pollTimer = null;
    let timeoutTimer = null;

    const cleanup = () => {
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        watcher = null;
      }
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
    };

    const tryRead = () => {
      if (settled) return;
      if (!existsSync(target)) return;
      try {
        const reply = parseReplyFile(target);
        if (reply.request_id !== requestId) {
          logger.warn('Reply file request_id mismatch; ignoring', {
            expected: requestId,
            got: reply.request_id,
          });
          return;
        }
        settled = true;
        cleanup();
        logger.info('Reply file ready', {
          request_id: requestId,
          msgtype: reply.msgtype,
        });
        resolve(reply);
      } catch (err) {
        // File may still be writing; keep waiting unless timeout.
        logger.debug('Reply file not ready yet', { error: err.message });
      }
    };

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Timed out waiting for reply file: ${target}`));
    }, timeoutMs);

    try {
      watcher = watch(replyDir, { persistent: true }, (_event, filename) => {
        if (!filename) {
          tryRead();
          return;
        }
        if (String(filename) === `${requestId}.json`) {
          tryRead();
        }
      });
    } catch (err) {
      logger.warn('fs.watch unavailable; falling back to poll', {
        error: err.message,
      });
    }

    pollTimer = setInterval(tryRead, pollMs);
    tryRead();
  });
}
