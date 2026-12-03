import { INTERNAL_SENTINEL } from "./internal-guard.mjs";
import { redactSecrets } from "./redact.mjs";

/**
 * Compact, extraction-oriented digest of an assistant's tool activity.
 *
 * Durable knowledge (SSH aliases, working build/test/deploy commands, failures and their fixes) mostly lives in
 * the commands an agent ran and what came back, not in its prose. The digest keeps:
 * - `run_command`: the command line, exit code, and a short head/tail output excerpt (failures get more room)
 * - file reads / edits / writes: paths only (never file contents)
 * - `ask_question`: the user's answers (they are explicit user decisions)
 * - other tools: the tool name, plus an error excerpt when the call failed
 * and drops bookkeeping tools, subagent prompts, and this plugin's own memory MCP traffic.
 * Text is redacted before it is truncated: a secret cut in half by an excerpt boundary matches no pattern.
 */

export const DEFAULT_TOOL_DIGEST_MAX_CHARS = 3000;

const SKIP_TOOLS = new Set([
  "update_focus",
  "update_steps",
  "manage_task",
  "schedule",
  "send_message",
  "invoke_subagent",
  "search_marketplace",
]);
const FILE_TOOLS = new Map([
  ["read_file", "read"],
  ["edit_file", "edit"],
  ["write_file", "write"],
]);
const RESULT_HEADER_LINE = /^(?:Created At|Completed At): .*$/;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const COMMAND_MAX_CHARS = 400;
const OUTPUT_OK_CHARS = 280;
const OUTPUT_FAIL_CHARS = 700;
const BG_TASK_MARKER = "Tool is running as a background task with task id:";
const BG_TASK_ID_RE = /^Tool is running as a background task with task id:\s*(\S+)/i;
const BG_TASK_FINISHED_RE = /Task id\s+"([^"]+)"\s+finished with result:\s*([\s\S]*)$/;
const TRAILING_SYSTEM_CLOSE_RE = /\s*<\/SYSTEM_MESSAGE>\s*$/i;
const TRUNCATION_PREVIEW_RE =
  /^The tool's output was truncated[^\n]*\n+(?:Here is a preview[^\n]*:\n)?/i;

function oneLine(text, maxChars) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

function headTail(text, maxChars) {
  const body = String(text || "").trim();
  if (body.length <= maxChars) return body;
  const head = Math.floor(maxChars * 0.4);
  const tail = maxChars - head;
  return `${body.slice(0, head).trimEnd()}\n…\n${body.slice(-tail).trimStart()}`;
}

/** Strip Antigravity's timestamp header lines, ANSI escapes, and CR noise from a tool result body. */
export function cleanToolResult(content) {
  const lines = String(content || "")
    .replace(ANSI_ESCAPE, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  let start = 0;
  while (start < lines.length && RESULT_HEADER_LINE.test(lines[start])) start += 1;
  return lines.slice(start).join("\n").trim();
}

/**
 * Fast, O(1) check for a background-task launch result header without scanning or redacting large stdout.
 */
export function extractBackgroundTaskLaunchFast(call, resultStep) {
  if (call?.name !== "run_command") return null;
  const raw = typeof resultStep?.content === "string" ? resultStep.content : "";
  if (!raw.includes(BG_TASK_MARKER)) return null;
  const head = cleanToolResult(raw.slice(0, 512));
  const match = head.match(BG_TASK_ID_RE);
  if (!match) return null;
  const args = parseArgs(call);
  const command = oneLine(redactSecrets(args.CommandLine), COMMAND_MAX_CHARS);
  if (!command) return null;
  return { taskId: match[1], command };
}

/** Parse exit code, failure flag, state label, and excerpted output from a cleaned & redacted command body. */
export function parseCommandResultBody(redactedBody, { errored = false, hasResult = true } = {}) {
  const body = String(redactedBody || "").replace(TRUNCATION_PREVIEW_RE, "").trim();
  const exitMatch = body.match(/Command exited with code (-?\d+)\./);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  const outIdx = body.indexOf("Command output:");
  const rawOutput = outIdx >= 0 ? body.slice(outIdx + "Command output:".length) : "";
  // Only recognize a background launch from the tool result's own header (never from command stdout).
  const bgMatch = exitCode === null && outIdx < 0 ? body.match(BG_TASK_ID_RE) : null;
  const taskId = bgMatch ? bgMatch[1] : "";
  const failed = errored || (exitCode !== null && exitCode !== 0);

  let state = "";
  if (exitCode !== null) state = `exit ${exitCode}`;
  else if (taskId) state = "running in background";
  else if (errored) state = "error";
  else if (!hasResult) state = "no result";

  let output = "";
  if (exitCode !== null) {
    output = headTail(rawOutput, failed ? OUTPUT_FAIL_CHARS : OUTPUT_OK_CHARS);
  } else if (errored) {
    output = headTail(body, OUTPUT_FAIL_CHARS);
  } else if (hasResult && !taskId && body) {
    output = headTail(body, OUTPUT_OK_CHARS);
  }

  return { exitCode, failed, state, output, taskId };
}

/**
 * Parse a `SYSTEM_MESSAGE` reporting background task completion (`Task id "..." finished with result:`).
 * Strips ONLY the outer trailing `</SYSTEM_MESSAGE>` and redacts the complete body before parsing so a
 * literal `</SYSTEM_MESSAGE>` inside command output can never split a `<private>` block.
 */
export function parseBackgroundTaskResult(systemMessageContent) {
  const raw = String(systemMessageContent || "");
  const match = raw.match(BG_TASK_FINISHED_RE);
  if (!match) return null;
  const taskId = match[1].trim();
  const unwrapped = match[2].replace(TRAILING_SYSTEM_CLOSE_RE, "");
  const body = redactSecrets(cleanToolResult(unwrapped));
  const errored = /^Error\b|timed out|killed|cancelled/i.test(body);
  const parsed = parseCommandResultBody(body, { errored, hasResult: true });
  return {
    taskId,
    exitCode: parsed.exitCode,
    failed: parsed.failed,
    state: parsed.state || "finished",
    output: parsed.output,
  };
}

/** Build a command digest entry for a completed background task. */
export function summarizeBackgroundTaskCompletion(completion, command = "") {
  if (!completion?.taskId) return null;
  const label = command ? `$ ${command}` : `$ [background ${completion.taskId.split("/").pop()}]`;
  return {
    kind: "command",
    command: command || "",
    taskId: completion.taskId,
    line: `${label}  → ${completion.state}`,
    output: completion.output || "",
    failed: Boolean(completion.failed),
  };
}

function parseArgs(call) {
  let args = call?.args ?? call?.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      args = {};
    }
  }
  return args && typeof args === "object" ? args : {};
}

function isOwnMemoryTraffic(name, args) {
  const lower = name.toLowerCase();
  if (/(?:^|_)memory_(?:read|write|search|delete|status|dream_snapshot)$/.test(lower)) return true;
  if (lower === "call_mcp_tool") {
    return /antigravity-mem|memory/i.test(`${args.ServerName || ""} ${args.ToolName || ""}`);
  }
  return false;
}

/**
 * Summarize one tool call and its positional result step into a digest entry, or null to skip it.
 * Entry: { kind: "command" | "file" | "other", line, output, failed, verb?, path? }
 */
export function summarizeToolCall(call, resultStep = null) {
  const name = String(call?.name || "").trim();
  if (!name || SKIP_TOOLS.has(name)) return null;
  const args = parseArgs(call);
  if (isOwnMemoryTraffic(name, args)) return null;
  if (JSON.stringify(args).includes(INTERNAL_SENTINEL)) return null;

  const status = String(resultStep?.status || "");
  const body = resultStep ? redactSecrets(cleanToolResult(resultStep.content)) : "";
  const errored = status === "ERROR" || status === "INVALID" || /^Error\b/.test(body);

  if (name === "run_command") {
    const command = oneLine(redactSecrets(args.CommandLine), COMMAND_MAX_CHARS);
    if (!command) return null;
    const parsed = parseCommandResultBody(body, { errored, hasResult: Boolean(resultStep) });
    return {
      kind: "command",
      command,
      ...(parsed.taskId ? { taskId: parsed.taskId } : {}),
      line: `$ ${command}${parsed.state ? `  → ${parsed.state}` : ""}`,
      output: parsed.output,
      failed: parsed.failed,
    };
  }

  if (FILE_TOOLS.has(name)) {
    const path = oneLine(redactSecrets(args.Path), 240);
    if (!path) return null;
    return {
      kind: "file",
      verb: FILE_TOOLS.get(name),
      path,
      line: `${FILE_TOOLS.get(name)}: ${path}${errored ? "  → error" : ""}`,
      output: errored ? headTail(body, 300) : "",
      failed: errored,
    };
  }

  if (name === "ask_question") {
    return { kind: "other", line: "ask_question → user answered:", output: headTail(body, 500), failed: false };
  }

  if (name === "search_web") {
    return { kind: "other", line: `search_web: ${oneLine(redactSecrets(args.query), 160)}`, output: "", failed: errored };
  }

  if (name === "call_mcp_tool") {
    const label = `mcp ${oneLine(args.ServerName, 60)}.${oneLine(args.ToolName, 60)}`;
    return { kind: "other", line: `${label}${errored ? "  → error" : ""}`, output: errored ? headTail(body, 300) : "", failed: errored };
  }

  return {
    kind: "other",
    line: `${name}${errored ? "  → error" : ""}`,
    output: errored ? headTail(body, 300) : "",
    failed: errored,
  };
}

function indent(text) {
  return String(text || "")
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

function renderEntries(entries, { includeOkOutput }) {
  const lines = [];
  let fileRun = null;
  const flushFiles = () => {
    if (!fileRun) return;
    const shown = fileRun.paths.slice(0, 8);
    const more = fileRun.paths.length - shown.length;
    lines.push(`${fileRun.verb}: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`);
    fileRun = null;
  };

  for (const entry of entries) {
    // Collapse consecutive successful same-verb file operations into one line.
    if (entry.kind === "file" && !entry.failed) {
      if (fileRun && fileRun.verb === entry.verb) {
        if (!fileRun.paths.includes(entry.path)) fileRun.paths.push(entry.path);
      } else {
        flushFiles();
        fileRun = { verb: entry.verb, paths: [entry.path] };
      }
      continue;
    }
    flushFiles();
    lines.push(entry.line);
    if (entry.output && (entry.failed || includeOkOutput || entry.kind !== "command")) {
      lines.push(indent(entry.output));
    }
  }
  flushFiles();
  return lines;
}

/**
 * Render digest entries within `maxChars`, degrading gracefully:
 * full → drop successful command output → keep the head and tail of the activity with the middle elided.
 */
export function renderToolDigest(entries, maxChars = DEFAULT_TOOL_DIGEST_MAX_CHARS) {
  const usable = (entries || []).filter(Boolean);
  if (usable.length === 0) return "";

  let lines = renderEntries(usable, { includeOkOutput: true });
  let text = lines.join("\n");
  if (text.length <= maxChars) return text;

  lines = renderEntries(usable, { includeOkOutput: false });
  text = lines.join("\n");
  if (text.length <= maxChars) return text;

  const headBudget = Math.floor(maxChars * 0.45);
  const tailBudget = maxChars - headBudget - 40;
  const head = [];
  let used = 0;
  let i = 0;
  for (; i < lines.length && used + lines[i].length + 1 <= headBudget; i += 1) {
    head.push(lines[i]);
    used += lines[i].length + 1;
  }
  const tail = [];
  used = 0;
  let j = lines.length - 1;
  for (; j >= i && used + lines[j].length + 1 <= tailBudget; j -= 1) {
    tail.unshift(lines[j]);
    used += lines[j].length + 1;
  }
  const omitted = j - i + 1;
  return [...head, omitted > 0 ? `… (${omitted} lines of tool activity omitted) …` : "", ...tail].filter(Boolean).join("\n");
}
