import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadConfig } from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { INTERNAL_SENTINEL } from "../src/internal-guard.mjs";
import { withLock } from "../src/lock.mjs";
import { executeTool } from "../src/mcp-server.mjs";
import { resolveProject } from "../src/project.mjs";
import { findAgyBinary, resolveAgyCliModel, runViaAgyCli } from "../src/runner/agy-cli.mjs";
import { runViaConversationApi } from "../src/runner/conversation-api.mjs";
import { getBackendCircuitState, recordRunnerOutcome, resolveExtractionDiagnostics } from "../src/runner/index.mjs";
import { getProjectPaths, listPendingBatchesSync, readJsonSync, savePendingExtract } from "../src/store.mjs";
import { cursorPathFor, processStopJob, processWorkerPayload, runAutoDreamForProject } from "../src/worker.mjs";

const step = (index, fields) => `${JSON.stringify({ step_index: index, status: "DONE", ...fields })}\n`;

test("processStopJob batches regular turns, preserves explicit remember across failed retries, and redacts secrets", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-worker-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);

    const transcript = join(root, "transcript_full.jsonl");
    writeFileSync(
      transcript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nCheck the README\n</USER_REQUEST>" }) +
        step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Sure, I checked README and everything looks clean." }),
    );

    let calls = 0;
    const mockRun = async () => {
      calls += 1;
      return {
        backend: "mock",
        output: JSON.stringify({
          noop: false,
          reason: "captured preference",
          user_append: "- Always use pnpm instead of npm.",
          memory_append: "- Main command: `pnpm test` (token sk-proj-1234567890abcdefghijklmnop)",
          topics: [{ file: "tooling.md", action: "write", description: "pnpm tooling notes", content: "# Tooling\n- pnpm 9+" }],
        }),
      };
    };

    // 1st regular turn defers
    const r1 = await processStopJob(
      { conversationId: "c1", transcriptPath: transcript, cwd: repoDir },
      { config, paths, env, runModel: mockRun },
    );
    assert.equal(r1.status, "deferred");
    assert.equal(calls, 0);

    // 2nd turn has short explicit "记住" -> triggers immediately, test failure preserves pendingTurns AND explicit intent
    writeFileSync(
      transcript,
      readFileSync(transcript, "utf8") +
        step(2, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n记住：用 pnpm\n</USER_REQUEST>" }) +
        step(3, { source: "MODEL", type: "PLANNER_RESPONSE", content: "好" }),
    );

    const failRes = await processStopJob(
      { conversationId: "c1", transcriptPath: transcript, cwd: repoDir },
      {
        config,
        paths,
        env,
        runModel: async () => {
          throw new Error("temporary network error");
        },
        // A headless backend is still usable after one transient failure, so the turns stay queued for a retry
        // (stated explicitly: the outcome must not depend on whether this machine happens to have `agy`).
        detectBackend: () => "agy-cli",
      },
    );
    assert.equal(failRes.status, "failed");

    // Next NON-FORCED retry still triggers via explicit_remember_intent preserved in pendingTurns!
    const okRes = await processStopJob(
      { conversationId: "c1", transcriptPath: transcript, cwd: repoDir },
      { config, paths, env, force: false, runModel: mockRun },
    );
    assert.equal(okRes.status, "completed");
    assert.equal(okRes.trigger, "explicit_remember_intent");
    assert.equal(calls, 1);

    const projPaths = getProjectPaths(paths, project.key);
    assert.match(readFileSync(paths.userFile, "utf8"), /Always use pnpm/);
    const memText = readFileSync(projPaths.memoryFile, "utf8");
    assert.match(memText, /pnpm test/);
    assert.doesNotMatch(memText, /sk-proj-/);
    const toolingText = readFileSync(join(projPaths.topicsDir, "tooling.md"), "utf8");
    assert.match(toolingText, /^---\ndescription: pnpm tooling notes\n---\n\n# Tooling\n- pnpm 9\+/);
    // Topic Index is generated from the topic's description, below the appended facts.
    assert.match(memText, /## Recent Additions\n\n- Main command[^\n]*\n\n## Topic Index\n\n- \[tooling\.md\]\(topics\/tooling\.md\) — pnpm tooling notes\n$/);

    // Phase 2 Auto Dream creates backup snapshot and deletes obsolete topics
    const dreamRes = await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      force: true,
      runModel: async () => ({
        backend: "mock",
        output: JSON.stringify({
          noop: false,
          reason: "consolidated tooling into MEMORY.md",
          user_md: null,
          memory_md: "# Project Memory\n- Use pnpm 9+ and `pnpm test`.\n",
          topics: [{ file: "tooling.md", action: "delete" }],
        }),
      }),
    });
    assert.equal(dreamRes.status, "completed");
    assert.equal(existsSync(join(projPaths.topicsDir, "tooling.md")), false);
    assert.doesNotMatch(readFileSync(projPaths.memoryFile, "utf8"), /Topic Index/, "index removed with its last topic");
    assert.equal(existsSync(join(dreamRes.snapshotDir, "MEMORY.md")), true);
    assert.equal(existsSync(join(dreamRes.snapshotDir, "topics", "tooling.md")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("processStopJob & runAutoDreamForProject detect intervening MCP writes and never clobber newer edits", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-conflict-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);
    const projPaths = getProjectPaths(paths, project.key);

    await executeTool("memory_write", { scope: "project", content: "# Memory\n- Fact A", cwd: repoDir }, { env });
    await executeTool("memory_write", { scope: "topic", topic: "notes.md", content: "## Notes\n- v1", cwd: repoDir }, { env });

    const transcript = join(root, "transcript_full.jsonl");
    writeFileSync(
      transcript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n记住：Fact B\n</USER_REQUEST>" }) +
        step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "OK" }),
    );

    // Simulate an intervening MCP edit while the background extractor LLM is running
    const conflictRes = await processStopJob(
      { conversationId: "c-conflict", transcriptPath: transcript, cwd: repoDir },
      {
        config,
        paths,
        env,
        runModel: async () => {
          await new Promise((r) => setTimeout(r, 20));
          await executeTool(
            "memory_write",
            { scope: "topic", topic: "notes.md", mode: "append", content: "- Newer MCP note v2", cwd: repoDir },
            { env },
          );
          return {
            backend: "mock",
            output: JSON.stringify({
              noop: false,
              reason: "stale topic rewrite",
              topics: [{ file: "notes.md", action: "write", content: "## Notes\n- v1 (stale overwrite)" }],
            }),
          };
        },
      },
    );

    assert.equal(conflictRes.status, "conflict");
    assert.ok(conflictRes.conflicts.includes("topics/notes.md"));
    const notesAfter = readFileSync(join(projPaths.topicsDir, "notes.md"), "utf8");
    assert.match(notesAfter, /Newer MCP note v2/, "intervening MCP edit must be preserved");
    assert.doesNotMatch(notesAfter, /stale overwrite/);

    // Pending turns must still be preserved in cursor for retry
    const cursorAfter = readJsonSync(cursorPathFor(paths, "c-conflict"), {});
    assert.equal(cursorAfter.pendingTurns.length, 2);

    // Extraction is additive: an append lands alongside an intervening MCP edit (no conflict, nothing lost),
    // and a whole-file rewrite returned by the model is ignored instead of replacing MEMORY.md.
    const additiveRes = await processStopJob(
      { conversationId: "c-conflict", transcriptPath: transcript, cwd: repoDir },
      {
        config,
        paths,
        env,
        runModel: async () => {
          await executeTool(
            "memory_write",
            { scope: "project", mode: "append", content: "- Newer MCP Fact C", cwd: repoDir },
            { env },
          );
          return {
            backend: "mock",
            output: JSON.stringify({
              noop: false,
              reason: "added fact B",
              memory_md: "# Memory\n- REWRITTEN",
              memory_append: "- Fact B",
              topics: [{ file: "notes.md", action: "delete" }],
            }),
          };
        },
      },
    );
    assert.equal(additiveRes.status, "completed");
    const memAfter = readFileSync(projPaths.memoryFile, "utf8");
    assert.match(memAfter, /Fact A/);
    assert.match(memAfter, /Newer MCP Fact C/);
    assert.match(memAfter, /- Fact B/);
    assert.doesNotMatch(memAfter, /REWRITTEN/);
    assert.equal(existsSync(join(projPaths.topicsDir, "notes.md")), true, "extraction cannot delete topics");

    const rewriteOnly = await processStopJob(
      { conversationId: "c-rewrite", transcriptPath: transcript, cwd: repoDir },
      { config, paths, env, runModel: async () => ({ backend: "mock", output: JSON.stringify({ noop: false, reason: "tidy", memory_md: "# Memory\n- ONLY THIS" }) }) },
    );
    assert.equal(rewriteOnly.status, "completed");
    assert.equal(rewriteOnly.noop, true);
    assert.doesNotMatch(readFileSync(projPaths.memoryFile, "utf8"), /ONLY THIS/);

    // Auto Dream also aborts without clobbering or resetting sessionsSinceDream on conflict
    const dreamConflict = await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      force: true,
      runModel: async () => {
        await new Promise((r) => setTimeout(r, 20));
        await executeTool(
          "memory_write",
          { scope: "project", mode: "append", content: "- Fresh Fact D", cwd: repoDir },
          { env },
        );
        return {
          backend: "mock",
          output: JSON.stringify({
            noop: false,
            reason: "stale dream",
            memory_md: "# Memory\n- Stale Dream Rewrite",
          }),
        };
      },
    });
    assert.equal(dreamConflict.status, "conflict");
    assert.match(readFileSync(projPaths.memoryFile, "utf8"), /Fresh Fact D/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("processStopJob retains truncated tail turns and respects excludePaths", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-trunc-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    const excludedDir = join(root, "secret-repo");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(excludedDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    config.excludePaths = [excludedDir];

    // 1. Excluded workspace skipped by worker and dream
    const exTranscript = join(root, "ex.jsonl");
    writeFileSync(exTranscript, step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "记住：secret" }));
    assert.equal(
      (await processStopJob({ conversationId: "cx", transcriptPath: exTranscript, cwd: excludedDir }, { config, paths, env })).reason,
      "excluded_workspace",
    );
    assert.equal(
      (await runAutoDreamForProject(resolveProject(excludedDir), { config, paths, env, force: true })).reason,
      "excluded_workspace",
    );

    // 2. Oversized pending transcript (> 24KB) keeps unincluded tail turns in cursor
    const bigTranscript = join(root, "big.jsonl");
    let lines = "";
    for (let i = 0; i < 12; i += 1) {
      lines += step(i, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: `<USER_REQUEST>\n记住 turn-${i}: ${"z".repeat(3800)}\n</USER_REQUEST>`,
      });
    }
    writeFileSync(bigTranscript, lines);

    const res = await processStopJob(
      { conversationId: "c-big", transcriptPath: bigTranscript, cwd: repoDir },
      {
        config,
        paths,
        env,
        runModel: async () => ({ backend: "mock", output: '{"noop": true, "reason": "ok"}' }),
      },
    );
    assert.equal(res.status, "completed");
    assert.ok(res.turnsProcessed < 12, "not all 12 oversized turns fit in 24KB prompt");
    assert.ok(res.turnsRemaining > 0, "unprocessed tail turns must remain");
    const cursor = readJsonSync(cursorPathFor(paths, "c-big"), {});
    assert.equal(cursor.pendingTurns.length, res.turnsRemaining);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("withLock respects live PID owner and reclaims dead-PID stale lock safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-lock-"));
  try {
    const locksDir = join(root, "locks");
    const lockPath = join(locksDir, "test.lock");
    mkdirSync(lockPath, { recursive: true });

    // Live PID (our own PID) aged past staleMs (but < 2*staleMs) must NOT be stolen
    writeFileSync(join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, token: "live-tok", acquiredAt: 1 }));
    const pastStale = new Date(Date.now() - 1500);
    utimesSync(lockPath, pastStale, pastStale);

    const contested = await withLock(locksDir, "test", async () => "should-not-run", { staleMs: 1000, waitMs: 0 });
    assert.equal(contested.acquired, false);

    // Dead PID aged past 1s SHOULD be reclaimed cleanly
    writeFileSync(join(lockPath, "owner.json"), JSON.stringify({ pid: 999_999, token: "dead-tok", acquiredAt: 1 }));
    utimesSync(lockPath, pastStale, pastStale);

    const reclaimed = await withLock(locksDir, "test", async () => "reclaimed-ok", { staleMs: 1000, waitMs: 0 });
    assert.equal(reclaimed.acquired, true);
    assert.equal(reclaimed.value, "reclaimed-ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runViaAgyCli decodes chunked multi-byte UTF-8, omits Desktop tier aliases, uses stream-json for oversized prompts, and auto-cleans temp conversations", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-agycli-"));
  try {
    assert.equal(resolveAgyCliModel("flash", {}), "");
    assert.equal(resolveAgyCliModel("pro", {}), "");
    assert.equal(resolveAgyCliModel("gemini-4-hydrogen-low", {}), "gemini-4-hydrogen-low");
    assert.equal(resolveAgyCliModel("flash", { agyModel: "gemini-4-carbon-low" }), "gemini-4-carbon-low");

    const cleanLog = join(root, "cleaned.json");
    const fakeBin = join(root, "fake-agy.mjs");
    writeFileSync(
      fakeBin,
      `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "conversations" && args[1] === "clean") {
  const log = existsSync(${JSON.stringify(cleanLog)}) ? JSON.parse(readFileSync(${JSON.stringify(cleanLog)}, "utf8")) : [];
  log.push(args);
  writeFileSync(${JSON.stringify(cleanLog)}, JSON.stringify(log));
  process.exit(0);
}
const modelIdx = args.indexOf("--model");
const passedModel = modelIdx >= 0 ? args[modelIdx + 1] : "";
const pIdx = args.indexOf("-p");
const isStream = args.includes("stream-json");
let promptText = "";
if (isStream) {
  const line = readFileSync(0, "utf8").trim().split("\\n")[0];
  const parsed = JSON.parse(line);
  if (parsed.event !== "user" || !parsed.message?.content) process.exit(2);
  promptText = parsed.message.content;
} else {
  promptText = pIdx >= 0 ? args[pIdx + 1] : "";
}
const convId = isStream ? "conv-stream-9999" : "conv-json-1111";
const inner = JSON.stringify({
  noop: false,
  reason: "你好🚀世界",
  memory_md:
    "len=" +
    promptText.length +
    " via=" +
    (isStream ? "stream-json" : "argv") +
    " model=" +
    (passedModel || "default") +
    " noslash=" +
    args.includes("--disable-slash-commands"),
});
const payload = isStream
  ? JSON.stringify({ event: "init", conversation_id: convId }) +
    "\\n" +
    JSON.stringify({ event: "result", result: { conversation_id: convId, status: "SUCCESS", response: inner } }) +
    "\\n"
  : JSON.stringify({ conversation_id: convId, status: "SUCCESS", response: inner });
const buf = Buffer.from(payload, "utf8");
// Split right inside a multi-byte UTF-8 sequence to test Buffer decoding
const splitAt = buf.indexOf(Buffer.from("🚀", "utf8")) + 2;
process.stdout.write(buf.subarray(0, splitAt));
setTimeout(() => process.stdout.write(buf.subarray(splitAt)), 15);
`,
    );
    chmodSync(fakeBin, 0o755);

    const smallOut = await runViaAgyCli({
      prompt: "hello",
      model: "flash",
      config: { runnerTimeoutMs: 5000 },
      binOverride: fakeBin,
    });
    const smallParsed = JSON.parse(smallOut);
    assert.equal(smallParsed.reason, "你好🚀世界");
    assert.match(smallParsed.memory_md, /via=argv/);
    assert.match(smallParsed.memory_md, /model=default/, "Desktop tier alias 'flash' must be omitted for agy CLI");
    assert.match(smallParsed.memory_md, /noslash=true/);

    const hugePrompt = "a".repeat(100_000);
    const bigOut = await runViaAgyCli({
      prompt: hugePrompt,
      model: "flash",
      config: { runnerTimeoutMs: 5000, agyModel: "gemini-4-hydrogen-low" },
      binOverride: fakeBin,
    });
    const bigParsed = JSON.parse(bigOut);
    assert.equal(bigParsed.reason, "你好🚀世界");
    assert.match(bigParsed.memory_md, /len=100000 via=stream-json/);
    assert.match(bigParsed.memory_md, /model=gemini-4-hydrogen-low/);

    const cleaned = JSON.parse(readFileSync(cleanLog, "utf8"));
    assert.deepEqual(cleaned, [
      ["conversations", "clean", "--yes", "conv-json-1111"],
      ["conversations", "clean", "--yes", "conv-stream-9999"],
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agy-cli auth failure opens circuit breaker, hands pending turns off to desktop-inline seamlessly, and self-heals on recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-circuit-handoff-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);

    const transcript = join(root, "transcript_full.jsonl");
    writeFileSync(
      transcript,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n记住：部署前必须运行 npm test 验证所有单元测试通过。\n</USER_REQUEST>",
      }) + step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "好的，已记下。" }),
    );

    // Simulate agy-cli failing with authentication required -> circuit opens and hands turns off to .state/pending/
    const res = await processStopJob(
      { conversationId: "conv-circuit", transcriptPath: transcript, cwd: repoDir },
      {
        config: { ...config, backend: "auto", inlineSync: { ...config.inlineSync, enabled: true } },
        paths,
        env: { ...env },
        runModel: async () => {
          const outcome = await recordRunnerOutcome(paths, "agy-cli", {
            ok: false,
            error: "agy -p exited 1: authentication required",
          });
          const err = new Error("agy -p exited 1: authentication required");
          err.backend = "agy-cli";
          err.circuitOpened = outcome.circuitOpened;
          throw err;
        },
      },
    );

    assert.equal(getBackendCircuitState(paths, "agy-cli").open, true);
    assert.equal(getBackendCircuitState(paths, "agy-cli").authFailure, true);
    assert.equal(res.status, "handed_off_to_inline");
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1);

    // Diagnostics now automatically report desktop-inline instead of headless:agy-cli while circuit is open
    const diagBypassed = resolveExtractionDiagnostics(config, paths, { ANTIGRAVITY_MEM_DATA_DIR: dataDir });
    assert.equal(diagBypassed.extractionMode, "desktop-inline");
    assert.equal(diagBypassed.hookHeadlessBackend, null);
    assert.equal(diagBypassed.agyCircuit.open, true);

    // A successful run clears the circuit automatically
    await recordRunnerOutcome(paths, "agy-cli", { ok: true });
    assert.equal(getBackendCircuitState(paths, "agy-cli").open, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runViaConversationApi creates, archives, polls, reads transcript_full.jsonl, and deletes temp conversation even on early error", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-convapi-"));
  const brainDir = join(root, "brain");
  const dataDir = join(root, "data");
  const rpcCalls = [];
  let pollCount = 0;

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const method = req.url?.split("/").pop();
      const parsed = body ? JSON.parse(body) : {};
      rpcCalls.push({ method, csrf: req.headers["x-antigravity-csrf-token"], parsed });

      if (method === "CreateConversation") {
        const tempId = "temp-worker-conv-999";
        const logsDir = join(brainDir, tempId, ".system_generated", "logs");
        mkdirSync(logsDir, { recursive: true });
        writeFileSync(
          join(logsDir, "transcript_full.jsonl"),
          step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: parsed.prompt?.[0]?.text || "" }) +
            step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: '{"noop": true, "reason": "ok"}' }),
        );
        res.end(JSON.stringify({ conversation: { id: tempId } }));
        return;
      }
      if (method === "GetConversation") {
        pollCount += 1;
        res.end(
          JSON.stringify({
            id: parsed.conversationId,
            state: { runState: pollCount >= 2 ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING" },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    const env = {
      ANTIGRAVITY_MEM_DATA_DIR: dataDir,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: "test-csrf-token",
    };
    const { config, paths } = loadConfig(env);
    config.pollIntervalMs = 20;

    const reply = await runViaConversationApi({
      prompt: `${INTERNAL_SENTINEL}\nReturn noop`,
      model: "flash",
      config,
      paths,
      sourceTranscriptPath: join(brainDir, "user-conv-1", ".system_generated", "logs", "transcript.jsonl"),
      env,
    });

    assert.equal(reply, '{"noop": true, "reason": "ok"}');
    assert.deepEqual(
      rpcCalls.map((c) => c.method),
      ["CreateConversation", "UpdateConversation", "GetConversation", "GetConversation", "DeleteConversation"],
    );
    assert.equal(rpcCalls[0].csrf, "test-csrf-token");
    assert.equal(rpcCalls[1].parsed.annotations.archived, true);
    assert.equal(rpcCalls[4].parsed.conversationId, "temp-worker-conv-999");

    // Verify internal session ID was registered to prevent recursion
    const registry = JSON.parse(readFileSync(paths.internalSessionsFile, "utf8"));
    assert.ok(registry["temp-worker-conv-999"] > 0);
    assert.equal(readdirSync(paths.stateDir).includes("internal-sessions.json"), true);

    // Even if registerInternalSession fails immediately after CreateConversation, DeleteConversation MUST still fire
    rpcCalls.length = 0;
    const brokenDir = join(root, "blocked-registry-dir");
    mkdirSync(brokenDir, { recursive: true });
    const badPaths = { ...paths, internalSessionsFile: brokenDir };
    await assert.rejects(
      () =>
        runViaConversationApi({
          prompt: `${INTERNAL_SENTINEL}\nFail early`,
          model: "flash",
          config,
          paths: badPaths,
          sourceTranscriptPath: join(brainDir, "user-conv-1", ".system_generated", "logs", "transcript.jsonl"),
          env,
        }),
    );
    assert.ok(
      rpcCalls.some((c) => c.method === "DeleteConversation" && c.parsed.conversationId === "temp-worker-conv-999"),
      "DeleteConversation must run in finally even when registerInternalSession throws",
    );
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("v0.4.3 review regressions: locked runner-health updates, parse-failure circuit tripping, pre-opened circuit handoff, timeout cleanup, executable agy check, and dream payload mode", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-v043-worker-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);

    // 1. [P2] Concurrent recordRunnerOutcome calls serialize cleanly under runner-health lock (2 failures -> circuit opens)
    await Promise.all([
      recordRunnerOutcome(paths, "agy-cli", { ok: false, error: "transient error 1" }),
      recordRunnerOutcome(paths, "agy-cli", { ok: false, error: "transient error 2" }),
    ]);
    const healthAfter2 = getBackendCircuitState(paths, "agy-cli");
    assert.equal(healthAfter2.consecutiveFailures, 2, "concurrent failures must not overwrite each other's count");
    assert.equal(healthAfter2.open, true, "reaching 2 consecutive failures must open circuit");

    // Models "agy is installed and only its circuit breaker decides" without probing this machine for a real binary.
    const agyBehindCircuit = (_config, _env, p) => (getBackendCircuitState(p, "agy-cli").open ? null : "agy-cli");

    // 2. [P2] When circuit is ALREADY open before worker invokes runExtractionModel (no err.circuitOpened),
    //    processStopJob still hands turns off cleanly to .state/pending/!
    const transcript = join(root, "t_preopen.jsonl");
    writeFileSync(
      transcript,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n记住：预开熔断也要无缝移交 inline 队列。\n</USER_REQUEST>",
      }) + step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "ok" }),
    );
    const preOpenRes = await processStopJob(
      { conversationId: "conv-preopen", transcriptPath: transcript, cwd: repoDir },
      {
        config: { ...config, backend: "auto", inlineSync: { ...config.inlineSync, enabled: true } },
        paths,
        env,
        detectBackend: agyBehindCircuit,
        runModel: async () => {
          // Simulates runExtractionModel failing because selectBackend returned null (no err.circuitOpened property!)
          throw new Error("No extraction backend available");
        },
      },
    );
    assert.equal(preOpenRes.status, "handed_off_to_inline", "already-open circuit must still hand off to inline queue");
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1);

    // Clear circuit for next sub-test
    await recordRunnerOutcome(paths, "agy-cli", { ok: true });

    // 3. [P2] Invalid JSON / schema output from runner must NOT reset circuit and trips circuit after 2 parse failures!
    const transcriptBad = join(root, "t_badjson.jsonl");
    writeFileSync(
      transcriptBad,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n记住：返回非 JSON 也要计入熔断计数。\n</USER_REQUEST>",
      }) + step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "ok" }),
    );
    const fakeInvalidRun = async () => ({ backend: "agy-cli", output: "NOT VALID JSON AT ALL" });
    const parseFail1 = await processStopJob(
      { conversationId: "conv-badjson", transcriptPath: transcriptBad, cwd: repoDir },
      { config, paths, env, runModel: fakeInvalidRun, detectBackend: agyBehindCircuit },
    );
    assert.equal(parseFail1.status, "parse_failed");
    assert.equal(getBackendCircuitState(paths, "agy-cli").consecutiveFailures, 1);

    const parseFail2 = await processStopJob(
      { conversationId: "conv-badjson", transcriptPath: transcriptBad, cwd: repoDir },
      { config, paths, env, runModel: fakeInvalidRun, detectBackend: agyBehindCircuit },
    );
    assert.equal(getBackendCircuitState(paths, "agy-cli").open, true, "2nd parse failure must open circuit");
    assert.equal(parseFail2.status, "handed_off_to_inline", "opening circuit on parse failure must hand off to inline");

    // 4. [P2] Stream-json timeout AFTER receiving init conversation_id still cleans up the temp conversation!
    // Use /bin/sh (starts in <5ms even under parallel test load) so `init` is deterministically emitted before timeout.
    const cleanLog = join(root, "timeout-cleaned.txt");
    const slowBin = join(root, "slow-agy.sh");
    writeFileSync(
      slowBin,
      `#!/bin/sh
if [ "$1" = "conversations" ] && [ "$2" = "clean" ]; then
  printf '%s %s %s %s' "$1" "$2" "$3" "$4" > ${JSON.stringify(cleanLog)}
  exit 0
fi
printf '{"event":"init","conversation_id":"conv-timeout-7777"}\\n'
exec sleep 30
`,
    );
    chmodSync(slowBin, 0o755);
    await assert.rejects(
      () =>
        runViaAgyCli({
          prompt: "z".repeat(95_000),
          model: "flash",
          config: { runnerTimeoutMs: 800 },
          binOverride: slowBin,
        }),
      /timed out/,
    );
    assert.ok(existsSync(cleanLog), "cleanup must run even when agy stream-json times out after init");
    assert.equal(readFileSync(cleanLog, "utf8"), "conversations clean --yes conv-timeout-7777");

    // 5. [P2] findAgyBinary skips directories and non-executable files to select next usable binary
    const badDir = join(root, "agy-dir");
    const nonExec = join(root, "agy-nonexec");
    const goodExec = join(root, "agy-good");
    mkdirSync(badDir);
    writeFileSync(nonExec, "#!/bin/sh\necho no\n");
    chmodSync(nonExec, 0o644);
    writeFileSync(goodExec, "#!/bin/sh\necho ok\n");
    chmodSync(goodExec, 0o755);
    assert.equal(
      findAgyBinary({ skipWhich: true, extraCandidates: [badDir, nonExec, goodExec] }),
      goodExec,
      "must skip directory and non-executable file",
    );

    // 6. [P2] processWorkerPayload dispatches standalone dream mode cleanly
    await executeTool(
      "memory_write",
      { scope: "topic", topic: "t1.md", description: "T1", content: "# T1\n- alpha", cwd: repoDir },
      { env },
    );
    await executeTool(
      "memory_write",
      { scope: "topic", topic: "t2.md", description: "T2", content: "# T2\n- beta", cwd: repoDir },
      { env },
    );
    const proj = getProjectPaths(paths, project.key);
    writeFileSync(
      proj.metaFile,
      JSON.stringify({ key: project.key, name: project.name, sessionsSinceDream: 6, lastDreamAt: 0 }),
    );
    let dreamRan = false;
    const dreamPayloadRes = await processWorkerPayload(
      { mode: "dream", cwd: repoDir },
      {
        config,
        paths,
        env,
        runModel: async () => {
          dreamRan = true;
          return { backend: "agy-cli", output: JSON.stringify({ noop: true, reason: "already compact" }) };
        },
      },
    );
    assert.equal(dreamRan, true);
    assert.equal(dreamPayloadRes.status, "completed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Stop that lands while a worker's model call is in flight is kept, queued behind it, and extracted next", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-worker-race-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);
    const headless = () => "agy-cli";
    const spawned = [];
    const hookOptions = { env, detectBackend: headless, spawnWorker: (_paths, payload) => spawned.push(payload) };
    const transcript = join(root, "transcript_full.jsonl");
    const stopInput = { conversationId: "conv-race", cwd: repoDir, transcriptPath: transcript, terminationReason: "NO_TOOL_CALL" };
    const noop = '{"noop": true, "reason": "nothing durable"}';

    writeFileSync(
      transcript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n记住：打包用 make dist。\n</USER_REQUEST>" }) +
        step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "好的。" }),
    );
    await handleHookEvent("stop", stopInput, hookOptions);
    assert.equal(spawned.length, 1);

    // Worker 1 is parked inside its model call.
    let releaseModel;
    let modelEntered;
    const entered = new Promise((resolve) => (modelEntered = resolve));
    const parked = new Promise((resolve) => (releaseModel = resolve));
    const worker1 = processStopJob(spawned[0], {
      config,
      paths,
      env,
      detectBackend: headless,
      runModel: async () => {
        modelEntered();
        await parked;
        return { backend: "mock", output: noop };
      },
    });
    await entered;

    // Meanwhile the user sends another request; its Stop also sweeps an abandoned conversation of this project.
    mkdirSync(paths.cursorsDir, { recursive: true });
    writeFileSync(
      cursorPathFor(paths, "conv-abandoned"),
      JSON.stringify({
        conversationId: "conv-abandoned",
        projectKey: project.key,
        lastStep: 1,
        updatedAt: Date.now() - 20 * 60_000,
        pendingTurns: [{ role: "user", stepIndex: 0, content: "The staging box is reachable via ssh box-7." }],
      }),
    );
    appendFileSync(
      transcript,
      step(2, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n记住：发布前必须先跑 make verify。\n</USER_REQUEST>" }) +
        step(3, { source: "MODEL", type: "PLANNER_RESPONSE", content: "记下了。" }),
    );
    await handleHookEvent("stop", stopInput, hookOptions);
    assert.equal(spawned.length, 2);

    // Worker 2 waits for worker 1 instead of giving up with lock_busy.
    let worker2Prompt = "";
    const worker2 = processStopJob(spawned[1], {
      config,
      paths,
      env,
      detectBackend: headless,
      runModel: async ({ prompt }) => {
        worker2Prompt = prompt;
        return { backend: "mock", output: noop };
      },
    });

    releaseModel();
    assert.equal((await worker1).status, "completed");
    const result2 = await worker2;
    assert.equal(result2.status, "completed");
    assert.equal(result2.trigger, "explicit_remember_intent");
    assert.match(worker2Prompt, /make verify/, "the turn that ended during worker 1's model call must be extracted");
    assert.match(worker2Prompt, /ssh box-7/, "turns swept from another conversation by the second Stop must survive");
    assert.doesNotMatch(worker2Prompt, /make dist/, "turns worker 1 already extracted must not be extracted again");

    const cursor = readJsonSync(cursorPathFor(paths, "conv-race"), {});
    assert.equal(cursor.lastStep, 3, "worker 1 must not roll the cursor back to its own starting step");
    assert.deepEqual(cursor.pendingTurns, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("queued pending batches ride along with the next background extraction and survive a failed run", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-worker-backlog-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);

    const backlog = await savePendingExtract(paths, project, {
      conversationId: "conv-older",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "Backlog: the staging database host is pg-staging-2." }],
    });
    // A batch the main agent was handed a moment ago is still its to finish.
    const inFlight = await savePendingExtract(paths, project, {
      conversationId: "conv-inline",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "In flight: being handled inline right now." }],
    });
    writeFileSync(
      inFlight.path,
      JSON.stringify({ ...JSON.parse(readFileSync(inFlight.path, "utf8")), inlineClaimedAt: Date.now() }),
    );

    const transcript = join(root, "transcript_full.jsonl");
    writeFileSync(
      transcript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n记住：CI 用 pnpm 9。\n</USER_REQUEST>" }) +
        step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "好的。" }),
    );
    const job = { conversationId: "conv-now", transcriptPath: transcript, cwd: repoDir };
    const options = { config, paths, env, detectBackend: () => "agy-cli" };

    // The run fails: the adopted turns must already be safe in the cursor, not lost with their batch file.
    const failed = await processStopJob(job, {
      ...options,
      runModel: async () => {
        throw new Error("temporary network error");
      },
    });
    assert.equal(failed.status, "failed");
    assert.deepEqual(
      listPendingBatchesSync(paths, project.key).map((b) => b.batchId),
      [inFlight.batchId],
      "the adopted batch leaves the queue; the in-flight one is left alone",
    );
    const afterFailure = readJsonSync(cursorPathFor(paths, "conv-now"), {});
    assert.ok(afterFailure.pendingTurns.some((t) => /pg-staging-2/.test(t.content)));

    let prompt = "";
    const ok = await processStopJob(job, {
      ...options,
      runModel: async (args) => {
        prompt = args.prompt;
        return { backend: "mock", output: '{"noop": true, "reason": "nothing durable"}' };
      },
    });
    assert.equal(ok.status, "completed");
    assert.match(prompt, /pnpm 9/);
    assert.match(prompt, /pg-staging-2/, "the backlog is digested by the background run");
    assert.doesNotMatch(prompt, /being handled inline/);
    assert.deepEqual(readJsonSync(cursorPathFor(paths, "conv-now"), {}).pendingTurns, []);
    assert.deepEqual(listPendingBatchesSync(paths, project.key).map((b) => b.batchId), [inFlight.batchId]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
