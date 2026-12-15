import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

import { safeRealpath } from "./project.mjs";
import { extractUserTurnText, stripInjectedMemory, unwrapUserRequest } from "./redact.mjs";
import { sanitizeTopicFilename } from "./store.mjs";
import {
  DEFAULT_TOOL_DIGEST_MAX_CHARS,
  extractBackgroundTaskLaunchFast,
  parseBackgroundTaskResult,
  renderToolDigest,
  summarizeBackgroundTaskCompletion,
  summarizeToolCall,
} from "./tool-digest.mjs";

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
    const match = String(transcriptPath).match(/^(.*[/\\]brain)[/\\][^/\\]+[/\\]/);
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
  // Track pre-cursor background task launches & unconsumed calls without full-body redaction on old steps.
  let priorOpenCalls = [];
  let handedOffPriorCalls = false;
  let lastPriorUserContent = "";
  let matchedPriorBgTask = false;
  let matchedPriorBgUser = "";
  const bgCommands = new Map();
  const bgOriginUsers = new Map();
  const bgTasks = new Map();

  const recordToolEntry = (entry, stepIndex) => {
    if (!entry) return;
    if (toolStartStep === null) toolStartStep = stepIndex;
    toolEntries.push(entry);
    if (entry.taskId) {
      if (entry.command) bgCommands.set(entry.taskId, entry.command);
      bgTasks.set(entry.taskId, { command: entry.command || "", entry, flushed: false });
    }
  };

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
    for (const tracked of bgTasks.values()) tracked.flushed = true;
    toolEntries = [];
    toolStartStep = null;
  };

  for (const step of parseJsonlSteps(jsonl)) {
    const index = Number(step.step_index);
    if (!Number.isInteger(index)) continue;

    // Fast-path pre-cursor scan: preserve originating user request, remaining open calls, and background task IDs.
    if (index <= afterStep) {
      if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
        const text = extractUserTurnText(step.content);
        if (text) lastPriorUserContent = text;
        priorOpenCalls = [];
      } else if (includeTools) {
        if (step.type === "PLANNER_RESPONSE") {
          priorOpenCalls = Array.isArray(step.tool_calls) ? [...step.tool_calls] : [];
        } else if (step.type === "GENERIC" && priorOpenCalls.length > 0) {
          const call = priorOpenCalls.shift();
          const bg = extractBackgroundTaskLaunchFast(call, step);
          if (bg) {
            bgCommands.set(bg.taskId, bg.command);
            if (lastPriorUserContent) bgOriginUsers.set(bg.taskId, lastPriorUserContent);
          }
        }
      }
      continue;
    }

    // Carry over any remaining tool_calls from a PLANNER_RESPONSE that straddled `afterStep` (e.g. parallel memory_write + run_command).
    if (!handedOffPriorCalls) {
      handedOffPriorCalls = true;
      if (includeTools && priorOpenCalls.length > 0) {
        openCalls = priorOpenCalls;
        priorOpenCalls = [];
      }
    }

    const isUser = step.type === "USER_INPUT" && step.source === "USER_EXPLICIT";
    const isAssistant = step.type === "PLANNER_RESPONSE";

    if (!isUser && !isAssistant) {
      lastStep = index;
      if (includeTools && step.type === "GENERIC" && openCalls.length > 0) {
        recordToolEntry(summarizeToolCall(openCalls.shift(), step), index);
      } else if (includeTools && step.type === "SYSTEM_MESSAGE" && step.source === "SYSTEM") {
        const completion = parseBackgroundTaskResult(step.content);
        if (completion) {
          const tracked = bgTasks.get(completion.taskId);
          const command = tracked?.command || bgCommands.get(completion.taskId) || "";
          const doneEntry = summarizeBackgroundTaskCompletion(completion, command);
          if (doneEntry) {
            if (!tracked && bgCommands.has(completion.taskId)) {
              matchedPriorBgTask = true;
              matchedPriorBgUser = bgOriginUsers.get(completion.taskId) || lastPriorUserContent;
            }
            if (tracked && !tracked.flushed && tracked.entry) {
              tracked.entry.line = doneEntry.line;
              tracked.entry.output = doneEntry.output;
              tracked.entry.failed = doneEntry.failed;
            } else {
              if (toolStartStep === null) toolStartStep = index;
              toolEntries.push(doneEntry);
            }
          }
        }
      }
      continue;
    }

    if (IN_PROGRESS_STATUSES.has(step.status)) {
      break;
    }

    lastStep = index;
    if (step.status && step.status !== "DONE") continue;

    const content = isUser ? extractUserTurnText(step.content) : stripInjectedMemory(step.content);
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
  return { turns, lastStep, matchedPriorBgTask, matchedPriorBgUser };
}

/**
 * Read the single most recent explicit user turn (plus its final assistant reply, if any)
 * at or before `beforeStep`, used when a projectless back-referencing remember request
 * ("Remember that for next time." / "记一下刚才说的") needs the immediately preceding turn as context.
 */
export function extractPrecedingUserExchange(jsonl, beforeStep = -1) {
  if (!Number.isInteger(beforeStep) || beforeStep < 0) return [];
  const steps = parseJsonlSteps(jsonl);
  let lastUserIdx = -1;
  let lastUserTurn = null;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const index = Number(step.step_index);
    if (!Number.isInteger(index) || index > beforeStep) continue;
    if (step.status && step.status !== "DONE") continue;
    if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
      const content = extractUserTurnText(step.content);
      if (content) {
        lastUserIdx = i;
        lastUserTurn = { stepIndex: index, role: "user", content };
      }
    }
  }
  if (!lastUserTurn) return [];

  const exchange = [lastUserTurn];
  let lastAssistantTurn = null;
  for (let i = lastUserIdx + 1; i < steps.length; i += 1) {
    const step = steps[i];
    const index = Number(step.step_index);
    if (!Number.isInteger(index) || index > beforeStep) continue;
    if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") break;
    if (step.status && step.status !== "DONE") continue;
    if (step.type === "PLANNER_RESPONSE") {
      const content = stripInjectedMemory(step.content);
      if (content) lastAssistantTurn = { stepIndex: index, role: "assistant", content };
    }
  }
  if (lastAssistantTurn) exchange.push(lastAssistantTurn);
  return exchange;
}

function parseJsonObjectLoose(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return {};
  try {
    const first = JSON.parse(raw);
    if (first && typeof first === "object") return first;
    if (typeof first === "string") {
      const second = JSON.parse(first);
      if (second && typeof second === "object") return second;
    }
  } catch {
    // ignore malformed JSON
  }
  return {};
}

function extractMemoryWriteCallInfo(call) {
  const name = String(call?.name || "").toLowerCase();
  const args = parseJsonObjectLoose(call?.args || call?.arguments);
  if (name === "memory_write" || name.endsWith("memory_write")) {
    const scope = String(args.scope || "").trim().toLowerCase();
    return { isWrite: true, scope, clearPending: Boolean(args.clearPending) };
  }
  if (name === "call_mcp_tool") {
    const serverName = String(args.ServerName || args.serverName || "").replace(/^"|"$/g, "").toLowerCase();
    const toolName = String(args.ToolName || args.toolName || "").replace(/^"|"$/g, "").toLowerCase();
    if (toolName === "memory_write" && (!serverName || serverName.includes("antigravity-mem"))) {
      const inner = parseJsonObjectLoose(args.Arguments || args.arguments);
      const scope = String(inner.scope || "").trim().toLowerCase();
      return { isWrite: true, scope, clearPending: Boolean(inner.clearPending) };
    }
  }
  return { isWrite: false, scope: "", clearPending: false };
}

/**
 * Inspect successful `memory_write` MCP tool calls strictly after `afterStep`.
 * Distinguishes project/topic writes from user-only writes, tracks direct (non-pending-drain) writes,
 * and records the latest write step.
 */
export function analyzeMemoryWritesSince(jsonl, afterStep = -1) {
  const steps = parseJsonlSteps(jsonl);
  const scopes = new Set();
  const directScopes = new Set();
  let lastWriteStep = -1;
  let lastProjectWriteStep = -1;
  let lastDirectWriteStep = -1;
  let lastDirectProjectWriteStep = -1;
  let lastDirectUserWriteStep = -1;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const index = Number(step.step_index);
    if (!Number.isInteger(index) || index <= afterStep) continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const writeCalls = [];
    for (let c = 0; c < calls.length; c += 1) {
      const info = extractMemoryWriteCallInfo(calls[c]);
      if (info.isWrite) writeCalls.push({ callIdx: c, scope: info.scope, clearPending: info.clearPending });
    }
    if (writeCalls.length === 0) continue;

    // Collect ONLY GENERIC tool-result steps following this PLANNER_RESPONSE so interleaved SYSTEM_MESSAGEs
    // never shift positional callIdx matching.
    const resultSteps = [];
    for (let j = i + 1; j < steps.length; j += 1) {
      const next = steps[j];
      if (next.type === "PLANNER_RESPONSE" || next.type === "USER_INPUT") break;
      if (next.type !== "GENERIC") continue;
      resultSteps.push(next);
    }

    for (const { callIdx, scope: argScope, clearPending: argClearPending } of writeCalls) {
      const resStep = resultSteps[callIdx] || (writeCalls.length === 1 && calls.length === 1 ? resultSteps[0] : null);
      if (!resStep) continue;
      const status = String(resStep.status || "DONE");
      if (status !== "DONE") continue;
      if (resStep.error) continue;
      const body = String(resStep.content || "");
      if (/Encountered error|"isError"\s*:\s*true|(?:^|\n)Error:\s/i.test(body)) continue;

      let resolvedScope = argScope;
      if (!resolvedScope) {
        const scopeMatch = body.match(/"scope"\s*:\s*"(user|project|topic)"/i);
        resolvedScope = scopeMatch ? scopeMatch[1].toLowerCase() : "project";
      }
      const isPendingDrain = argClearPending || /"clearedPending"\s*:\s*true/i.test(body);
      scopes.add(resolvedScope);
      const resIndex = Number(resStep.step_index);
      const writeStep = Number.isInteger(resIndex) ? resIndex : index;
      lastWriteStep = Math.max(lastWriteStep, writeStep);
      if (resolvedScope === "project" || resolvedScope === "topic") {
        lastProjectWriteStep = Math.max(lastProjectWriteStep, writeStep);
      }
      if (!isPendingDrain) {
        directScopes.add(resolvedScope);
        lastDirectWriteStep = Math.max(lastDirectWriteStep, writeStep);
        if (resolvedScope === "project" || resolvedScope === "topic") {
          lastDirectProjectWriteStep = Math.max(lastDirectProjectWriteStep, writeStep);
        } else if (resolvedScope === "user") {
          lastDirectUserWriteStep = Math.max(lastDirectUserWriteStep, writeStep);
        }
      }
    }
  }

  const scopeList = [...scopes];
  const wroteAny = scopeList.length > 0;
  const wroteProjectOrTopic = scopeList.some((s) => s === "project" || s === "topic");
  const wroteUserOnly = wroteAny && !wroteProjectOrTopic;
  const wroteDirectAny = directScopes.size > 0;
  const wroteDirectProjectOrTopic = directScopes.has("project") || directScopes.has("topic");
  const wroteDirectUser = directScopes.has("user");
  const wroteDirectUserOnly = wroteDirectAny && !wroteDirectProjectOrTopic;
  return {
    wroteAny,
    wroteProjectOrTopic,
    wroteUserOnly,
    wroteDirectAny,
    wroteDirectProjectOrTopic,
    wroteDirectUser,
    wroteDirectUserOnly,
    scopes: scopeList,
    lastWriteStep,
    lastProjectWriteStep,
    lastDirectWriteStep,
    lastDirectProjectWriteStep,
    lastDirectUserWriteStep,
  };
}

function parseToolResultJson(body) {
  const raw = String(body || "").trim();
  if (!raw) return null;
  const direct = parseJsonObjectLoose(raw);
  if (Object.keys(direct).length > 0) return direct;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = parseJsonObjectLoose(raw.slice(start, end + 1));
    if (Object.keys(sliced).length > 0) return sliced;
  }
  return null;
}

function parseToolResultMeta(body) {
  const raw = String(body || "").trim();
  if (!raw) return {};
  const parsed = parseToolResultJson(raw);
  if (parsed) return parsed;
  const out = {};
  const pick = (key) => {
    const m = raw.match(new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`));
    if (!m) return;
    try {
      out[key] = JSON.parse(`"${m[1]}"`);
    } catch {
      out[key] = m[1];
    }
  };
  pick("path");
  pick("projectKey");
  pick("topic");
  return out;
}

function normalizeComparableDir(dirPath) {
  const raw = String(dirPath || "").trim();
  if (!raw) return "";
  const canonical = isAbsolute(raw) ? safeRealpath(raw) : raw;
  const norm = canonical.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? norm.toLowerCase() : norm;
}

function extractMemoryTopicCallInfo(call) {
  const name = String(call?.name || "").toLowerCase();
  const args = parseJsonObjectLoose(call?.args || call?.arguments);
  let toolKind = "";
  let params = args;
  if (name === "memory_read" || name.endsWith("memory_read")) {
    toolKind = "read";
  } else if (name === "memory_write" || name.endsWith("memory_write")) {
    toolKind = "write";
  } else if (name === "call_mcp_tool") {
    const serverName = String(args.ServerName || args.serverName || "").replace(/^"|"$/g, "").toLowerCase();
    const toolName = String(args.ToolName || args.toolName || "").replace(/^"|"$/g, "").toLowerCase();
    if (!serverName || serverName.includes("antigravity-mem")) {
      if (toolName === "memory_read") toolKind = "read";
      else if (toolName === "memory_write") toolKind = "write";
      params = parseJsonObjectLoose(args.Arguments || args.arguments);
    }
  }
  if (!toolKind) return null;
  const scope = String(params?.scope || "").trim().toLowerCase();
  const rawTopic = String(params?.topic || "").trim();
  if (scope !== "topic" || !rawTopic) return null;
  const topic = sanitizeTopicFilename(rawTopic);
  return topic ? { toolKind, topic } : null;
}

/**
 * Return canonical topic filenames (e.g. `debugging.md`) that the agent already read or wrote
 * successfully via MCP in the current compaction epoch (strictly after `afterStep` and any newer CHECKPOINT).
 * When `projectKey` / `topicsDir` is supplied, tool results whose resolved `path` belongs to another
 * project are ignored so reading project B's `deploy.md` never suppresses project A's `deploy.md`.
 */
export function extractTouchedTopicsInEpoch(jsonl, afterStep = -1, { projectKey = "", topicsDir = "" } = {}) {
  const steps = parseJsonlSteps(jsonl);
  let epochStart = Number.isInteger(afterStep) ? afterStep : -1;
  for (const step of steps) {
    if (step.type === "CHECKPOINT" && step.source === "SYSTEM" && Number.isInteger(step.step_index)) {
      if (step.step_index > epochStart) epochStart = step.step_index;
    }
  }

  const expectedTopicsDir = topicsDir ? normalizeComparableDir(topicsDir) : "";
  const touched = new Set();
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const index = Number(step.step_index);
    if (!Number.isInteger(index) || index <= epochStart) continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const topicCalls = [];
    for (let c = 0; c < calls.length; c += 1) {
      const info = extractMemoryTopicCallInfo(calls[c]);
      if (info) topicCalls.push({ callIdx: c, ...info });
    }
    if (topicCalls.length === 0) continue;

    const resultSteps = [];
    for (let j = i + 1; j < steps.length; j += 1) {
      const next = steps[j];
      if (next.type === "PLANNER_RESPONSE" || next.type === "USER_INPUT") break;
      if (next.type !== "GENERIC") continue;
      resultSteps.push(next);
    }

    for (const { callIdx, toolKind, topic } of topicCalls) {
      const resStep = resultSteps[callIdx] || (topicCalls.length === 1 && calls.length === 1 ? resultSteps[0] : null);
      if (!resStep) continue;
      const status = String(resStep.status || "DONE");
      if (status !== "DONE" || resStep.error) continue;
      const body = String(resStep.content || "");
      if (/Encountered error|"isError"\s*:\s*true|(?:^|\n)Error:\s/i.test(body)) continue;
      if (toolKind === "read" && /"exists"\s*:\s*false/i.test(body)) continue;

      const resObj = parseToolResultMeta(body);
      let resolvedTopic = topic;
      if (typeof resObj?.path === "string" && resObj.path.trim()) {
        const normPath = resObj.path.trim().replace(/\\/g, "/");
        const lastSlash = normPath.lastIndexOf("/");
        const parentDir = lastSlash >= 0 ? normalizeComparableDir(normPath.slice(0, lastSlash)) : "";
        const fileName = lastSlash >= 0 ? normPath.slice(lastSlash + 1) : normPath;
        if (expectedTopicsDir && parentDir !== expectedTopicsDir) {
          continue;
        }
        if (!expectedTopicsDir && projectKey) {
          const marker = `/projects/${projectKey}/topics`;
          if (parentDir.includes("/projects/") && !parentDir.endsWith(normalizeComparableDir(marker))) {
            continue;
          }
        }
        const sanitizedFromPath = sanitizeTopicFilename(fileName);
        if (!sanitizedFromPath) continue;
        resolvedTopic = sanitizedFromPath;
      } else {
        if (projectKey && typeof resObj?.projectKey === "string" && resObj.projectKey && resObj.projectKey !== projectKey) {
          continue;
        }
        if (typeof resObj?.topic === "string" && resObj.topic.trim()) {
          const sanitizedFromResult = sanitizeTopicFilename(resObj.topic);
          if (sanitizedFromResult) resolvedTopic = sanitizedFromResult;
        }
      }
      touched.add(resolvedTopic);
    }
  }
  return touched;
}

/**
 * Check whether a *successful* `memory_write` MCP tool call occurred strictly after `afterStep`
 * in this conversation's transcript.
 */
export function hasMemoryWriteToolCallSince(jsonl, afterStep = -1) {
  return analyzeMemoryWritesSince(jsonl, afterStep).wroteAny;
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
