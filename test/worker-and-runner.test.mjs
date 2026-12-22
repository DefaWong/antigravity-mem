import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  appendFileSync,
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
        detectBackend: () => "conversation-api",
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

test("ConversationService auth failure opens circuit breaker, queues pending fallback seamlessly, and self-heals on recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-circuit-handoff-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);

    // Advertise an active Sidecar so auto diagnostics see sidecarBypassed when circuit trips.
    mkdirSync(paths.stateDir, { recursive: true });
    writeFileSync(
      paths.sidecarStateFile,
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), updatedAt: Date.now(), ready: true, version: "0.5.0" }),
    );

    const transcript = join(root, "transcript_full.jsonl");
    writeFileSync(
      transcript,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n记住：部署前必须运行 npm test 验证所有单元测试通过。\n</USER_REQUEST>",
      }) + step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "好的，已记下。" }),
    );

    // Simulate ConversationService failing with HTTP 403 -> circuit opens immediately and queues turns into .state/pending/
    const res = await processStopJob(
      { conversationId: "conv-circuit", transcriptPath: transcript, cwd: repoDir },
      {
        config: { ...config, backend: "auto" },
        paths,
        env: { ...env },
        runModel: async () => {
          const outcome = await recordRunnerOutcome(paths, "conversation-api", {
            ok: false,
            error: "ConversationService/CreateConversation HTTP 403: permission denied",
          });
          const err = new Error("ConversationService/CreateConversation HTTP 403: permission denied");
          err.backend = "conversation-api";
          err.circuitOpened = outcome.circuitOpened;
          throw err;
        },
      },
    );

    assert.equal(getBackendCircuitState(paths, "conversation-api").open, true);
    assert.equal(getBackendCircuitState(paths, "sidecar").open, true, "sidecar shares conversation-api circuit");
    assert.equal(getBackendCircuitState(paths, "conversation-api").authFailure, true);
    assert.equal(res.status, "queued_pending_fallback");
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1);

    // Diagnostics automatically report pending-queue + sidecarBypassed while circuit is open
    const diagBypassed = resolveExtractionDiagnostics(config, paths, { ANTIGRAVITY_MEM_DATA_DIR: dataDir });
    assert.equal(diagBypassed.extractionMode, "pending-queue");
    assert.equal(diagBypassed.hookHeadlessBackend, null);
    assert.equal(diagBypassed.runnerCircuit.open, true);
    assert.equal(diagBypassed.sidecarBypassed, true);

    // A successful run clears the circuit automatically and restores headless:sidecar
    await recordRunnerOutcome(paths, "conversation-api", { ok: true });
    assert.equal(getBackendCircuitState(paths, "conversation-api").open, false);
    const diagHealed = resolveExtractionDiagnostics(config, paths, { ANTIGRAVITY_MEM_DATA_DIR: dataDir });
    assert.equal(diagHealed.extractionMode, "headless:sidecar");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runViaConversationApi creates, polls without premature archive, reads transcript_full.jsonl, deletes or post-archives temp conversation, and cleans up on early error", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-convapi-"));
  const brainDir = join(root, "brain");
  const dataDir = join(root, "data");
  const rpcCalls = [];
  let pollCount = 0;

  let failTagUpdate = false;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const method = req.url?.split("/").pop();
      const parsed = body ? JSON.parse(body) : {};
      rpcCalls.push({ method, csrf: req.headers["x-antigravity-csrf-token"], parsed });

      if (method === "UpdateConversation" && failTagUpdate && parsed.annotations?.tags && !parsed.annotations?.archived) {
        res.statusCode = 500;
        res.end("tag update unavailable");
        return;
      }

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
    assert.ok(rpcCalls[0].parsed.tags.includes("proactive"));
    assert.ok(rpcCalls[0].parsed.tags.includes("proactive_internal_scan"));
    assert.equal(rpcCalls[1].parsed.conversationId, "temp-worker-conv-999");
    assert.ok(rpcCalls[1].parsed.annotations.tags.includes("proactive"));
    assert.ok(rpcCalls[1].parsed.annotations.tags.includes("proactive_internal_scan"));
    assert.equal(rpcCalls[1].parsed.annotations.archived, undefined, "must not prematurely archive a running temp conversation");
    assert.equal(rpcCalls[4].parsed.conversationId, "temp-worker-conv-999");

    // Verify internal session ID was registered to prevent recursion
    const registry = JSON.parse(readFileSync(paths.internalSessionsFile, "utf8"));
    assert.ok(registry["temp-worker-conv-999"] > 0);
    assert.equal(readdirSync(paths.stateDir).includes("internal-sessions.json"), true);

    // Best-effort tagging failure must never abort extraction
    rpcCalls.length = 0;
    pollCount = 0;
    failTagUpdate = true;
    const resilientReply = await runViaConversationApi({
      prompt: `${INTERNAL_SENTINEL}\nSurvive tag update error`,
      model: "flash",
      config,
      paths,
      sourceTranscriptPath: join(brainDir, "user-conv-1", ".system_generated", "logs", "transcript.jsonl"),
      env,
    });
    failTagUpdate = false;
    assert.equal(resilientReply, '{"noop": true, "reason": "ok"}');
    assert.deepEqual(
      rpcCalls.map((c) => c.method),
      ["CreateConversation", "UpdateConversation", "GetConversation", "GetConversation", "DeleteConversation"],
    );

    // When keepInternalConversations is true, archive ONLY after polling finishes (never before) and skip DeleteConversation
    rpcCalls.length = 0;
    pollCount = 0;
    const keptReply = await runViaConversationApi({
      prompt: `${INTERNAL_SENTINEL}\nKeep archived after finish`,
      model: "flash",
      config: { ...config, keepInternalConversations: true },
      paths,
      sourceTranscriptPath: join(brainDir, "user-conv-1", ".system_generated", "logs", "transcript.jsonl"),
      env,
    });
    assert.equal(keptReply, '{"noop": true, "reason": "ok"}');
    assert.deepEqual(
      rpcCalls.map((c) => c.method),
      ["CreateConversation", "UpdateConversation", "GetConversation", "GetConversation", "UpdateConversation"],
    );
    assert.equal(rpcCalls[1].parsed.annotations.archived, undefined);
    assert.equal(rpcCalls[4].parsed.conversationId, "temp-worker-conv-999");
    assert.equal(rpcCalls[4].parsed.annotations.archived, true);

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

test("runner regressions: locked runner-health updates, parse-failure circuit tripping, pre-opened circuit fallback, and dream payload mode", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-v050-worker-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);

    // 1. Concurrent recordRunnerOutcome calls serialize cleanly under runner-health lock (2 failures -> circuit opens)
    await Promise.all([
      recordRunnerOutcome(paths, "conversation-api", { ok: false, error: "transient error 1" }),
      recordRunnerOutcome(paths, "conversation-api", { ok: false, error: "transient error 2" }),
    ]);
    const healthAfter2 = getBackendCircuitState(paths, "conversation-api");
    assert.equal(healthAfter2.consecutiveFailures, 2, "concurrent failures must not overwrite each other's count");
    assert.equal(healthAfter2.open, true, "reaching 2 consecutive failures must open circuit");

    const behindCircuit = (_config, _env, p) => (getBackendCircuitState(p, "conversation-api").open ? null : "conversation-api");

    // 2. When circuit is ALREADY open before worker invokes runExtractionModel, processStopJob queues turns cleanly to .state/pending/
    const transcript = join(root, "t_preopen.jsonl");
    writeFileSync(
      transcript,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n记住：预开熔断也要无缝移交 pending 队列。\n</USER_REQUEST>",
      }) + step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "ok" }),
    );
    const preOpenRes = await processStopJob(
      { conversationId: "conv-preopen", transcriptPath: transcript, cwd: repoDir },
      {
        config: { ...config, backend: "auto" },
        paths,
        env,
        detectBackend: behindCircuit,
        runModel: async () => {
          throw new Error("No extraction backend available");
        },
      },
    );
    assert.equal(preOpenRes.status, "queued_pending_fallback");
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1);

    await recordRunnerOutcome(paths, "conversation-api", { ok: true });

    // 3. Invalid JSON / schema output from runner must NOT reset circuit and trips circuit after 2 parse failures
    const transcriptBad = join(root, "t_badjson.jsonl");
    writeFileSync(
      transcriptBad,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n记住：返回非 JSON 也要计入熔断计数。\n</USER_REQUEST>",
      }) + step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "ok" }),
    );
    const fakeInvalidRun = async () => ({ backend: "conversation-api", output: "NOT VALID JSON AT ALL" });
    const parseFail1 = await processStopJob(
      { conversationId: "conv-badjson", transcriptPath: transcriptBad, cwd: repoDir },
      { config, paths, env, runModel: fakeInvalidRun, detectBackend: behindCircuit },
    );
    assert.equal(parseFail1.status, "parse_failed");
    assert.equal(getBackendCircuitState(paths, "conversation-api").consecutiveFailures, 1);

    const parseFail2 = await processStopJob(
      { conversationId: "conv-badjson", transcriptPath: transcriptBad, cwd: repoDir },
      { config, paths, env, runModel: fakeInvalidRun, detectBackend: behindCircuit },
    );
    assert.equal(getBackendCircuitState(paths, "conversation-api").open, true, "2nd parse failure must open circuit");
    assert.equal(parseFail2.status, "queued_pending_fallback");

    // 4. processWorkerPayload dispatches standalone dream mode cleanly (including payload.force)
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
          return { backend: "conversation-api", output: JSON.stringify({ noop: true, reason: "already compact" }) };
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
    const headless = () => "sidecar";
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

    const transcript = join(root, "transcript_full.jsonl");
    writeFileSync(
      transcript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n记住：CI 用 pnpm 9。\n</USER_REQUEST>" }) +
        step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "好的。" }),
    );
    const job = { conversationId: "conv-now", transcriptPath: transcript, cwd: repoDir };
    const options = { config, paths, env, detectBackend: () => "sidecar" };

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
      [],
      "the adopted batch leaves the queue once persisted safely in cursor",
    );
    const afterFailure = readJsonSync(cursorPathFor(paths, "conv-now"), {});
    assert.ok(afterFailure.pendingTurns.some((t) => /pg-staging-2/.test(t.content)));

    let prompt = "";
    const ok = await processStopJob(job, {
      ...options,
      runModel: async (args) => {
        prompt = args.prompt;
        return { backend: "conversation-api", output: '{"noop": true, "reason": "nothing durable"}' };
      },
    });
    assert.equal(ok.status, "completed");
    assert.match(prompt, /pnpm 9/);
    assert.match(prompt, /pg-staging-2/, "the backlog is digested by the background run");
    assert.deepEqual(readJsonSync(cursorPathFor(paths, "conv-now"), {}).pendingTurns, []);
    assert.deepEqual(listPendingBatchesSync(paths, project.key), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runAutoDreamForProject enforces anti-wipeout guard and keeps global USER.md read-only", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-dream-guard-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);
    const proj = getProjectPaths(paths, project.key);

    await executeTool("memory_write", { scope: "user", content: "# User Preferences\n- Keep replies concise.", cwd: repoDir }, { env });
    await executeTool("memory_write", { scope: "project", content: "# Project\n- Verified build command: `pnpm build`.\n", cwd: repoDir }, { env });
    const detailA = Array.from({ length: 8 }, (_, i) => `- Staging host detail ${i}: ssh box-${i}.internal port 222${i}`).join("\n");
    const detailB = Array.from({ length: 8 }, (_, i) => `- Release quirk ${i}: pass --flag-${i} when signing artifacts`).join("\n");
    await executeTool(
      "memory_write",
      { scope: "topic", topic: "staging.md", description: "Staging hosts and ports", content: `# Staging\n${detailA}`, cwd: repoDir },
      { env },
    );
    await executeTool(
      "memory_write",
      { scope: "topic", topic: "release.md", description: "Release signing flags", content: `# Release\n${detailB}`, cwd: repoDir },
      { env },
    );
    writeFileSync(
      proj.metaFile,
      JSON.stringify({ key: project.key, name: project.name, sessionsSinceDream: 6, lastDreamAt: 0 }),
    );

    // 1. Deleting all topic files (>= 2) is rejected before writing; files remain intact and sessionsSinceDream is NOT reset
    const wipeTopics = await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      force: true,
      runModel: async () => ({
        backend: "mock",
        output: JSON.stringify({
          noop: false,
          reason: "wipe all topics",
          memory_md: "# Project\n- Verified build command: `pnpm build`.\n",
          topics: [
            { file: "staging.md", action: "delete" },
            { file: "release.md", action: "delete" },
          ],
        }),
      }),
    });
    assert.equal(wipeTopics.status, "rejected");
    assert.match(wipeTopics.reason, /delete all 2 topic files/);
    assert.equal(existsSync(join(proj.topicsDir, "staging.md")), true);
    assert.equal(existsSync(join(proj.topicsDir, "release.md")), true);
    assert.equal(readJsonSync(proj.metaFile, {}).sessionsSinceDream, 6, "rejected Dream must not reset counter");

    // 2. Over-summarizing substantial memory (>50% net byte shrinkage) is rejected before disk write
    const overShrink = await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      force: true,
      runModel: async () => ({
        backend: "mock",
        output: JSON.stringify({
          noop: false,
          reason: "over-compressed everything",
          memory_md: "# Project\n- Build works.",
          topics: [
            { file: "staging.md", action: "write", description: "Staging", content: "# Staging\n- ssh" },
            { file: "release.md", action: "delete" },
          ],
        }),
      }),
    });
    assert.equal(overShrink.status, "rejected");
    assert.match(overShrink.reason, />50% reduction/);
    assert.match(readFileSync(join(proj.topicsDir, "staging.md"), "utf8"), /box-7\.internal/);

    // 2b. Redacted MEMORY.md shrinkage (<private> block collapses on disk) is measured AFTER redaction and rejected
    const redactedShrink = await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      force: true,
      runModel: async () => ({
        backend: "mock",
        output: JSON.stringify({
          noop: false,
          reason: "replace with private block",
          memory_md: `# Project\n<private>${"x".repeat(2000)}</private>\n`,
          topics: [
            { file: "staging.md", action: "write", description: "Staging", content: "# Staging\n- ok" },
            { file: "release.md", action: "delete" },
          ],
        }),
      }),
    });
    assert.equal(redactedShrink.status, "rejected");
    assert.match(redactedShrink.reason, />50% reduction/);

    // 2c. Empty-after-formatting topic overwrite (e.g. "---\n\n---") is rejected instead of blanking the file
    const blankTopic = await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      force: true,
      runModel: async () => ({
        backend: "mock",
        output: JSON.stringify({
          noop: false,
          reason: "blank frontmatter overwrite",
          memory_md: null,
          topics: [
            { file: "staging.md", action: "write", content: "---\n\n---" },
            { file: "release.md", action: "delete" },
          ],
        }),
      }),
    });
    assert.equal(blankTopic.status, "rejected");
    assert.match(blankTopic.reason, /empty content after formatting/);
    assert.match(readFileSync(join(proj.topicsDir, "staging.md"), "utf8"), /box-7\.internal/);
    assert.equal(existsSync(join(proj.topicsDir, "release.md")), true);

    // 2d. Concurrent MCP deletion of untouched topic A while Dream deletes topic B is caught under project lock as conflict
    const concurrentWipe = await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      force: true,
      runModel: async () => {
        await executeTool("memory_delete", { scope: "topic", topic: "staging.md", cwd: repoDir }, { env });
        return {
          backend: "mock",
          output: JSON.stringify({
            noop: false,
            reason: "delete release while assuming staging still exists",
            memory_md: null,
            topics: [{ file: "release.md", action: "delete" }],
          }),
        };
      },
    });
    assert.equal(concurrentWipe.status, "conflict");
    assert.ok(concurrentWipe.conflicts.includes("topics/staging.md"));
    assert.equal(existsSync(join(proj.topicsDir, "release.md")), true, "release.md must survive when staging.md vanished concurrently");
    // Restore staging.md for the remaining assertions below
    await executeTool(
      "memory_write",
      { scope: "topic", topic: "staging.md", description: "Staging hosts and ports", content: `# Staging\n${detailA}`, cwd: repoDir },
      { env },
    );

    // 3. Project Dream attempting to overwrite USER.md only -> user_md stripped, becomes noop, USER.md untouched
    const userOnlyAttempt = await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      force: true,
      runModel: async () => ({
        backend: "mock",
        output: JSON.stringify({
          noop: false,
          reason: "tried to edit USER.md",
          user_md: "# User\n- WIPED",
          memory_md: null,
          topics: [],
        }),
      }),
    });
    assert.equal(userOnlyAttempt.status, "completed");
    assert.equal(userOnlyAttempt.noop, true);
    assert.match(readFileSync(paths.userFile, "utf8"), /Keep replies concise/);
    assert.doesNotMatch(readFileSync(paths.userFile, "utf8"), /WIPED/);

    // 4. Legitimate consolidation keeping >=50% bytes succeeds (and still ignores any stray user_md field)
    const goodMerge = await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      force: true,
      runModel: async () => ({
        backend: "mock",
        output: JSON.stringify({
          noop: false,
          reason: "merged staging & release into ops.md while preserving verified details",
          user_md: "# User\n- SHOULD BE IGNORED",
          memory_md: "# Project\n- Verified build command: `pnpm build`.\n",
          topics: [
            {
              file: "ops.md",
              action: "write",
              description: "Staging hosts and release signing flags",
              content: `# Ops\n## Staging\n${detailA}\n\n## Release\n${detailB}`,
            },
            { file: "staging.md", action: "delete" },
            { file: "release.md", action: "delete" },
          ],
        }),
      }),
    });
    assert.equal(goodMerge.status, "completed");
    assert.equal(goodMerge.noop, false);
    assert.equal(existsSync(join(proj.topicsDir, "ops.md")), true);
    assert.equal(existsSync(join(proj.topicsDir, "staging.md")), false);
    assert.match(readFileSync(paths.userFile, "utf8"), /Keep replies concise/);
    assert.doesNotMatch(readFileSync(paths.userFile, "utf8"), /SHOULD BE IGNORED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("processStopJob preserves hook-owned touchedTopics resets when PreInvocation compacts concurrently", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-touched-race-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);
    const proj = getProjectPaths(paths, project.key);
    mkdirSync(proj.topicsDir, { recursive: true });
    writeFileSync(
      join(proj.topicsDir, "debugging.md"),
      "## pnpm version mismatch\n\nGlobal pnpm 12 vs lockfile pnpm 9.\n",
    );

    const convId = "conv-touched-race";
    const transcript = join(root, "transcript_full.jsonl");
    const beforeCompact =
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nRemember: use pnpm 9\n</USER_REQUEST>" }) +
      step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Noted." });
    writeFileSync(transcript, beforeCompact);

    // Seed cursor with pre-compaction touchedTopics as if the agent had already read debugging.md earlier.
    const cFile = cursorPathFor(paths, convId);
    mkdirSync(paths.cursorsDir, { recursive: true });
    writeFileSync(
      cFile,
      JSON.stringify({
        conversationId: convId,
        projectKey: project.key,
        scope: "project",
        lastStep: -1,
        lastCheckpoint: null,
        lastRecallStep: 0,
        recalledIds: ["debugging.md#pnpm version mismatch"],
        touchedTopics: ["debugging.md"],
        pendingTurns: [],
      }),
    );

    const res = await processStopJob(
      { conversationId: convId, transcriptPath: transcript, cwd: repoDir },
      {
        config,
        paths,
        env,
        runModel: async () => {
          // While the worker's model call is in flight, AGY compacts the session and PreInvocation resets touchedTopics.
          writeFileSync(
            transcript,
            beforeCompact +
              step(10, { source: "SYSTEM", type: "CHECKPOINT", content: "compacted" }) +
              step(11, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nnext turn\n</USER_REQUEST>" }),
          );
          await handleHookEvent(
            "pre-invocation",
            { conversationId: convId, cwd: repoDir, invocationNum: 0, transcriptPath: transcript },
            { env },
          );
          return { backend: "mock", output: JSON.stringify({ noop: true, reason: "nothing new" }) };
        },
      },
    );

    assert.equal(res.status, "completed");
    const finalCursor = readJsonSync(cFile, {});
    assert.equal(finalCursor.lastCheckpoint, 10);
    assert.deepEqual(finalCursor.recalledIds, []);
    assert.deepEqual(finalCursor.touchedTopics, [], "worker writeCursor must not clobber hook-reset touchedTopics");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
