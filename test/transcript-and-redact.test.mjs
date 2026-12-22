import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isExcludedWorkspace } from "../src/project.mjs";
import { buildDreamPrompt, formatTurnsWithCount, parseJsonResponse } from "../src/prompts.mjs";
import { escapeMemoryTag, extractUserTurnText, redactSecrets, stripInjectedMemory, unwrapUserRequest } from "../src/redact.mjs";
import {
  analyzeMemoryWritesSince,
  extractIncrementalTurns,
  hasMemoryWriteToolCallSince,
  latestCheckpointStep,
  readOpeningUserPromptSync,
  resolveBrainDir,
  resolveFullTranscriptPath,
} from "../src/transcript.mjs";

const step = (index, fields) => `${JSON.stringify({ step_index: index, status: "DONE", ...fields })}\n`;

test("transcript extraction unwraps USER_REQUEST, skips running tools, and advances cursor cleanly", () => {
  const jsonl =
    step(0, {
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "<USER_REQUEST>\nAlways run npm test before pushing.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>",
    }) +
    step(1, { source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: "<antigravity-mem>old</antigravity-mem>" }) +
    step(2, { source: "MODEL", type: "GENERIC", content: "bg task", status: "RUNNING" }) +
    step(3, { source: "MODEL", type: "PLANNER_RESPONSE", content: "aborted", status: "CANCELED" }) +
    step(4, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Got it, I will run npm test first." }) +
    step(5, { source: "MODEL", type: "PLANNER_RESPONSE", content: "still typing...", status: "RUNNING" });

  const first = extractIncrementalTurns(jsonl, -1);
  assert.equal(first.lastStep, 4);
  assert.deepEqual(
    first.turns.map((t) => [t.role, t.content]),
    [
      ["user", "Always run npm test before pushing."],
      ["assistant", "Got it, I will run npm test first."],
    ],
  );

  // Once step 5 finishes, only step 5 is returned on the next pass.
  const finished =
    jsonl.slice(0, jsonl.lastIndexOf('{"step_index":5')) +
    step(5, { source: "MODEL", type: "PLANNER_RESPONSE", content: "still typing...", status: "DONE" });
  const second = extractIncrementalTurns(finished, first.lastStep);
  assert.equal(second.lastStep, 5);
  assert.deepEqual(
    second.turns.map((t) => [t.role, t.content]),
    [["assistant", "still typing..."]],
  );
});

test("hasMemoryWriteToolCallSince requires a successful tool result and ignores failed calls", () => {
  const failedStatus =
    step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "记住用 pnpm" }) +
    step(1, {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "call_mcp_tool", args: { ServerName: '"antigravity-mem_memory"', ToolName: '"memory_write"' } }],
    }) +
    step(2, { source: "MODEL", type: "GENERIC", status: "ERROR", content: "failed" });
  assert.equal(hasMemoryWriteToolCallSince(failedStatus, -1), false);

  const failedMcpPayload =
    step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "记住用 pnpm" }) +
    step(1, {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "call_mcp_tool", args: { ServerName: '"antigravity-mem_memory"', ToolName: '"memory_write"' } }],
    }) +
    step(2, {
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: "Created At: x\nCompleted At: y\nError: Workspace is excluded",
    });
  assert.equal(hasMemoryWriteToolCallSince(failedMcpPayload, -1), false);

  const succeeded =
    step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "记住用 pnpm" }) +
    step(1, {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "call_mcp_tool", args: { ServerName: '"antigravity-mem_memory"', ToolName: '"memory_write"' } }],
    }) +
    step(2, {
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: 'Created At: x\nCompleted At: y\n{\n  "ok": true\n}',
    });
  assert.equal(hasMemoryWriteToolCallSince(succeeded, -1), true);
  assert.equal(hasMemoryWriteToolCallSince(succeeded, 1), false);

  // Interleaved SYSTEM_MESSAGE between PLANNER_RESPONSE and GENERIC does not misalign positional callIdx,
  // and analyzeMemoryWritesSince distinguishes user-only vs project/topic writes.
  const interleavedUserWrite =
    step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "记住偏好" }) +
    step(1, {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "update_focus", args: { focus: "saving" } },
        {
          name: "call_mcp_tool",
          args: {
            ServerName: '"antigravity-mem_memory"',
            ToolName: '"memory_write"',
            Arguments: JSON.stringify({ scope: "user", content: "Prefer concise replies." }),
          },
        },
      ],
    }) +
    step(2, { source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "[Message] unrelated background notice" }) +
    step(3, { source: "MODEL", type: "GENERIC", status: "DONE", content: "OK" }) +
    step(4, { source: "MODEL", type: "GENERIC", status: "DONE", content: '{"ok": true, "scope": "user"}' });

  const analyzed = analyzeMemoryWritesSince(interleavedUserWrite, -1);
  assert.equal(analyzed.wroteAny, true);
  assert.equal(analyzed.wroteUserOnly, true);
  assert.equal(analyzed.wroteProjectOrTopic, false);
  assert.equal(analyzed.lastWriteStep, 4);
  assert.equal(analyzed.lastProjectWriteStep, -1);

  // When a topic write is followed by a later user write, lastProjectWriteStep stays on the topic write!
  const topicThenUser =
    step(1, {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "memory_write", args: { scope: "topic", topic: "a.md", content: "x" } }],
    }) +
    step(2, { source: "MODEL", type: "GENERIC", status: "DONE", content: '{"ok": true, "scope": "topic"}' }) +
    step(5, {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "memory_write", args: { scope: "user", content: "y" } }],
    }) +
    step(6, { source: "MODEL", type: "GENERIC", status: "DONE", content: '{"ok": true, "scope": "user"}' });
  const both = analyzeMemoryWritesSince(topicThenUser, -1);
  assert.equal(both.wroteProjectOrTopic, true);
  assert.equal(both.lastProjectWriteStep, 2);
  assert.equal(both.lastWriteStep, 6);
});

test("readOpeningUserPromptSync extracts user prompt or subagent [Message] while ignoring SYSTEM_SDK injections", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-auto-mem-open-"));
  try {
    const normalFile = join(dir, "normal.jsonl");
    writeFileSync(
      normalFile,
      step(0, {
        source: "SYSTEM_SDK",
        type: "SYSTEM_MESSAGE",
        content: "Injected <antigravity-mem> whose prompt starts with `<!-- ANTIGRAVITY_MEM_INTERNAL -->` </antigravity-mem>",
      }) +
        step(1, {
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<USER_REQUEST>\nFix the login bug\n</USER_REQUEST>",
        }),
    );
    assert.equal(readOpeningUserPromptSync(normalFile), "Fix the login bug");

    const subagentFile = join(dir, "subagent.jsonl");
    writeFileSync(
      subagentFile,
      step(0, { source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: "<antigravity-mem>mem</antigravity-mem>" }) +
        step(1, {
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01 sender=abc priority=HIGH content=<!-- ANTIGRAVITY_MEM_INTERNAL -->\nExtract memory\n</SYSTEM_MESSAGE>",
        }),
    );
    assert.match(readOpeningUserPromptSync(subagentFile), /^<!-- ANTIGRAVITY_MEM_INTERNAL -->/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveFullTranscriptPath prefers transcript_full.jsonl and resolveBrainDir extracts brain root", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-auto-mem-tr-"));
  try {
    const compact = join(dir, "transcript.jsonl");
    const full = join(dir, "transcript_full.jsonl");
    writeFileSync(compact, "");
    assert.equal(resolveFullTranscriptPath(compact), compact);
    writeFileSync(full, "");
    assert.equal(resolveFullTranscriptPath(compact), full);

    assert.equal(
      resolveBrainDir("/Users/alice/.gemini/antigravity/brain/abc-123/.system_generated/logs/transcript.jsonl"),
      "/Users/alice/.gemini/antigravity/brain",
    );
    assert.equal(
      resolveBrainDir("C:\\Users\\alice\\.gemini\\antigravity\\brain\\abc-123\\.system_generated\\logs\\transcript.jsonl"),
      "C:\\Users\\alice\\.gemini\\antigravity\\brain",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("latestCheckpointStep detects compaction checkpoints", () => {
  const jsonl =
    step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "hi" }) +
    step(10, { source: "SYSTEM", type: "CHECKPOINT", content: "summary" }) +
    step(25, { source: "SYSTEM", type: "CHECKPOINT", content: "summary 2" });
  assert.equal(latestCheckpointStep(jsonl), 25);
  assert.equal(latestCheckpointStep(step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "hi" })), null);
});

test("redactSecrets scrubs API keys, tokens, quoted JSON credentials, private blocks, and injected memory tags", () => {
  const input = [
    "My key is sk-proj-1234567890abcdefghijklmnop and AIzaSyA123456789012345678901234567890.",
    "Google OAuth ya29.a0AfH6SMC1234567890abcdefghijklmnop and AWS STS ASIA1234567890ABCDEF.",
    "Bare JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
    "api_key=supersecretvalue123456",
    '{"password": "my-json-password-99", "client_secret": "json-client-secret-77"}',
    "'access_token': 'single-quoted-tok-88'",
    "Secret <private>do not store this</private> done.",
  ].join("\n");

  const clean = redactSecrets(input);
  assert.doesNotMatch(clean, /sk-proj-/);
  assert.doesNotMatch(clean, /AIzaSy/);
  assert.doesNotMatch(clean, /ya29\.a0/);
  assert.doesNotMatch(clean, /ASIA1234567890ABCDEF/);
  assert.doesNotMatch(clean, /eyJhbGci/);
  assert.doesNotMatch(clean, /supersecretvalue/);
  assert.doesNotMatch(clean, /my-json-password-99/);
  assert.doesNotMatch(clean, /json-client-secret-77/);
  assert.doesNotMatch(clean, /single-quoted-tok-88/);
  assert.doesNotMatch(clean, /do not store this/);
  assert.match(clean, /\[REDACTED\]/);
  assert.match(clean, /\[REDACTED_PRIVATE\]/);

  // Multi-dot Google OAuth tokens must be redacted completely in Bearer headers, assignments, and bare prose without leaking trailing segments.
  assert.equal(
    redactSecrets("Authorization: Bearer ya29.a0AfH6SMC1234567890abcdefghijklmnop.trailingSegment"),
    "Authorization: Bearer [REDACTED]",
  );
  assert.equal(
    redactSecrets('access_token="ya29.a0AfH6SMC1234567890abcdefghijklmnop.extra.seg"'),
    'access_token="[REDACTED]"',
  );
  assert.equal(
    redactSecrets("Token ya29.c.b0AXv0zTP1234567890abcdefghijklmnop.trailingSegment."),
    "Token [REDACTED].",
  );
  assert.equal(
    redactSecrets("curl https://token:superSecretPass123@example.com/v1"),
    "curl https://token:[REDACTED]@example.com/v1",
  );

  const escaped = escapeMemoryTag(
    '<antigravity-mem project="x">hi</antigravity-mem> <system_message>x</ system_message> <USER_REQUEST>y</USER_REQUEST> <user_rules>z</guidelines> keep <slug>',
  );
  assert.doesNotMatch(escaped, /<(?:\/?\s*)?(?:antigravity-mem|system_message|USER_REQUEST|user_rules|guidelines)\b/i);
  assert.match(escaped, /&lt;system_message&gt;/);
  assert.match(escaped, /&lt;\/ system_message&gt;/);
  assert.match(escaped, /keep <slug>/, "ordinary non-reserved angle placeholders remain untouched");

  assert.equal(stripInjectedMemory('before <antigravity-mem project="x">secret</antigravity-mem> after'), "before  after");
  assert.equal(unwrapUserRequest("<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>z</ADDITIONAL_METADATA>"), "hello");
  assert.equal(
    unwrapUserRequest(
      "Comments on artifact URI: file:///Users/dev/.gemini/antigravity/brain/abc/plan.md\n\nThe user has approved this document.\n\n<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>",
    ),
    "",
  );
  // While recall unwraps bare approval to "", extraction preserves a clean confirmation line without local path/UUID.
  assert.equal(
    extractUserTurnText(
      "Comments on artifact URI: file:///Users/dev/.gemini/antigravity/brain/abc/plan.md\n\nThe user has approved this document.\n\n<USER_REQUEST>\n\n</USER_REQUEST>",
    ),
    "User approved artifact: plan.md",
  );
  assert.equal(
    unwrapUserRequest("Comments on artifact URI: file:///tmp/a.md\n<USER_REQUEST>\n请按方案二执行\n</USER_REQUEST>"),
    "请按方案二执行",
  );
  assert.equal(
    unwrapUserRequest("plain ask\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>y</USER_SETTINGS_CHANGE>"),
    "plain ask",
  );
});

test("parseJsonResponse validates schema strictly and formatTurnsWithCount / buildDreamPrompt enforce budgets", () => {
  const fenced = 'Here is the result:\n```json\n{"noop": false, "reason": "saved", "memory_md": "# Mem"}\n```';
  const parsed = parseJsonResponse(fenced);
  assert.equal(parsed.noop, false);
  assert.equal(parsed.memory_md, "# Mem");
  assert.equal(parsed.user_md, null);
  assert.deepEqual(parsed.topics, []);

  assert.equal(parseJsonResponse('{"noop": true, "reason": "nothing new"}').noop, true);
  // Models following "omit/null all file fields" may emit `"topics": null`; accept null as empty array.
  const nullTopicsNoop = parseJsonResponse(
    '{"noop": true, "reason": "nothing new", "user_append": null, "memory_append": null, "topics": null}',
    { additiveOnly: true },
  );
  assert.equal(nullTopicsNoop.noop, true);
  assert.deepEqual(nullTopicsNoop.topics, []);
  const nullTopicsAppend = parseJsonResponse(
    '{"noop": false, "reason": "saved", "memory_append": "- key fact", "topics": null}',
    { additiveOnly: true },
  );
  assert.equal(nullTopicsAppend.noop, false);
  assert.equal(nullTopicsAppend.memory_append, "- key fact");
  assert.deepEqual(nullTopicsAppend.topics, []);

  // Reject error envelopes or invalid schemas so worker preserves pendingTurns
  assert.throws(() => parseJsonResponse('{"error": "rate_limited"}'), /Invalid patch schema/);
  assert.throws(() => parseJsonResponse('{"noop": false, "topics": null}'), /Invalid patch schema/);
  assert.throws(() => parseJsonResponse('{"noop": true, "topics": {}}'), /`topics` must be an array or null/);
  assert.throws(() => parseJsonResponse('{"noop": true, "topics": "none"}'), /`topics` must be an array or null/);
  assert.throws(() => parseJsonResponse('{"noop": false, "memory_md": 123}'), /memory_md/);
  assert.throws(
    () => parseJsonResponse('{"noop": false, "topics": [{"file": "a.md", "action": "destroy", "content": "x"}]}'),
    /unsupported topic action/,
  );

  // formatTurnsWithCount tracks exact includedCount and always includes at least 1 turn
  const turns = Array.from({ length: 10 }, (_, i) => ({ role: "user", content: `turn-${i}-` + "x".repeat(400) }));
  const limited = formatTurnsWithCount(turns, 1000);
  assert.ok(limited.includedCount >= 1 && limited.includedCount < turns.length);

  const hugeSingle = formatTurnsWithCount([{ role: "user", content: "y".repeat(5000) }], 500);
  assert.equal(hugeSingle.includedCount, 1);

  // buildDreamPrompt caps massive topic bodies
  const bigTopics = {};
  for (let i = 0; i < 10; i += 1) bigTopics[`t${i}.md`] = "a".repeat(20_000);
  const dreamPrompt = buildDreamPrompt({
    project: { name: "demo", repoRoot: "/tmp/demo" },
    snapshot: { userMd: "", memoryMd: "# M", topics: bigTopics },
  });
  assert.ok(dreamPrompt.length < 70_000, `dream prompt should stay bounded, got ${dreamPrompt.length}`);
  assert.match(dreamPrompt, /omitted due to prompt budget|truncated/);
});

test("plugin manifests invoke node directly without POSIX shell wrappers and excludePaths respects directory boundaries", () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const mcp = JSON.parse(readFileSync(join(repoRoot, "mcp_config.json"), "utf8"));
  assert.equal(mcp.mcpServers.memory.command, "node");
  assert.deepEqual(mcp.mcpServers.memory.args, ["${PLUGIN_ROOT}/src/mcp-server.mjs"]);
  assert.ok(existsSync(join(repoRoot, "src", "mcp-server.mjs")));

  const hooks = JSON.parse(readFileSync(join(repoRoot, "hooks.json"), "utf8"));
  for (const eventName of ["SessionStart", "PreInvocation", "Stop"]) {
    const cmd = hooks["antigravity-mem"][eventName][0].command;
    assert.match(cmd, /^node \.\/src\/hook\.mjs /);
    assert.doesNotMatch(cmd, /\/bin\/sh|\bsh\b/);
  }

  const sidecar = JSON.parse(readFileSync(join(repoRoot, "sidecars", "worker", "sidecar.json"), "utf8"));
  assert.equal(sidecar.command, "node");
  assert.ok(existsSync(join(repoRoot, "sidecars", "worker", sidecar.args[0])));

  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-excl-"));
  try {
    const secret = join(root, "secret");
    const nested = join(secret, "nested");
    const sibling = join(root, "secret-other");
    mkdirSync(nested, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    assert.equal(isExcludedWorkspace({ cwd: secret }, [secret]), true);
    assert.equal(isExcludedWorkspace({ cwd: nested }, [secret]), true);
    assert.equal(isExcludedWorkspace({ cwd: sibling }, [secret]), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
