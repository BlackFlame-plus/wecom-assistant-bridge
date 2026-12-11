#!/usr/bin/env node
/**
 * Local wakeup webhook for WeCom bridge联调.
 * On POST: optionally download inbound media, then write echo reply file.
 */
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { decryptFile } from '@wecom/aibot-node-sdk';

const PORT = Number(process.env.LOCAL_WEBHOOK_PORT || 18765);
const REPLY_DIR = resolve(process.env.REPLY_DIR || './replies');
const INBOUND_DIR = resolve(process.env.INBOUND_DIR || './inbound');

mkdirSync(REPLY_DIR, { recursive: true });
mkdirSync(INBOUND_DIR, { recursive: true });
mkdirSync(join(INBOUND_DIR, 'media'), { recursive: true });

async function downloadMedia(media) {
  if (!media?.url) return null;
  const response = await fetch(media.url);
  if (!response.ok) {
    throw new Error(`download HTTP ${response.status}`);
  }
  const encrypted = Buffer.from(await response.arrayBuffer());
  let filename = null;
  const cd = response.headers.get('content-disposition') || '';
  const utf8Match = cd.match(/filename\*=UTF-8''([^;\s]+)/i);
  if (utf8Match) filename = decodeURIComponent(utf8Match[1]);
  else {
    const match = cd.match(/filename="?([^";\s]+)"?/i);
    if (match) filename = decodeURIComponent(match[1]);
  }

  const buffer = media.aeskey
    ? decryptFile(encrypted, media.aeskey)
    : encrypted;

  return { buffer, filename: filename || null };
}

function textPreview(buffer, filename) {
  const ext = (filename ? extname(filename) : '').toLowerCase();
  const textExts = new Set([
    '.txt',
    '.md',
    '.json',
    '.csv',
    '.log',
    '.js',
    '.ts',
    '.py',
    '.xml',
    '.html',
    '.yml',
    '.yaml',
  ]);
  if (filename && !textExts.has(ext)) {
    // Heuristic: mostly printable UTF-8 → treat as text
    const sample = buffer.subarray(0, Math.min(buffer.length, 512));
    let printable = 0;
    for (const b of sample) {
      if (b === 9 || b === 10 || b === 13 || (b >= 32 && b !== 127)) printable += 1;
    }
    if (printable / sample.length < 0.85) return null;
  }
  try {
    const text = buffer.toString('utf8');
    if (text.includes('\u0000')) return null;
    return text.length > 2000 ? `${text.slice(0, 2000)}\n…(截断)` : text;
  } catch {
    return null;
  }
}

const server = createServer(async (req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405);
    res.end('method not allowed');
    return;
  }

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body = {};
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    res.writeHead(400);
    res.end('bad json');
    return;
  }

  const requestId = body.request_id;
  if (!requestId) {
    res.writeHead(400);
    res.end('missing request_id');
    return;
  }

  const safeId = String(requestId).replace(/[^A-Za-z0-9_.-]/g, '_');
  writeFileSync(
    join(INBOUND_DIR, `${safeId}.json`),
    JSON.stringify(body, null, 2),
    'utf8',
  );

  let mediaNote = '';
  let savedPath = null;
  try {
    const media =
      body.media?.url
        ? body.media
        : body.image?.url
          ? { media_type: 'image', url: body.image.url, aeskey: body.image.aeskey }
          : body.file?.url
            ? { media_type: 'file', url: body.file.url, aeskey: body.file.aeskey }
            : body.video?.url
              ? { media_type: 'video', url: body.video.url, aeskey: body.video.aeskey }
              : null;
    if (media?.url) {
      const got = await downloadMedia(media);
      if (got) {
        const name =
          got.filename ||
          `${safeId}${media.media_type === 'image' ? '.bin' : '.bin'}`;
        savedPath = join(INBOUND_DIR, 'media', name);
        writeFileSync(savedPath, got.buffer);
        const preview = textPreview(got.buffer, got.filename);
        mediaNote = `\n已下载文件：${got.filename || name}（${got.buffer.length} bytes）→ ${savedPath}`;
        if (preview) {
          mediaNote += `\n--- 文本预览 ---\n${preview}`;
        }
        console.log(
          `[local-webhook] media saved request_id=${requestId} file=${savedPath} bytes=${got.buffer.length}`,
        );
      }
    }
  } catch (err) {
    mediaNote = `\n下载媒体失败：${err.message}`;
    console.error(`[local-webhook] media download failed`, err.message);
  }

  const replyPath = body.reply_file
    ? resolve(body.reply_file)
    : resolve(REPLY_DIR, `${requestId}.json`);
  mkdirSync(dirname(replyPath), { recursive: true });

  const content = `【本地联调】已收到：${body.content ?? ''}${mediaNote}`;
  const payload = {
    request_id: requestId,
    content,
  };
  writeFileSync(replyPath, JSON.stringify(payload, null, 2), 'utf8');

  console.log(
    `[local-webhook] wrote reply request_id=${requestId} chars=${content.length}`,
  );

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      ok: true,
      reply_file: replyPath,
      media_saved: savedPath,
    }),
  );
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(
    `[local-webhook] listening http://127.0.0.1:${PORT}/assistant-wakeup (media download enabled)`,
  );
});
