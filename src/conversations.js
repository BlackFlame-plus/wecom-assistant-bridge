import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const WINDOW_MS = 24 * 60 * 60 * 1000;

function safeName(id) {
  return String(id).replace(/[^A-Za-z0-9_.-]/g, '_');
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, filePath);
}

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Decide where a proactive aibot_send_msg should go.
 * single chat: chatid = the user's userid, chat_type = 1
 * group chat:  chatid = group chatid,       chat_type = 2
 */
export function resolveTarget({ chattype, chatid, from_userid }) {
  if (chattype === 'group') {
    return chatid ? { chatid: String(chatid), chat_type: 2 } : null;
  }
  const id = from_userid || chatid;
  return id ? { chatid: String(id), chat_type: 1 } : null;
}

/**
 * Remembers chats that have messaged the bot, so a later proactive push
 * can address them. Files:
 *   <dir>/by-request/<request_id>.json
 *   <dir>/last.json
 */
export class ConversationStore {
  constructor({ dir, pendingDir = null, logger = console }) {
    this.dir = dir;
    this.byRequestDir = join(dir, 'by-request');
    this.pendingDir = pendingDir;
    this.logger = logger;
  }

  ensure() {
    mkdirSync(this.byRequestDir, { recursive: true });
  }

  record({ request_id, chattype, chatid, from_userid, received_at }) {
    const target = resolveTarget({ chattype, chatid, from_userid });
    if (!request_id || !target) return null;
    this.ensure();
    const entry = {
      request_id: String(request_id),
      chattype: chattype || 'single',
      chatid: chatid ?? null,
      from_userid: from_userid ?? null,
      send_chatid: target.chatid,
      chat_type: target.chat_type,
      received_at: received_at || new Date().toISOString(),
    };
    writeJsonAtomic(join(this.byRequestDir, `${safeName(request_id)}.json`), entry);
    const last = readJson(join(this.dir, 'last.json'));
    const ts = (v) => {
      const n = Date.parse(v);
      return Number.isNaN(n) ? 0 : n;
    };
    if (!last || ts(entry.received_at) >= ts(last.received_at)) {
      writeJsonAtomic(join(this.dir, 'last.json'), entry);
    }
    return entry;
  }

  getLast() {
    return readJson(join(this.dir, 'last.json'));
  }

  getByRequest(requestId) {
    const direct = readJson(join(this.byRequestDir, `${safeName(requestId)}.json`));
    if (direct) return direct;
    // Fall back to the routine's pending record (written by the assistant).
    if (this.pendingDir) {
      const p = readJson(join(this.pendingDir, `${safeName(requestId)}.json`));
      if (p) {
        const target = resolveTarget(p);
        if (target) {
          return {
            request_id: String(p.request_id || requestId),
            chattype: p.chattype || 'single',
            chatid: p.chatid ?? null,
            from_userid: p.from_userid ?? null,
            send_chatid: target.chatid,
            chat_type: target.chat_type,
            received_at: p.received_at || null,
          };
        }
      }
    }
    return null;
  }

  /**
   * Import pending records written before this feature existed, so "last"
   * can point at the most recent earlier conversation.
   */
  backfillFromPending() {
    if (!this.pendingDir || !existsSync(this.pendingDir)) return 0;
    let n = 0;
    for (const name of readdirSync(this.pendingDir)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const p = readJson(join(this.pendingDir, name));
      if (!p || !p.request_id) continue;
      if (existsSync(join(this.byRequestDir, `${safeName(p.request_id)}.json`))) continue;
      if (this.record(p)) n += 1;
    }
    return n;
  }
}
