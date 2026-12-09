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

export function parseReplyFile(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const data = JSON.parse(raw);
  if (!data || typeof data !== 'object') {
    throw new Error('Reply file must be a JSON object');
  }
  const requestId = data.request_id || data.requestId || data.req_id;
  const content = data.content ?? data.reply ?? data.text;
  if (!requestId) {
    throw new Error('Reply file missing request_id');
  }
  if (content == null || String(content).trim() === '') {
    throw new Error('Reply file missing content');
  }
  return {
    request_id: String(requestId),
    content: String(content),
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
        logger.info('Reply file ready', { request_id: requestId });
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
