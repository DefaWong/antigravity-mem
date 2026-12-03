import assert from "node:assert/strict";
import test from "node:test";

import { INTERNAL_SENTINEL } from "../src/internal-guard.mjs";
import { formatTurnsWithCount } from "../src/prompts.mjs";
import { cleanToolResult, renderToolDigest, summarizeToolCall } from "../src/tool-digest.mjs";
import { extractIncrementalTurns } from "../src/transcript.mjs";

const HDR = "Created At: 2026-11-30T17:43:14+08:00\nCompleted At: 2026-11-30T17:43:16+08:00\n";
const step = (index, fields) => `${JSON.stringify({ step_index: index, status: "DONE", ...fields })}\n`;
const user = (i, text) => step(i, { source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
const planner = (i, content, tool_calls) => step(i, { source: "MODEL", type: "PLANNER_RESPONSE", content, ...(tool_calls ? { tool_calls } : {}) });
const result = (i, body, extra = {}) => step(i, { source: "MODEL", type: "GENERIC", content: `${HDR}${HDR}${body}`, ...extra });
const cmd = (CommandLine) => ({ name: "run_command", args: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: "x" } });
const cmdOut = (code, out) => `Command exited with code ${code}.\n\nCommand output:\n${out}`;

test("cleanToolResult strips timestamp headers, ANSI escapes, and CRs", () => {
  assert.equal(cleanToolResult(`${HDR}${HDR}\u001b[32mok\u001b[0m\r\nline2\r`), "ok\nline2");
});

test("summarizeToolCall keeps commands with exit codes and drops bookkeeping / memory / internal calls", () => {
  const ok = summarizeToolCall(cmd("ssh build-host 'docker ps'"), { status: "DONE", content: `${HDR}${cmdOut(0, "CONTAINER ID\nabc")}` });
  assert.equal(ok.line, "$ ssh build-host 'docker ps'  → exit 0");
  assert.equal(ok.output, "CONTAINER ID\nabc");
  assert.equal(ok.failed, false);

  const bad = summarizeToolCall(cmd("pnpm install"), { status: "DONE", content: cmdOut(1, "ERR_PNPM_LOCKFILE") });
  assert.equal(bad.failed, true);
  assert.match(bad.line, /→ exit 1$/);

  const bg = summarizeToolCall(cmd("npm run dev"), { status: "RUNNING", content: "Tool is running as a background task with task id: t/1" });
  assert.match(bg.line, /→ running in background$/);
  assert.equal(bg.output, "");

  assert.equal(summarizeToolCall({ name: "update_focus", args: { focus: "x" } }, null), null);
  assert.equal(summarizeToolCall({ name: "invoke_subagent", args: { Prompt: "do it" } }, null), null);
  assert.equal(summarizeToolCall({ name: "call_mcp_tool", args: { ServerName: "antigravity-mem_memory", ToolName: "memory_read" } }, null), null);
  assert.equal(summarizeToolCall({ name: "mcp_antigravity-mem_memory_write", args: {} }, null), null);
  assert.equal(summarizeToolCall(cmd(`echo '${INTERNAL_SENTINEL}'`), null), null);

  // File tools never carry file contents.
  const read = summarizeToolCall({ name: "read_file", args: { Path: "/repo/.env" } }, { status: "DONE", content: "SECRET=abc" });
  assert.equal(read.line, "read: /repo/.env");
  assert.equal(read.output, "");

  const mcpErr = summarizeToolCall({ name: "mcp_chrome_devtools_list_pages", args: {} }, { status: "ERROR", content: "Could not find DevToolsActivePort" });
  assert.match(mcpErr.line, /mcp_chrome_devtools_list_pages {2}→ error/);
  assert.match(mcpErr.output, /DevToolsActivePort/);
});

test("renderToolDigest collapses file runs and degrades within budget, keeping failure output longest", () => {
  const entries = [
    { kind: "file", verb: "read", path: "/a", line: "read: /a", output: "", failed: false },
    { kind: "file", verb: "read", path: "/b", line: "read: /b", output: "", failed: false },
    { kind: "command", line: "$ make  → exit 2", output: "boom: missing dep", failed: true },
    { kind: "command", line: "$ make deps && make  → exit 0", output: "x".repeat(250), failed: false },
  ];
  const full = renderToolDigest(entries, 3000);
  assert.match(full, /^read: \/a, \/b\n\$ make {2}→ exit 2\n {4}boom: missing dep\n\$ make deps && make {2}→ exit 0\n {4}x+$/);

  const tight = renderToolDigest(entries, 120);
  assert.match(tight, /boom: missing dep/, "failure output survives");
  assert.doesNotMatch(tight, /xxxx/, "successful output dropped first");

  const many = Array.from({ length: 200 }, (_, i) => ({ kind: "command", line: `$ step-${i}  → exit 0`, output: "", failed: false }));
  const elided = renderToolDigest(many, 600);
  assert.ok(elided.length <= 600);
  assert.match(elided, /^\$ step-0 /);
  assert.match(elided, /lines of tool activity omitted/);
  assert.match(elided, /\$ step-199 {2}→ exit 0$/);
});

test("extractIncrementalTurns emits tool turns between text turns with positional results", () => {
  const jsonl =
    user(0, "部署到测试机") +
    planner(1, "", [{ name: "update_focus", args: { focus: "deploy" } }, cmd("ssh build-host 'cd /srv/app && ./build.sh'")]) +
    result(2, "OK") +
    result(3, cmdOut(1, "build.sh: line 3: go: command not found")) +
    planner(4, "", [cmd("ssh build-host 'PATH=$PATH:/usr/local/go/bin ./build.sh'"), { name: "read_file", args: { Path: "/repo/README.md" } }]) +
    result(5, cmdOut(0, "built ok")) +
    result(6, "Showing lines 1-3 of 3\n1: secret file body") +
    planner(7, "已部署完成。") +
    user(8, "谢谢") +
    planner(9, "", [cmd("sleep 100")]);

  const { turns, lastStep } = extractIncrementalTurns(jsonl, -1);
  assert.equal(lastStep, 9);
  assert.deepEqual(turns.map((t) => [t.role, t.stepIndex]), [["user", 0], ["tool", 1], ["assistant", 7], ["user", 8], ["tool", 9]]);

  const tool = turns[1].content;
  assert.match(tool, /\$ ssh build-host 'cd \/srv\/app && \.\/build\.sh' {2}→ exit 1\n {4}build\.sh: line 3: go: command not found/);
  assert.match(tool, /PATH=\$PATH:\/usr\/local\/go\/bin \.\/build\.sh' {2}→ exit 0\n {4}built ok/);
  assert.match(tool, /read: \/repo\/README\.md/);
  assert.doesNotMatch(tool, /secret file body|update_focus|Created At/);
  // A call whose result never arrived is still recorded as attempted.
  assert.equal(turns[4].content, "$ sleep 100  → no result");

  // includeTools:false preserves the legacy text-only behavior.
  const legacy = extractIncrementalTurns(jsonl, -1, { includeTools: false });
  assert.deepEqual(legacy.turns.map((t) => t.role), ["user", "assistant", "user"]);
  assert.equal(legacy.lastStep, 9);

  // Incremental cursor: resuming after step 4 preserves straddling results (steps 5-6); resuming after step 6 only digests later calls.
  const resumedStraddle = extractIncrementalTurns(jsonl, 4);
  assert.deepEqual(resumedStraddle.turns.map((t) => t.role), ["tool", "assistant", "user", "tool"]);
  assert.match(resumedStraddle.turns[0].content, /built ok/);
  const resumed = extractIncrementalTurns(jsonl, 6);
  assert.deepEqual(resumed.turns.map((t) => t.role), ["assistant", "user", "tool"]);

  // Prompt formatting labels tool turns distinctly.
  assert.match(formatTurnsWithCount(turns).text, /### TOOL ACTIVITY\n\$ ssh build-host/);
});

test("extractIncrementalTurns captures background task completion SYSTEM_MESSAGE results (in-place and post-flush)", () => {
  const bgRunning = (id) =>
    step(2, {
      source: "MODEL",
      type: "GENERIC",
      status: "RUNNING",
      content: `${HDR}Tool is running as a background task with task id: ${id}\nTask Description: ./scripts/release.sh publish`,
    });
  const bgDone = (idx, id, body) =>
    step(idx, {
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-03T03:51:42Z sender=${id} priority=MESSAGE_PRIORITY_HIGH content=Task id "${id}" finished with result:\n${body}\n</SYSTEM_MESSAGE>`,
    });

  // Case 1: completion arrives BEFORE assistant prose -> updates entry in place with exit code & redacted output
  const inPlaceJsonl =
    user(0, "发布版本") +
    planner(1, "", [cmd("./scripts/release.sh publish --token npm_abcdEFGH1234")]) +
    bgRunning("conv/task-1") +
    bgDone(
      3,
      "conv/task-1",
      "The tool's output was truncated due to being too long. You can find the full output at file:///tmp/out.txt.\n\nHere is a preview with the middle of the output truncated:\nCommand exited with code 0.\n\nCommand output:\nUploaded DemoApp-0.2.2.dmg ok",
    ) +
    planner(4, "发布成功。");

  const inPlace = extractIncrementalTurns(inPlaceJsonl, -1);
  const inPlaceTool = inPlace.turns.find((t) => t.role === "tool");
  assert.ok(inPlaceTool);
  assert.match(inPlaceTool.content, /\$ \.\/scripts\/release\.sh publish --token \[REDACTED\] {2}→ exit 0/);
  assert.match(inPlaceTool.content, /Uploaded DemoApp-0\.2\.2\.dmg ok/);
  assert.doesNotMatch(inPlaceTool.content, /running in background/);

  // Case 2: completion arrives AFTER assistant already sent interim reply -> emits follow-up tool entry with command & failure output
  const postFlushJsonl =
    user(0, "测试发版") +
    planner(1, "", [cmd("swift test && ./scripts/release.sh pack")]) +
    bgRunning("conv/task-2") +
    planner(3, "正在后台测试并打包...") +
    bgDone(4, "conv/task-2", "Command exited with code 1.\n\nCommand output:\nerror: CFBundleVersion must increase") +
    planner(5, "构建失败，原因已查明。");

  const postFlush = extractIncrementalTurns(postFlushJsonl, -1);
  const toolTurns = postFlush.turns.filter((t) => t.role === "tool");
  assert.equal(toolTurns.length, 2);
  assert.match(toolTurns[0].content, /running in background/);
  assert.match(toolTurns[1].content, /\$ swift test && \.\/scripts\/release\.sh pack {2}→ exit 1/);
  assert.match(toolTurns[1].content, /CFBundleVersion must increase/);

  // Case 3: incremental resume after step 3 still resolves command name from pre-cursor step 1/2
  const resumed = extractIncrementalTurns(postFlushJsonl, 3);
  const resumedTool = resumed.turns.find((t) => t.role === "tool");
  assert.ok(resumedTool);
  assert.match(resumedTool.content, /\$ swift test && \.\/scripts\/release\.sh pack {2}→ exit 1/);

  // Case 4: literal `</SYSTEM_MESSAGE>` inside `<private>...</private>` does NOT truncate before redaction
  const privateBreakJsonl =
    user(0, "运行日志") +
    planner(1, "", [cmd("./check.sh")]) +
    bgRunning("conv/task-priv") +
    bgDone(
      3,
      "conv/task-priv",
      "Command exited with code 0.\n\nCommand output:\nbefore <private>TOPSECRET_PART1 </SYSTEM_MESSAGE> TOPSECRET_PART2</private> after",
    ) +
    planner(4, "完成");
  const privOut = extractIncrementalTurns(privateBreakJsonl, -1).turns.find((t) => t.role === "tool");
  assert.ok(privOut);
  assert.doesNotMatch(privOut.content, /TOPSECRET_PART1|TOPSECRET_PART2/);
  assert.match(privOut.content, /\[REDACTED_PRIVATE\]/);

  // Case 5: foreground command stdout containing background-task text must NOT hijack taskId of a real background task
  const hijackJsonl =
    user(0, "查看日志") +
    planner(1, "", [cmd("./real-deploy.sh")]) +
    bgRunning("conv/task-real") +
    planner(3, "", [cmd("cat task.log")]) +
    result(4, cmdOut(0, "Tool is running as a background task with task id: conv/task-real")) +
    bgDone(5, "conv/task-real", "Command exited with code 0.\n\nCommand output:\ndeploy ok") +
    planner(6, "完成");
  const hijackTool = extractIncrementalTurns(hijackJsonl, -1).turns.find((t) => t.role === "tool");
  assert.ok(hijackTool);
  assert.match(hijackTool.content, /\$ \.\/real-deploy\.sh {2}→ exit 0/);
  assert.doesNotMatch(hijackTool.content, /cat task\.log {2}→ running in background/);
});

test("redactSecrets covers CLI secret flags, sshpass, and URL credentials without touching ordinary flags", async () => {
  const { redactSecrets } = await import("../src/redact.mjs");
  assert.equal(redactSecrets("sshpass -p 'hunter2pw' ssh root@192.0.2.1 uptime"), "sshpass -p '[REDACTED]' ssh root@192.0.2.1 uptime");
  assert.equal(redactSecrets("x.py --password s3cretValue --user sshd"), "x.py --password [REDACTED] --user sshd");
  assert.equal(redactSecrets("curl -k https://admin:Pa55word@192.0.2.14/api"), "curl -k https://admin:[REDACTED]@192.0.2.14/api");
  assert.equal(redactSecrets("npm publish --token npm_abcdEFGH1234"), "npm publish --token [REDACTED]");
  // Env-var placeholders and unrelated flags are preserved.
  const keep = 'x.py --host 198.51.100.20 --password "$STAGING_TEST_PASS" && ssh -p 2222 root@host && docker run -p 8080:80 nginx';
  assert.equal(redactSecrets(keep), keep);
  assert.equal(redactSecrets("git clone https://github.com/org/repo.git"), "git clone https://github.com/org/repo.git");
});
