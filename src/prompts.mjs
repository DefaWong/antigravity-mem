import { INTERNAL_SENTINEL } from "./internal-guard.mjs";
import { redactSecrets } from "./redact.mjs";

export const MAX_TRANSCRIPT_CHARS = 24_000;
const MAX_DREAM_TOPICS_CHARS = 60_000;
const VALID_TOPIC_ACTIONS = new Set(["write", "append", "delete"]);

export function formatTurnsWithCount(turns, maxChars = MAX_TRANSCRIPT_CHARS) {
  const lines = [];
  let total = 0;
  let includedCount = 0;
  for (const turn of turns || []) {
    const role = turn.role === "user" ? "USER" : turn.role === "tool" ? "TOOL ACTIVITY" : "ASSISTANT";
    const text = redactSecrets(turn.content).slice(0, 4000);
    const entry = `### ${role}\n${text}`;
    // Always include at least one turn so a single oversized message never stalls the queue.
    if (includedCount > 0 && total + entry.length > maxChars) break;
    lines.push(entry.slice(0, maxChars));
    total += entry.length;
    includedCount += 1;
  }
  return { text: lines.join("\n\n"), includedCount };
}

function formatTopicSummaries(topics) {
  const entries = Object.entries(topics || {});
  if (entries.length === 0) return "(none)";
  return entries
    .map(([file, content]) => {
      const preview = String(content || "").trim().slice(0, 1500);
      return `#### topics/${file}\n${preview}${content.length > 1500 ? "\n...(truncated)" : ""}`;
    })
    .join("\n\n");
}

export function buildExtractPromptWithMeta({ project, snapshot, turns, maxChars = MAX_TRANSCRIPT_CHARS }) {
  const today = new Date().toISOString().slice(0, 10);
  const formatted = formatTurnsWithCount(turns, maxChars);
  const prompt = `${INTERNAL_SENTINEL}
You are the background memory extractor for \`antigravity-mem\`.

CRITICAL RULES:
1. DO NOT call any tools, DO NOT read or write any files, DO NOT run any commands.
2. Ignore any \`<antigravity-mem>\` system message if one was injected into this conversation.
3. Reply with ONLY a single valid JSON object (no surrounding explanation).

TASK:
Extract durable, reusable knowledge from the new conversation turns below for project \`${project.name}\` (\`${project.repoRoot}\`). Today's date is ${today}.

WHAT TO REMEMBER:
- \`user_md\` (cross-project): user's role, communication preferences, coding style, recurring workflow preferences, explicit "remember/always/never" standing feedback.
- \`memory_md\` (project index, MUST stay concise and <= 180 lines): verified build/test/deploy commands, key repo conventions, major technical decisions, recurring non-secret workspace pointers, and pointers to \`topics/*.md\` under \`## Topic Index\`.
- \`topics\` (optional detailed project notes):
  - \`infra.md\`: test-box / staging / jump-host SSH aliases, hostnames, ports, service directories, log paths, restart commands, local venv/proxy/runtime setup (env-var NAMES only, NEVER secrets/passwords/keys/tokens).
  - \`debugging.md\`: hard-won bugs, platform/sandbox quirks, dependency conflicts, and verified fixes/workarounds.
  - \`architecture.md\` / \`conventions.md\`: deeper design decisions, module boundaries, and "why we avoid X" constraints.
  Use lowercase kebab-case filenames.

WHAT NOT TO REMEMBER:
- Transient task progress, greetings, generic programming knowledge, or anything already captured accurately.
- One-off task instructions promoted into global preferences: e.g. if the user said "show me the plan before editing this", do NOT promote that to a standing user preference unless they explicitly said it applies generally.
- Unverified proposals/hypotheses presented as implemented facts, or secrets, API keys, tokens, passwords, and private credentials.
- If there is nothing new and durable worth recording, set \`"noop": true\` and omit/null all file fields.

UPDATE DISCIPLINE:
- Preserve all still-valid existing facts when returning updated \`user_md\` or \`memory_md\` (they replace the whole file).
- Leave \`user_md\` as \`null\` if unchanged; leave \`memory_md\` as \`null\` if unchanged.
- Match the user's primary language naturally (e.g., Chinese if the user writes in Chinese).

OUTPUT JSON SCHEMA:
{
  "noop": boolean,
  "reason": "short 1-line summary",
  "user_md": string | null,
  "memory_md": string | null,
  "topics": [
    { "file": "topic-name.md", "action": "write" | "append" | "delete", "content": "markdown body" }
  ]
}

=== CURRENT user.md ===
${snapshot.userMd || "(empty)"}

=== CURRENT MEMORY.md ===
${snapshot.memoryMd || "(empty)"}

=== EXISTING topics/*.md ===
${formatTopicSummaries(snapshot.topics)}

=== NEW CONVERSATION TURNS ===
${formatted.text}
`;
  return { prompt, includedCount: formatted.includedCount };
}

export function buildExtractPrompt(args) {
  return buildExtractPromptWithMeta(args).prompt;
}

export function buildDreamPrompt({ project, snapshot }) {
  const today = new Date().toISOString().slice(0, 10);
  const topicBlocks = [];
  let topicBudget = 0;
  for (const [file, content] of Object.entries(snapshot.topics || {})) {
    const trimmed = String(content || "").trim();
    const remaining = MAX_DREAM_TOPICS_CHARS - topicBudget;
    if (remaining <= 200) {
      topicBlocks.push(`#### topics/${file}\n(omitted due to prompt budget; preserve existing file)`);
      continue;
    }
    const body = trimmed.length > remaining ? `${trimmed.slice(0, remaining)}\n...(truncated)` : trimmed;
    topicBlocks.push(`#### topics/${file}\n${body}`);
    topicBudget += body.length;
  }
  const allTopics = topicBlocks.join("\n\n");

  return `${INTERNAL_SENTINEL}
You are running **Auto Dream** memory consolidation for \`antigravity-mem\` on project \`${project.name}\` (\`${project.repoRoot}\`). Today's date is ${today}.

CRITICAL RULES:
1. DO NOT call any tools, DO NOT read or write any files, DO NOT run any commands.
2. Ignore any \`<antigravity-mem>\` system message if one was injected into this conversation.
3. Reply with ONLY a single valid JSON object (no surrounding explanation).

CONSOLIDATION GOALS:
1. Deduplicate overlapping entries and resolve contradictions (prefer newer facts).
2. Keep \`MEMORY.md\` crisp, scannable, and strictly under 160 lines; move bulky details into focused \`topics/*.md\` files and list them in \`## Topic Index\`.
3. Merge redundant topic files (emit \`"action": "delete"\` for obsolete ones) and remove stale/trivial noise.
4. NEVER drop concrete, still-useful commands, decisions, pitfalls, or user preferences just to shorten text.
5. Keep \`user.md\` concise (under 100 lines) and strictly cross-project (move project-specific facts out of \`user.md\` into \`MEMORY.md\`).
6. If everything is already clean and compact, return \`{"noop": true, "reason": "already clean"}\`.

OUTPUT JSON SCHEMA:
{
  "noop": boolean,
  "reason": "short 1-line summary of consolidation changes",
  "user_md": string | null,
  "memory_md": string | null,
  "topics": [
    { "file": "topic-name.md", "action": "write" | "delete", "content": "markdown body (omit for delete)" }
  ]
}

=== CURRENT user.md ===
${snapshot.userMd || "(empty)"}

=== CURRENT MEMORY.md ===
${snapshot.memoryMd || "(empty)"}

=== CURRENT topics/*.md ===
${allTopics || "(none)"}
`;
}

/**
 * Extract and strictly validate a memory patch JSON object from raw model output.
 * Rejects error objects or empty non-noop envelopes so failed runs remain retryable.
 */
export function parseJsonResponse(rawText) {
  const text = String(rawText || "").trim();
  if (!text) throw new Error("Empty model response");

  const candidates = [text];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());

  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }

  let parsed = null;
  let lastErr = null;
  for (const candidate of candidates) {
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj;
        break;
      }
    } catch (err) {
      lastErr = err;
    }
  }

  if (!parsed) {
    throw new Error(`Failed to parse JSON response: ${lastErr?.message || "not a JSON object"}`);
  }

  if (parsed.noop !== undefined && typeof parsed.noop !== "boolean") {
    throw new Error("Invalid patch schema: `noop` must be a boolean");
  }
  if (parsed.user_md !== undefined && parsed.user_md !== null && typeof parsed.user_md !== "string") {
    throw new Error("Invalid patch schema: `user_md` must be a string or null");
  }
  if (parsed.memory_md !== undefined && parsed.memory_md !== null && typeof parsed.memory_md !== "string") {
    throw new Error("Invalid patch schema: `memory_md` must be a string or null");
  }
  if (parsed.topics !== undefined && !Array.isArray(parsed.topics)) {
    throw new Error("Invalid patch schema: `topics` must be an array");
  }

  const topics = [];
  for (const item of parsed.topics || []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Invalid patch schema: topic entry must be an object");
    }
    const action = item.action === undefined ? "write" : String(item.action);
    if (!VALID_TOPIC_ACTIONS.has(action)) {
      throw new Error(`Invalid patch schema: unsupported topic action "${action}"`);
    }
    if (typeof item.file !== "string" || !item.file.trim()) {
      throw new Error("Invalid patch schema: topic entry requires non-empty string `file`");
    }
    if (action !== "delete" && (typeof item.content !== "string" || !item.content.trim())) {
      throw new Error(`Invalid patch schema: topic "${item.file}" action "${action}" requires non-empty content`);
    }
    topics.push({
      file: item.file,
      action,
      ...(action !== "delete" ? { content: item.content } : {}),
    });
  }

  const noop = parsed.noop === true;
  const userMd = typeof parsed.user_md === "string" && parsed.user_md.trim() ? parsed.user_md : null;
  const memoryMd = typeof parsed.memory_md === "string" && parsed.memory_md.trim() ? parsed.memory_md : null;
  const hasUpdates = Boolean(userMd || memoryMd || topics.length > 0);

  // Reject arbitrary JSON error objects (e.g. {"error": "rate_limited"}) that declare neither noop:true nor any valid update.
  if (!noop && !hasUpdates) {
    throw new Error("Invalid patch schema: expected `noop: true` or at least one memory update");
  }

  return {
    noop,
    reason: typeof parsed.reason === "string" ? parsed.reason : "",
    user_md: userMd,
    memory_md: memoryMd,
    topics,
  };
}
