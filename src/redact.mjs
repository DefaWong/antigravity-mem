const INJECTED_MEMORY_BLOCK = /<antigravity-mem\b[^>]*>[\s\S]*?<\/antigravity-mem>/g;
const USER_REQUEST_ENVELOPE = /^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const PRIVATE_BLOCK = /<private>[\s\S]*?<\/private>/gi;

const STANDALONE_SECRET_PATTERNS = [
  // PEM private keys
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // Common API tokens & keys
  /\b(?:sk-proj-|sk-ant-|sk-)[a-zA-Z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bglpat-[0-9A-Za-z_-]{20,}\b/g,
];

// Bearer header tokens
const BEARER_PATTERN = /(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/gi;

// Key/value assignments — supports both bare (`password=abc...`) and quoted JSON (`"password": "abc..."`)
const ASSIGNED_SECRET_PATTERN =
  /((?:["']?)(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|secret|token|password|passwd|csrf[_-]?token)(?:["']?)\s*[:=]\s*)(["']?)([A-Za-z0-9._~+/!@#$%^&*-]{8,})(\2)/gi;

/** Remove any injected <antigravity-mem> context block from text. */
export function stripInjectedMemory(text) {
  return String(text || "").replace(INJECTED_MEMORY_BLOCK, "").trim();
}

/** Unwrap Antigravity's leading <USER_REQUEST>...</USER_REQUEST> wrapper. */
export function unwrapUserRequest(text) {
  const raw = String(text || "");
  const match = raw.match(USER_REQUEST_ENVELOPE);
  return stripInjectedMemory(match ? match[1] : raw);
}

/** Redact credentials, tokens, private keys, and <private>...</private> blocks. */
export function redactSecrets(text) {
  let out = String(text || "").replace(PRIVATE_BLOCK, "[REDACTED_PRIVATE]");
  for (const pattern of STANDALONE_SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  out = out.replace(BEARER_PATTERN, "$1[REDACTED]");
  out = out.replace(ASSIGNED_SECRET_PATTERN, (full, prefix, openQuote, value, closeQuote) => {
    // Skip obvious placeholders or already-redacted values
    if (/^(?:REDACTED|YOUR_.*|<[^>]+>|\$\{[^}]+\}|\$[A-Z0-9_]+|null|true|false|undefined)$/i.test(value)) {
      return full;
    }
    return `${prefix}${openQuote}[REDACTED]${closeQuote}`;
  });
  return out;
}

/** Escape closing tag so untrusted memory text cannot break out of <antigravity-mem>. */
export function escapeMemoryTag(text) {
  return String(text || "").replace(/<\/antigravity-mem>/gi, "&lt;/antigravity-mem&gt;");
}
