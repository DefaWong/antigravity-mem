import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { unwrapUserRequest } from "./redact.mjs";

export const INTERNAL_SENTINEL = "<!-- ANTIGRAVITY_MEM_INTERNAL -->";
const SESSION_TTL_MS = 60 * 60 * 1000;

function readRegistrySync(filePath) {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function registerInternalSession(filePath, conversationId) {
  if (!conversationId) return;
  const now = Date.now();
  const current = readRegistrySync(filePath);
  const pruned = {};
  for (const [id, ts] of Object.entries(current)) {
    if (now - Number(ts || 0) < SESSION_TTL_MS) pruned[id] = ts;
  }
  pruned[conversationId] = now;
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(pruned, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tmp, filePath);
}

export function isRegisteredInternalSession(filePath, conversationId) {
  if (!conversationId) return false;
  const current = readRegistrySync(filePath);
  const ts = Number(current[conversationId] || 0);
  return ts > 0 && Date.now() - ts < SESSION_TTL_MS;
}

/**
 * Match the internal sentinel ONLY at the start of an actual user prompt, never
 * when quoted inside an injected Auto Dream system message or prose.
 */
export function hasInternalSentinel(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return unwrapUserRequest(text).trimStart().startsWith(INTERNAL_SENTINEL);
}

/**
 * Multi-layer recursion guard so internal extraction/Dream conversations can NEVER
 * trigger hooks that spawn further extractions, while normal sessions receiving an
 * Auto Dream hint that quotes the sentinel are NOT misclassified.
 */
export function isInternalInvocation(input, paths, openingUserPrompt = "") {
  if (process.env.ANTIGRAVITY_MEM_DISABLE === "1") return true;
  if (hasInternalSentinel(input?.lastUserInput)) return true;
  if (hasInternalSentinel(openingUserPrompt)) return true;
  if (isRegisteredInternalSession(paths.internalSessionsFile, input?.conversationId)) return true;
  return false;
}
