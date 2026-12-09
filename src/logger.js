const SECRET_KEYS = [
  'botid',
  'bot_id',
  'botsecret',
  'bot_secret',
  'secret',
  'webhook_sender_key',
  'webhooksenderkey',
  'sender_key',
  'senderkey',
  'authorization',
  'x-webhook-key',
];

function shouldRedactKey(key) {
  if (!key) return false;
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9_]/g, '');
  return SECRET_KEYS.some((s) => normalized.includes(s.replace(/[^a-z0-9_]/g, '')));
}

function redactValue(value) {
  if (value == null) return value;
  if (typeof value === 'string') {
    if (value.length <= 4) return '***';
    return `${value.slice(0, 2)}***${value.slice(-2)}`;
  }
  return '***';
}

export function redact(input) {
  if (input == null) return input;
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) return input.map(redact);
  if (typeof input !== 'object') return input;

  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (shouldRedactKey(key)) {
      out[key] = redactValue(value);
    } else if (value && typeof value === 'object') {
      out[key] = redact(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function formatArgs(args) {
  return args.map((arg) => {
    if (arg && typeof arg === 'object') {
      try {
        return JSON.stringify(redact(arg));
      } catch {
        return String(arg);
      }
    }
    return String(arg);
  }).join(' ');
}

export function createLogger(prefix = 'bridge') {
  return {
    info(...args) {
      console.log(`[${prefix}] ${formatArgs(args)}`);
    },
    warn(...args) {
      console.warn(`[${prefix}] ${formatArgs(args)}`);
    },
    error(...args) {
      console.error(`[${prefix}] ${formatArgs(args)}`);
    },
    debug(...args) {
      if (process.env.DEBUG) {
        console.log(`[${prefix}:debug] ${formatArgs(args)}`);
      }
    },
  };
}
