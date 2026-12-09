import { createLogger } from './logger.js';

/**
 * POST inbound message to the assistant wakeup webhook.
 * Sender key is sent in headers only; never logged.
 */
export async function postWebhook({
  url,
  senderKey,
  payload,
  fetchImpl = globalThis.fetch,
  logger = createLogger('webhook'),
}) {
  if (!url) {
    throw new Error('WEBHOOK_URL is not configured');
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (senderKey) {
    headers['X-Webhook-Key'] = senderKey;
    headers.Authorization = `Bearer ${senderKey}`;
  }

  logger.info('POSTing inbound message to webhook', {
    request_id: payload.request_id,
    // Log host only, not full URL if it embeds secrets (unlikely but safer).
    webhook_host: safeHost(url),
  });

  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  const text = await response.text().catch(() => '');
  if (!response.ok) {
    throw new Error(`Webhook HTTP ${response.status}: ${text.slice(0, 200)}`);
  }

  logger.info('Webhook accepted', {
    request_id: payload.request_id,
    status: response.status,
  });

  return { status: response.status, body: text };
}

function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return '(invalid-url)';
  }
}
