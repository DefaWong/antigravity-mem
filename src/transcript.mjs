import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { stripInjectedMemory, unwrapUserRequest } from "./redact.mjs";
import { DEFAULT_TOOL_DIGEST_MAX_CHARS, renderToolDigest, summarizeToolCall } from "./tool-digest.mjs";

const IN_PROGRESS_STATUSES = new Set(["PENDING", "QUEUED", "WAITING", "RUNNING", "GENERATING"]);

/**
 * Prefer untruncated `transcript_full.jsonl` beside `transcript.jsonl` when present.
 */
export function resolveFullTranscriptPath(transcriptPath) {
  if (!transcriptPath) return "";
  if (basename(transcriptPath) !== "transcript.jsonl") return transcriptPath;
  const full = join(dirname(transcriptPath), "transcript_full.jsonl");
  return existsSync(full) ? full : transcriptPath;
}

/**
 * Derive `<appDataDir>/brain` root from a hook's transcriptPath or environment.
 */
export function resolveBrainDir(transcriptPath = "", env = process.env) {
  if (transcriptPath) {
    const match = String(transcriptPath).match(/^(.*\/brain)\/[^/]+\//);
    if (match) return match[1];
  }
  if (env.ANTIGRAVITY_APP_DATA_DIR) {
    return join(env.ANTIGRAVITY_APP_DATA_DIR, "brain");
  }
  return join(homedir(), ".gemini", "antigravity", "brain");
}

export function transcriptPathForConversation(brainDir, conversationId) {
  const logsDir = join(brainDir, conversationId, ".system_generated", "logs");
  const full = join(logsDir, "transcript_full.jsonl");
  if (existsSync(full)) return full;
  return join(logsDir, "transcript.jsonl");
}

/** Read only the first `maxBytes` of a transcript synchronously. */
export function readTranscriptHeadSync(transcriptPath, maxBytes = 32_768) {
  const path = resolveFullTranscriptPath(transcriptPath);
  if (!path || !existsSync(path)) return "";
  try {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** Read only the last `maxBytes` of a transcript synchronously, dropping a leading partial line. */
export function readTranscriptTailSync(transcriptPath, maxBytes = 524_288) {
  const path = resolveFullTranscriptPath(transcriptPath);
  if (!path || !existsSync(path)) return "";
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      const start = Math.max(0, size - maxBytes);
      const length = size - start;
      const buf = Buffer.alloc(length);
      const bytesRead = readSync(fd, buf, 0, length, start);
      let text = buf.subarray(0, bytesRead).toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        text = nl >= 0 ? text.slice(nl + 1) : "";
      }
      return text;
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

/**
 * Return the latest explicit user request `{ stepIndex, content }` in a JSONL chunk, or null.
 * Tolerates a partially flushed trailing line.
 */
export function latestUserInputStep(jsonl) {
  let latest = null;
  for (const line of String(jsonl || "").split("\n")) {
    if (!line.includes('"USER_INPUT"')) continue;
    try {
      const step = JSON.parse(line);
      if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT" && Number.isInteger(step.step_index)) {
        latest = { stepIndex: step.step_index, content: unwrapUserRequest(step.content || "") };
      }
    } catch {
      // Ignore partial line.
    }
  }
  return latest;
}

export function parseJsonlSteps(jsonl) {
  const steps = [];
  for (const line of String(jsonl || "").split("\n")) {
    if (!line.trim()) continue;
    try {
      const step = JSON.parse(line);
      if (step && typeof step === "object") steps.push(step);
    } catch {
      // Stop on a partially flushed trailing line.
      break;
    }
  }
  return steps;
}

/**
 * Read the opening task prompt from a transcript:
 * - Either the first explicit `USER_INPUT` (`source: "USER_EXPLICIT"`), OR
 * - An `invoke_subagent` task message (`type: "SYSTEM_MESSAGE", source: "SYSTEM"` with `[Message] ... content=...`).
 *
 * Explicitly ignores `SYSTEM_SDK` hook injections (such as `<antigravity-mem>` Auto Dream hints)
 * so normal user conversations are never misclassified as internal.
 */
export function readOpeningUserPromptSync(transcriptPath) {
  const head = readTranscriptHeadSync(transcriptPath, 65_536);
  for (const step of parseJsonlSteps(head)) {
    if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
      return unwrapUserRequest(step.content || "");
    }
    if (step.type === "SYSTEM_MESSAGE" && step.source === "SYSTEM") {
      const content = String(step.content || "");
      const msgMatch = content.match(/\[Message\][^\n]*?\bcontent=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/);
      if (msgMatch?.[1]) {
        return msgMatch[1].trim();
      }
    }
  }
  return "";
}

/**
 * Return step_index of the latest Antigravity compaction CHECKPOINT step, or null if none.
 */
export function latestCheckpointStep(jsonl) {
  let latest = null;
  for (const line of String(jsonl || "").split("\n")) {
    if (!line.includes('"CHECKPOINT"')) continue;
    try {
      const step = JSON.parse(line);
      if (step.type === "CHECKPOINT" && step.source === "SYSTEM" && Number.isInteger(step.step_index)) {
        latest = step.step_index;
      }
    } catch {
      // Ignore partial line.
    }
  }
  return latest;
}

/**
 * Extract finished user & assistant turns strictly after `afterStep`.
 * Skips non-DONE background GENERIC/tool steps so they never stall the cursor,
 * while pausing before in-flight USER_INPUT / PLANNER_RESPONSE steps at the tail.
 *
 * With `includeTools` (default), the assistant's tool activity between text turns is condensed into
 * `role: "tool"` turns (commands + exit codes + short output, file paths, user answers) so extraction can
 * see what was actually run. Each PLANNER_RESPONSE's `tool_calls` map positionally onto the result steps
 * that follow it.
 */
export function extractIncrementalTurns(
  jsonl,
  afterStep = -1,
  { includeTools = true, toolDigestMaxChars = DEFAULT_TOOL_DIGEST_MAX_CHARS } = {},
) {
  const turns = [];
  let lastStep = afterStep;
  let toolEntries = [];
  let toolStartStep = null;
  let openCalls = [];

  const settleOpenCalls = () => {
    // Calls whose result step never arrived (interrupted turn) are still worth recording as attempted.
    for (const call of openCalls) {
      const entry = summarizeToolCall(call, null);
      if (entry) toolEntries.push(entry);
    }
    openCalls = [];
  };
  const flushTools = () => {
    settleOpenCalls();
    const content = stripInjectedMemory(renderToolDigest(toolEntries, toolDigestMaxChars));
    if (content) turns.push({ stepIndex: toolStartStep, role: "tool", content });
    toolEntries = [];
    toolStartStep = null;
  };

  for (const step of parseJsonlSteps(jsonl)) {
    const index = Number(step.step_index);
    if (!Number.isInteger(index) || index <= afterStep) continue;

    const isUser = step.type === "USER_INPUT" && step.source === "USER_EXPLICIT";
    const isAssistant = step.type === "PLANNER_RESPONSE";

    if (!isUser && !isAssistant) {
      lastStep = index;
      if (includeTools && step.type === "GENERIC" && openCalls.length > 0) {
        const entry = summarizeToolCall(openCalls.shift(), step);
        if (entry) toolEntries.push(entry);
      }
      continue;
    }

    if (IN_PROGRESS_STATUSES.has(step.status)) {
      break;
    }

    lastStep = index;
    if (step.status && step.status !== "DONE") continue;

    const content = isUser ? unwrapUserRequest(step.content) : stripInjectedMemory(step.content);
    if (includeTools && (isUser || content)) flushTools();
    if (content) {
      turns.push({
        stepIndex: index,
        role: isUser ? "user" : "assistant",
        content,
      });
    }
    if (includeTools && isAssistant) {
      settleOpenCalls();
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length > 0) {
        openCalls = [...calls];
        if (toolStartStep === null) toolStartStep = index;
      }
    }
  }
  if (includeTools) flushTools();
  return { turns, lastStep };
}

function isMemoryWriteCall(call) {
  const name = String(call?.name || "").toLowerCase();
  if (name === "memory_write" || name.endsWith("memory_write")) return true;
  if (name === "call_mcp_tool") {
    const args = call?.args || call?.arguments || {};
    let parsedArgs = args;
    if (typeof args === "string") {
      try {
        parsedArgs = JSON.parse(args);
      } catch {
        parsedArgs = {};
      }
    }
    const serverName = String(parsedArgs.ServerName || parsedArgs.serverName || "").replace(/^"|"$/g, "").toLowerCase();
    const toolName = String(parsedArgs.ToolName || parsedArgs.toolName || "").replace(/^"|"$/g, "").toLowerCase();
    if (toolName === "memory_write" && (!serverName || serverName.includes("antigravity-mem"))) return true;
  }
  return false;
}

/**
 * Check whether a *successful* `memory_write` MCP tool call occurred strictly after `afterStep`
 * in this conversation's transcript.
 */
export function hasMemoryWriteToolCallSince(jsonl, afterStep = -1) {
  const steps = parseJsonlSteps(jsonl);
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const index = Number(step.step_index);
    if (!Number.isInteger(index) || index <= afterStep) continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const writeCallIndices = [];
    for (let c = 0; c < calls.length; c += 1) {
      if (isMemoryWriteCall(calls[c])) writeCallIndices.push(c);
    }
    if (writeCallIndices.length === 0) continue;

    // Collect immediate tool-result steps following this PLANNER_RESPONSE (before the next PLANNER_RESPONSE/USER_INPUT).
    const resultSteps = [];
    for (let j = i + 1; j < steps.length; j += 1) {
      const next = steps[j];
      if (next.type === "PLANNER_RESPONSE" || next.type === "USER_INPUT") break;
      resultSteps.push(next);
    }

    // If result steps exist, require the corresponding result step to be DONE with no error payload.
    for (const callIdx of writeCallIndices) {
      const resStep = resultSteps[callIdx] || resultSteps[0];
      if (!resStep) continue;
      const status = String(resStep.status || "DONE");
      if (status !== "DONE") continue;
      if (resStep.error) continue;
      const body = String(resStep.content || "");
      if (/Encountered error|"isError"\s*:\s*true|(?:^|\n)Error:\s/i.test(body)) continue;
      return true;
    }
  }
  return false;
}

/**
 * Read the final completed PLANNER_RESPONSE text from a conversation's transcript.
 */
export async function readFinalAssistantReply(transcriptPath) {
  const path = resolveFullTranscriptPath(transcriptPath);
  if (!path || !existsSync(path)) return "";
  const jsonl = await readFile(path, "utf8").catch(() => "");
  let lastReply = "";
  for (const step of parseJsonlSteps(jsonl)) {
    if (step.type === "PLANNER_RESPONSE" && (!step.status || step.status === "DONE")) {
      const text = String(step.content || "").trim();
      if (text) lastReply = text;
    }
  }
  return lastReply;
}

export function readTranscriptSync(transcriptPath) {
  const path = resolveFullTranscriptPath(transcriptPath);
  if (!path || !existsSync(path)) return "";
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
