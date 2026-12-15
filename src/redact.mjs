const INJECTED_MEMORY_BLOCK = /<antigravity-mem\b[^>]*>[\s\S]*?<\/antigravity-mem>/g;
const USER_REQUEST_ENVELOPE = /(?:^|\n)<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const ARTIFACT_APPROVAL_RE = /The user has approved this document\./i;
const ARTIFACT_URI_NAME_RE = /Comments on artifact URI:\s*\S*\/([^/\s\n]+)/i;
const ADDITIONAL_METADATA_BLOCK = /<ADDITIONAL_METADATA\b[^>]*>[\s\S]*?<\/ADDITIONAL_METADATA>/gi;
const USER_SETTINGS_CHANGE_BLOCK = /<USER_SETTINGS_CHANGE\b[^>]*>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi;
const PRIVATE_BLOCK = /<private>[\s\S]*?<\/private>/gi;

const STANDALONE_SECRET_PATTERNS = [
  // PEM private keys
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // Common API tokens & keys
  /\b(?:sk-proj-|sk-ant-|sk-live-|sk-test-|sk-)[a-zA-Z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bglpat-[0-9A-Za-z_-]{20,}\b/g,
  // Bare JWTs (3 dot-separated base64url segments starting with eyJ)
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

// Google OAuth2 access tokens (`ya29.<seg>` or multi-dot `ya29.c.<seg>.<seg>`), without swallowing trailing prose periods
const GOOGLE_OAUTH_PATTERN = /\bya29\.[0-9A-Za-z_-]+(?:\.[0-9A-Za-z_-]+)*/g;

// Bearer header tokens
const BEARER_PATTERN = /(Bearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/gi;

// Key/value assignments — supports both bare (`password=abc...`) and quoted JSON (`"password": "abc..."`)
const ASSIGNED_SECRET_PATTERN =
  /((?:["']?)(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|secret|token|password|passwd|csrf[_-]?token)(?:["']?)\s*[:=]\s*)(["']?)([A-Za-z0-9._~+/!@#$%^&*-]{8,})(\2)/gi;

// CLI secrets that show up in recorded shell commands: `--password hunter2`, `sshpass -p 'x'`, `https://user:pass@host`
const CLI_FLAG_SECRET_PATTERN =
  /((?:^|\s)--?(?:password|passwd|pass|token|secret|api[_-]?key|auth[_-]?token|access[_-]?token)\s+)(["']?)([^\s"']{4,})(\2)/gi;
const SSHPASS_PATTERN = /(\bsshpass\s+-p\s*)(["']?)([^\s"']+)(\2)/g;
const URL_CREDENTIALS_PATTERN = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)([^\s@/]{3,})(@)/gi;
const SECRET_PLACEHOLDER = /^(?:\[?REDACTED\]?|YOUR_.*|<[^>]+>|\$\{[^}]+\}|\$[A-Za-z0-9_]+|\*+|x{3,}|null|true|false|undefined)$/i;

/** Remove any injected <antigravity-mem> context block from text. */
export function stripInjectedMemory(text) {
  return String(text || "").replace(INJECTED_MEMORY_BLOCK, "").trim();
}

/** Unwrap Antigravity's <USER_REQUEST>...</USER_REQUEST> wrapper and strip system metadata blocks (for recall/guard). */
export function unwrapUserRequest(text) {
  const raw = String(text || "");
  const match = raw.match(USER_REQUEST_ENVELOPE);
  if (match) return stripInjectedMemory(match[1]);
  const cleaned = raw
    .replace(ADDITIONAL_METADATA_BLOCK, "")
    .replace(USER_SETTINGS_CHANGE_BLOCK, "");
  return stripInjectedMemory(cleaned);
}

/**
 * Extract user turn text for memory extraction: preserves explicit artifact approval confirmations
 * (without leaking local paths or conversation UUIDs) even when `<USER_REQUEST>` is empty.
 */
export function extractUserTurnText(text) {
  const unwrapped = unwrapUserRequest(text);
  if (unwrapped) return unwrapped;
  const raw = String(text || "");
  if (ARTIFACT_APPROVAL_RE.test(raw)) {
    const uriMatch = raw.match(ARTIFACT_URI_NAME_RE);
    const name = uriMatch?.[1] ? uriMatch[1].replace(/[^\w.-]/g, "").slice(0, 120) : "";
    return name ? `User approved artifact: ${name}` : "User approved the proposed document.";
  }
  return "";
}

/** Redact credentials, tokens, private keys, and <private>...</private> blocks. */
export function redactSecrets(text) {
  let out = String(text || "").replace(PRIVATE_BLOCK, "[REDACTED_PRIVATE]");
  // Run contextual whole-value redactors before standalone token patterns so multi-segment tokens
  // (e.g. `Bearer ya29.xxx.trailing` or `access_token="ya29.xxx.trailing"`) are never truncated mid-value.
  out = out.replace(URL_CREDENTIALS_PATTERN, (full, prefix, value, at) =>
    SECRET_PLACEHOLDER.test(value) ? full : `${prefix}[REDACTED]${at}`,
  );
  out = out.replace(BEARER_PATTERN, (full, prefix, token) => {
    const trail = token.match(/\.+$/)?.[0] || "";
    const core = trail ? token.slice(0, -trail.length) : token;
    if (core.length < 20) return full;
    return `${prefix}[REDACTED]${trail}`;
  });
  out = out.replace(ASSIGNED_SECRET_PATTERN, (full, prefix, openQuote, value, closeQuote) => {
    // Skip obvious placeholders or already-redacted values
    if (/^(?:REDACTED|YOUR_.*|<[^>]+>|\$\{[^}]+\}|\$[A-Z0-9_]+|null|true|false|undefined)$/i.test(value)) {
      return full;
    }
    return `${prefix}${openQuote}[REDACTED]${closeQuote}`;
  });
  const redactValue = (full, prefix, openQuote, value, closeQuote) =>
    SECRET_PLACEHOLDER.test(value) ? full : `${prefix}${openQuote}[REDACTED]${closeQuote}`;
  out = out.replace(CLI_FLAG_SECRET_PATTERN, redactValue);
  out = out.replace(SSHPASS_PATTERN, redactValue);
  out = out.replace(GOOGLE_OAUTH_PATTERN, (match) => (match.length >= 35 ? "[REDACTED]" : match));
  for (const pattern of STANDALONE_SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

const RESERVED_BOUNDARY_TAG_RE =
  /<(\s*\/?\s*(?:antigravity-mem|agent_memory|relevant_memories|memory_instructions|memory_session_notice|context_summary|system_message|user_request|user_rules|guidelines)\b[^>]*)>/gi;

/** Escape <antigravity-mem> and Antigravity host reserved boundary tags so memory text cannot spoof system structure. */
export function escapeMemoryTag(text) {
  return String(text || "").replace(RESERVED_BOUNDARY_TAG_RE, "&lt;$1&gt;");
}
