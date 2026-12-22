import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getPaths, loadConfig } from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { resolveProject } from "../src/project.mjs";
import { getBackendCircuitState, isAbortError, recordRunnerOutcome, selectBackend } from "../src/runner/index.mjs";
import {
  SIDECAR_JOB_MAX_AGE_MS,
  SIDECAR_STALE_MS,
  enqueueSidecarJob,
  isSidecarAvailable,
  readSidecarStateSync,
} from "../src/sidecar-state.mjs";
import { drainSidecarJobsOnce, startSidecarWorker } from "../src/sidecar-worker.mjs";
import { getProjectPaths, listPendingBatchesSync, savePendingExtract } from "../src/store.mjs";
import { processWorkerPayload } from "../src/worker.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, "..", "src", "cli.mjs");

const step = (index, fields) => `${JSON.stringify({ step_index: index, status: "DONE", ...fields })}\n`;

test("sidecar heartbeat tracks liveness, detects stale/dead PIDs, and never stores secrets", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-sidecar-state-"));
  try {
    const dataDir = join(root, "data");
    const paths = getPaths(dataDir);
    assert.equal(isSidecarAvailable(paths), false);

    // Missing LS env stays idle and does not write a ready heartbeat
    const idleDaemon = await startSidecarWorker({
      env: { ANTIGRAVITY_MEM_DATA_DIR: dataDir },
      version: "0.5.0",
      installSignalHandlers: false,
    });
    assert.equal(idleDaemon.ready, false);
    assert.equal(isSidecarAvailable(paths), false);
    await idleDaemon.stop();

    // Dead PID heartbeat is rejected immediately even if updatedAt is fresh
    mkdirSync(paths.stateDir, { recursive: true });
    writeFileSync(
      paths.sidecarStateFile,
      JSON.stringify({ pid: 999_999, startedAt: Date.now(), updatedAt: Date.now(), ready: true, version: "0.5.0" }),
    );
    assert.equal(readSidecarStateSync(paths).alive, false);

    // Stale updatedAt with live PID is rejected
    writeFileSync(
      paths.sidecarStateFile,
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now() - SIDECAR_STALE_MS * 2,
        updatedAt: Date.now() - SIDECAR_STALE_MS - 1000,
        ready: true,
        version: "0.5.0",
      }),
    );
    assert.equal(readSidecarStateSync(paths).alive, false);

    // Fresh heartbeat with live PID is detected as alive
    writeFileSync(
      paths.sidecarStateFile,
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), updatedAt: Date.now(), ready: true, version: "0.5.0" }),
    );
    assert.equal(isSidecarAvailable(paths), true);
    assert.equal(selectBackend({ backend: "auto" }, { ANTIGRAVITY_MEM_DATA_DIR: dataDir }, paths), "sidecar");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("drainSidecarJobsOnce executes jobs FIFO, recovers orphaned dead-PID jobs, and prunes expired jobs", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-sidecar-drain-"));
  try {
    const dataDir = join(root, "data");
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    mkdirSync(paths.jobsDir, { recursive: true });

    // Orphaned dead-PID processing file -> recovered and processed
    const orphanPath = join(paths.jobsDir, "job-1000-999999-aaaa.json.processing.999999");
    writeFileSync(orphanPath, JSON.stringify({ conversationId: "recovered-conv" }));

    // Expired job older than 24h -> dropped without invoking processPayload
    const expiredPath = join(paths.jobsDir, "job-0001-111111-bbbb.json");
    writeFileSync(expiredPath, JSON.stringify({ conversationId: "expired-conv" }));
    const oldTime = new Date(Date.now() - SIDECAR_JOB_MAX_AGE_MS - 60_000);
    utimesSync(expiredPath, oldTime, oldTime);

    // Fresh normal job
    enqueueSidecarJob(paths, { conversationId: "fresh-conv" });

    const seen = [];
    const res = await drainSidecarJobsOnce({
      paths,
      env,
      processPayload: async (payload) => {
        seen.push(payload.conversationId);
        return { status: "completed" };
      },
    });

    assert.equal(res.recovered, 1);
    assert.equal(res.expired, 1);
    assert.equal(res.processed, 2);
    assert.equal(res.failed, 0);
    assert.deepEqual(seen, ["recovered-conv", "fresh-conv"]);
    assert.deepEqual(readdirSync(paths.jobsDir), [], "all claimed/expired job files must be cleaned up");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("end-to-end: Stop hook enqueues to live Sidecar -> ConversationService extracts memory -> deletes temp conversation", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-sidecar-e2e-"));
  const appDataDir = join(root, "app-data");
  const brainDir = join(appDataDir, "brain");
  const dataDir = join(root, "mem-data");
  const repoDir = join(root, "repo");
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  const rpcCalls = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const method = req.url?.split("/").pop();
      const parsed = body ? JSON.parse(body) : {};
      rpcCalls.push({ method, parsed });

      if (method === "CreateConversation") {
        const tempId = "sidecar-temp-conv-1";
        const logsDir = join(brainDir, tempId, ".system_generated", "logs");
        mkdirSync(logsDir, { recursive: true });
        writeFileSync(
          join(logsDir, "transcript_full.jsonl"),
          step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: parsed.prompt?.[0]?.text || "" }) +
            step(1, {
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              content: JSON.stringify({
                noop: false,
                reason: "saved staging access via sidecar",
                topics: [
                  {
                    file: "staging.md",
                    action: "write",
                    description: "Staging SSH host alias (ssh staging-box)",
                    content: "# Staging\n- Connect via `ssh staging-box`.",
                  },
                ],
              }),
            }),
        );
        res.end(JSON.stringify({ conversation: { id: tempId } }));
        return;
      }
      if (method === "GetConversation") {
        res.end(JSON.stringify({ id: parsed.conversationId, state: { runState: "RUN_STATE_IDLE" } }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  let daemon = null;

  try {
    mkdirSync(dataDir, { recursive: true });
    const sidecarEnv = {
      ANTIGRAVITY_MEM_DATA_DIR: dataDir,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: "super-secret-sidecar-token",
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    };
    // Hook process has NO LS address or CSRF token (mirrors real Antigravity Desktop hooks)
    const hookEnv = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ pollIntervalMs: 20 }));

    daemon = await startSidecarWorker({
      env: sidecarEnv,
      version: "0.5.0",
      heartbeatIntervalMs: 5000,
      pollIntervalMs: 50,
      installSignalHandlers: false,
    });

    assert.equal(daemon.ready, true);
    assert.equal(isSidecarAvailable(paths), true);

    // Heartbeat file MUST NEVER contain LS address or CSRF token
    const hbRaw = readFileSync(paths.sidecarStateFile, "utf8");
    assert.doesNotMatch(hbRaw, /super-secret-sidecar-token/);
    assert.doesNotMatch(hbRaw, /127\.0\.0\.1/);

    // Fire Stop hook from a credential-free hook environment
    const userTranscript = join(root, "other-surface", "brain", "user-conv-1", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(join(root, "other-surface", "brain", "user-conv-1", ".system_generated", "logs"), { recursive: true });
    writeFileSync(
      userTranscript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n记住：测试机通过 ssh staging-box 登录。\n</USER_REQUEST>" }) +
        step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "好的，已记住。" }),
    );

    const stopOut = await handleHookEvent(
      "stop",
      { conversationId: "user-conv-1", cwd: repoDir, transcriptPath: userTranscript, terminationReason: "NO_TOOL_CALL" },
      { env: hookEnv },
    );
    assert.deepEqual(stopOut, {});

    // Wait for Sidecar to drain and write topic file
    const topicPath = join(getProjectPaths(paths, project.key).topicsDir, "staging.md");
    const deadline = Date.now() + 5000;
    while (!existsSync(topicPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(existsSync(topicPath), true, "Sidecar must extract and write topics/staging.md");
    assert.match(readFileSync(topicPath, "utf8"), /ssh staging-box/);
    const rpcMethods = rpcCalls.map((c) => c.method);
    assert.ok(rpcMethods.includes("CreateConversation"));
    const tagUpdates = rpcCalls.filter((c) => c.method === "UpdateConversation");
    assert.ok(
      tagUpdates.some((c) => c.parsed?.annotations?.tags?.includes("proactive")),
      "should mirror silent proactive tag into annotations.tags",
    );
    assert.ok(
      !tagUpdates.some((c) => c.parsed?.annotations?.archived === true),
      "must not prematurely archive a running temp conversation",
    );
    assert.ok(rpcMethods.includes("DeleteConversation"));

    await daemon.stop();
    assert.equal(existsSync(paths.sidecarStateFile), false, "stop() must remove owned heartbeat file");
  } finally {
    await daemon?.stop().catch(() => {});
    server.closeAllConnections?.();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli.mjs extract resolves relative --transcript and --cwd before enqueueing to Sidecar", () => {
  const root = mkdtempSync(join(tmpdir(), "agm-cli-relpath-"));
  try {
    const dataDir = join(root, "data");
    const workDir = join(root, "caller-shell");
    const subRepo = join(workDir, "nested-app");
    mkdirSync(subRepo, { recursive: true });
    writeFileSync(join(workDir, "sample.jsonl"), "");

    const paths = getPaths(dataDir);
    mkdirSync(paths.stateDir, { recursive: true });
    writeFileSync(
      paths.sidecarStateFile,
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), updatedAt: Date.now(), ready: true, version: "0.5.0" }),
    );

    const out = execFileSync(
      process.execPath,
      [CLI_PATH, "extract", "--transcript", "./sample.jsonl", "--cwd", "./nested-app", "--conversation", "cli-rel-1"],
      {
        cwd: workDir,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, ANTIGRAVITY_MEM_DATA_DIR: dataDir },
        encoding: "utf8",
      },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.status, "queued_to_sidecar");
    const payload = JSON.parse(readFileSync(parsed.jobFile, "utf8"));
    assert.equal(realpathSync(payload.transcriptPath), realpathSync(join(workDir, "sample.jsonl")));
    assert.equal(realpathSync(payload.cwd), realpathSync(subRepo));
    assert.equal(payload.force, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SessionStart & MCP-saved Stop actively drain pending backlog (including aged batches) and chain Auto Dream; offline SessionStart surfaces non-intrusive hint", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-pending-consumer-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);
    const projPaths = getProjectPaths(paths, project.key);
    mkdirSync(projPaths.topicsDir, { recursive: true });
    writeFileSync(join(projPaths.topicsDir, "a.md"), "---\ndescription: Topic A\n---\n# A\n");
    writeFileSync(join(projPaths.topicsDir, "b.md"), "---\ndescription: Topic B\n---\n# B\n");
    writeFileSync(
      projPaths.metaFile,
      JSON.stringify({
        key: project.key,
        name: project.name,
        repoRoot: project.repoRoot,
        sessionsSinceDream: 5,
        countedSessions: ["s1", "s2", "s3", "s4", "s5"],
        lastDreamAt: 0,
      }),
    );

    // Save a fresh pending batch when Sidecar is offline -> SessionStart must inject a calm maintenance note
    await savePendingExtract(paths, project, {
      conversationId: "offline-conv-1",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "Remember: run pnpm verify before deploy." }],
    });

    const offlineStart = await handleHookEvent(
      "session-start",
      { conversationId: "cli-sess-1", cwd: repoDir },
      { env },
    );
    const offlineMsg = offlineStart.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(offlineMsg, /Maintenance Note: Pending Memory Backlog/);
    assert.match(offlineMsg, /\/memory-sync/);

    // Age the pending batch past pendingMaxAgeDays (20 days old) and bring Sidecar online:
    // SessionStart must dispatch drain-pending BEFORE pruning so the aged batch is rescued, with zero chat hint.
    const batchFiles = readdirSync(projPaths.pendingProjectDir).filter((f) => f.endsWith(".json"));
    assert.equal(batchFiles.length, 1);
    const agedPath = join(projPaths.pendingProjectDir, batchFiles[0]);
    const agedData = JSON.parse(readFileSync(agedPath, "utf8"));
    agedData.createdAt = new Date(Date.now() - 20 * 86400_000).toISOString();
    writeFileSync(agedPath, JSON.stringify(agedData));

    mkdirSync(paths.stateDir, { recursive: true });
    writeFileSync(
      paths.sidecarStateFile,
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), updatedAt: Date.now(), ready: true, version: "0.5.0" }),
    );

    const dispatched = [];
    const onlineStart = await handleHookEvent(
      "session-start",
      { conversationId: "desktop-sess-1", cwd: repoDir },
      {
        env,
        spawnWorker: (_p, payload, _e, backend) => dispatched.push({ payload, backend }),
      },
    );
    const onlineMsg = onlineStart.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.doesNotMatch(onlineMsg, /Pending Memory Backlog/);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].backend, "sidecar");
    assert.equal(dispatched[0].payload.mode, "drain-pending");
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1, "aged batch must not be pruned before drain runs");

    // Also verify stop_already_saved_via_mcp dispatches drain-pending when pending backlog exists
    const transcript = join(root, "mcp-turn.jsonl");
    writeFileSync(
      transcript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nSave deploy note\n</USER_REQUEST>" }) +
        step(1, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"antigravity-mem_memory"',
                ToolName: '"memory_write"',
                Arguments: JSON.stringify({ scope: "topic", topic: "a.md", content: "updated" }),
              },
            },
          ],
        }) +
        step(2, { source: "MODEL", type: "GENERIC", status: "DONE", content: '{"ok": true}' }) +
        step(3, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Saved." }),
    );
    const mcpDispatched = [];
    await handleHookEvent(
      "stop",
      { conversationId: "mcp-conv-1", cwd: repoDir, transcriptPath: transcript, terminationReason: "NO_TOOL_CALL" },
      { env, spawnWorker: (_p, payload, _e, backend) => mcpDispatched.push({ payload, backend }) },
    );
    assert.equal(mcpDispatched.length, 1);
    assert.equal(mcpDispatched[0].payload.mode, "drain-pending");

    // Execute drain-pending payload -> extracts memory, clears batch, and chains Auto Dream automatically
    const modelCalls = [];
    const drainRes = await processWorkerPayload(dispatched[0].payload, {
      config,
      paths,
      env,
      runModel: async ({ prompt }) => {
        modelCalls.push(prompt);
        if (modelCalls.length === 1) {
          return {
            backend: "conversation-api",
            output: JSON.stringify({
              noop: false,
              reason: "extracted queued deploy command",
              topics: [
                {
                  file: "deploy.md",
                  action: "write",
                  description: "Deploy verify command (pnpm verify)",
                  content: "# Deploy\n- Run `pnpm verify` before deploy.",
                },
              ],
            }),
          };
        }
        return {
          backend: "conversation-api",
          output: JSON.stringify({ noop: true, reason: "already compact" }),
        };
      },
    });

    assert.equal(drainRes.status, "completed");
    assert.equal(drainRes.batchesDrained, 1);
    assert.equal(listPendingBatchesSync(paths, project.key).length, 0);
    assert.match(readFileSync(join(projPaths.topicsDir, "deploy.md"), "utf8"), /pnpm verify/);
    assert.equal(modelCalls.length, 2, "clearing last pending batch must chain into Auto Dream automatically");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Sidecar stop() aborts in-flight ConversationService poll, deletes temp conversation immediately, requeues job, and never trips circuit", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-sidecar-abort-"));
  const appDataDir = join(root, "app-data");
  const dataDir = join(root, "mem-data");
  const repoDir = join(root, "repo");
  mkdirSync(join(appDataDir, "brain"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  const deletedIds = [];
  let pollStartedResolve = null;
  const pollStarted = new Promise((r) => {
    pollStartedResolve = r;
  });

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const method = req.url?.split("/").pop();
      const parsed = body ? JSON.parse(body) : {};
      if (method === "CreateConversation") {
        res.end(JSON.stringify({ conversation: { id: "temp-conv-abort-1" } }));
        return;
      }
      if (method === "GetConversation") {
        pollStartedResolve?.();
        res.end(JSON.stringify({ id: parsed.conversationId, state: { runState: "RUN_STATE_RUNNING" } }));
        return;
      }
      if (method === "DeleteConversation") {
        deletedIds.push(parsed.conversationId);
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  let daemon = null;

  try {
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    await savePendingExtract(paths, project, {
      conversationId: "abort-conv-1",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "Remember: staging uses port 8443." }],
    });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ pollIntervalMs: 250, runnerTimeoutMs: 60_000 }));

    daemon = await startSidecarWorker({
      env: {
        ANTIGRAVITY_MEM_DATA_DIR: dataDir,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
        ANTIGRAVITY_CSRF_TOKEN: "abort-test-token",
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      },
      version: "0.5.0",
      heartbeatIntervalMs: 5000,
      pollIntervalMs: 50,
      shutdownGraceMs: 5000,
      installSignalHandlers: false,
    });

    enqueueSidecarJob(paths, { mode: "drain-pending", cwd: repoDir });
    await pollStarted;

    const stopStart = Date.now();
    await daemon.stop();
    const stopElapsed = Date.now() - stopStart;

    assert.ok(stopElapsed < 2000, `stop() should abort and finish quickly, took ${stopElapsed}ms`);
    assert.deepEqual(deletedIds, ["temp-conv-abort-1"], "temp conversation must be deleted during shutdown");
    assert.equal(existsSync(paths.sidecarStateFile), false);

    const remainingJobs = readdirSync(paths.jobsDir);
    assert.equal(remainingJobs.length, 1);
    assert.match(remainingJobs[0], /^job-.*\.json$/, "interrupted job must be requeued cleanly for next startup");
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1, "pending batch must remain intact after abort");
    assert.equal(
      getBackendCircuitState(paths, "conversation-api").open,
      false,
      "graceful shutdown abort must never trip the runner circuit breaker",
    );
  } finally {
    await daemon?.stop().catch(() => {});
    server.closeAllConnections?.();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Sidecar self-heals (removes heartbeat, resets circuit, exits non-zero) on auth or consecutive connection failures, while suppressing early crash-loops and ignoring model errors", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-sidecar-selfheal-"));
  const dataDir = join(root, "data");
  const repoDir = join(root, "repo");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  // Server that always returns HTTP 401 (simulating stale CSRF token after LS restart)
  const authFailServer = createServer((_req, res) => {
    res.statusCode = 401;
    res.end("unauthenticated: invalid csrf token");
  });
  await new Promise((r) => authFailServer.listen(0, "127.0.0.1", r));
  const { port: authPort } = authFailServer.address();

  // Closed port for ECONNREFUSED testing
  const deadServer = createServer();
  await new Promise((r) => deadServer.listen(0, "127.0.0.1", r));
  const { port: deadPort } = deadServer.address();
  await new Promise((r) => deadServer.close(r));

  // Server that always returns HTTP 400 invalid model (restarting Sidecar cannot fix a bad model name)
  const modelFailServer = createServer((_req, res) => {
    res.statusCode = 400;
    res.end("invalid model: unknown model alias");
  });
  await new Promise((r) => modelFailServer.listen(0, "127.0.0.1", r));
  const { port: modelFailPort } = modelFailServer.address();

  let daemonA = null;
  let daemonB = null;
  let daemonC = null;
  let daemonD = null;

  try {
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    await savePendingExtract(paths, project, {
      conversationId: "sh-conv-1",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "Remember: use node 22." }],
    });

    // Case A: Early auth failure (< minSelfHealUptimeMs) suppresses self-exit to prevent crash loops
    const earlyExits = [];
    let clock = 1_000_000;
    daemonA = await startSidecarWorker({
      env: {
        ANTIGRAVITY_MEM_DATA_DIR: dataDir,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${authPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "stale-token",
      },
      version: "0.5.0",
      minSelfHealUptimeMs: 30_000,
      onFatalExit: (code) => earlyExits.push(code),
      installSignalHandlers: false,
      now: () => clock,
    });
    enqueueSidecarJob(paths, { mode: "drain-pending", cwd: repoDir });
    await daemonA.triggerDrain();
    assert.deepEqual(earlyExits, [], "early failure must not crash-loop exit");
    assert.equal(getBackendCircuitState(paths, "conversation-api").open, true);
    await daemonA.stop();

    // Reset circuit from Case A so Case B exercises a fresh mature auth failure
    rmSync(paths.runnerHealthFile, { force: true });

    // Case B: Mature auth failure (>= minSelfHealUptimeMs) clears circuit, removes heartbeat, and exits 1
    const authExits = [];
    clock = 2_000_000;
    daemonB = await startSidecarWorker({
      env: {
        ANTIGRAVITY_MEM_DATA_DIR: dataDir,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${authPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "stale-token",
      },
      version: "0.5.0",
      minSelfHealUptimeMs: 30_000,
      onFatalExit: (code) => authExits.push(code),
      installSignalHandlers: false,
      now: () => clock,
    });
    clock += 60_000;
    enqueueSidecarJob(paths, { mode: "drain-pending", cwd: repoDir });
    await daemonB.triggerDrain();
    assert.deepEqual(authExits, [1], "auth failure after min uptime must trigger non-zero self-heal exit");
    assert.equal(existsSync(paths.sidecarStateFile), false, "heartbeat must be removed before self-heal exit");
    assert.equal(
      getBackendCircuitState(paths, "conversation-api").open,
      false,
      "stale auth circuit must be cleared so respawned Sidecar with fresh token starts healthy",
    );

    // Case B2: Persistent non-recoverable error (e.g. HTTP 403 permission denied) after a recent self-heal
    // must NOT keep restarting on every turn and must leave the circuit OPEN so `status` surfaces the outage.
    const persistExits = [];
    clock += 120_000; // 2 minutes later (> minSelfHealUptimeMs, < 30m selfHealCooldownMs)
    const daemonB2 = await startSidecarWorker({
      env: {
        ANTIGRAVITY_MEM_DATA_DIR: dataDir,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${authPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "still-forbidden-token",
      },
      version: "0.5.0",
      minSelfHealUptimeMs: 30_000,
      onFatalExit: (code) => persistExits.push(code),
      installSignalHandlers: false,
      now: () => clock,
    });
    clock += 60_000;
    enqueueSidecarJob(paths, { mode: "drain-pending", cwd: repoDir });
    await daemonB2.triggerDrain();
    assert.deepEqual(persistExits, [], "2nd failure within self-heal cooldown must not restart again");
    assert.equal(
      getBackendCircuitState(paths, "conversation-api").open,
      true,
      "circuit must remain open so status visibly reports persistent auth/403 outages",
    );
    await daemonB2.stop();

    // A real successful call resets the persisted self-heal budget so future outages can self-heal again.
    await recordRunnerOutcome(paths, "conversation-api", { ok: true });

    // Case C: Consecutive ECONNREFUSED triggers self-heal on 2nd failure (not 1st), and model errors never trigger self-heal
    const connExits = [];
    clock = 3_000_000;
    daemonC = await startSidecarWorker({
      env: {
        ANTIGRAVITY_MEM_DATA_DIR: dataDir,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${deadPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "stale-token",
      },
      version: "0.5.0",
      minSelfHealUptimeMs: 30_000,
      consecutiveConnFailureThreshold: 2,
      onFatalExit: (code) => connExits.push(code),
      installSignalHandlers: false,
      now: () => clock,
    });
    clock += 60_000;

    // 1st connection failure -> does not exit yet
    enqueueSidecarJob(paths, { mode: "drain-pending", cwd: repoDir });
    await daemonC.triggerDrain();
    assert.deepEqual(connExits, [], "single transient connection error should not exit yet");

    // 2nd consecutive connection failure -> triggers self-heal exit 1
    enqueueSidecarJob(paths, { mode: "drain-pending", cwd: repoDir });
    await daemonC.triggerDrain();
    assert.deepEqual(connExits, [1], "2nd consecutive connection failure must trigger non-zero self-heal exit");
    assert.equal(existsSync(paths.sidecarStateFile), false);

    // Case D: Model errors NEVER trigger self-heal exit (restarting Sidecar cannot fix bad model config)
    rmSync(paths.runnerHealthFile, { force: true });
    const modelExits = [];
    clock = 4_000_000;
    daemonD = await startSidecarWorker({
      env: {
        ANTIGRAVITY_MEM_DATA_DIR: dataDir,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${modelFailPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "valid-token",
      },
      version: "0.5.0",
      minSelfHealUptimeMs: 30_000,
      onFatalExit: (code) => modelExits.push(code),
      installSignalHandlers: false,
      now: () => clock,
    });
    clock += 60_000;
    enqueueSidecarJob(paths, { mode: "drain-pending", cwd: repoDir });
    await daemonD.triggerDrain();
    assert.deepEqual(modelExits, [], "model configuration failure must not self-exit Sidecar");
    assert.equal(getBackendCircuitState(paths, "conversation-api").open, true);
    await daemonD.stop();
  } finally {
    await daemonA?.stop().catch(() => {});
    await daemonB?.stop().catch(() => {});
    await daemonC?.stop().catch(() => {});
    await daemonD?.stop().catch(() => {});
    authFailServer.closeAllConnections?.();
    authFailServer.close();
    modelFailServer.closeAllConnections?.();
    modelFailServer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("drain-pending preserves truncated tail turns across waves for oversized single batches (zero tail loss)", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-oversized-batch-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const project = resolveProject(repoDir);

    // Build 1 oversized batch of 10 turns × ~3,900 chars (~39k > 24k MAX_TRANSCRIPT_CHARS)
    const turns = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      stepIndex: i,
      content: `TURN_MARKER_${i} ` + "x".repeat(3880),
    }));
    await savePendingExtract(paths, project, {
      conversationId: "huge-conv-1",
      trigger: "deep_work_turn",
      turns,
    });

    // Sub-case 1: Wave 2 fails -> Wave 1 turns (0..5) are consumed, Wave 2 tail turns (6..9) remain intact on disk
    const seenWave1 = [];
    const partialRes = await processWorkerPayload(
      { mode: "drain-pending", cwd: repoDir },
      {
        config,
        paths,
        env,
        runModel: async ({ prompt }) => {
          const markers = [...prompt.matchAll(/TURN_MARKER_(\d+)/g)].map((m) => Number(m[1]));
          if (seenWave1.length === 0) {
            seenWave1.push(...markers);
            return {
              backend: "conversation-api",
              output: JSON.stringify({ noop: true, reason: "wave 1 ok" }),
            };
          }
          throw new Error("simulated wave 2 failure");
        },
      },
    );
    assert.equal(partialRes.status, "failed");
    assert.deepEqual(seenWave1, [0, 1, 2, 3, 4, 5]);
    const remainingAfterWave1 = listPendingBatchesSync(paths, project.key);
    assert.equal(remainingAfterWave1.length, 1, "oversized batch must remain on disk holding unextracted tail");
    assert.deepEqual(
      remainingAfterWave1[0].turns.map((t) => t.stepIndex),
      [6, 7, 8, 9],
      "tail turns 6..9 must be preserved intact after wave 1",
    );

    // Sub-case 2: Next drain-pending picks up and extracts the remaining tail turns 6..9, then deletes the batch
    const seenWave2 = [];
    const finalRes = await processWorkerPayload(
      { mode: "drain-pending", cwd: repoDir },
      {
        config,
        paths,
        env,
        runModel: async ({ prompt }) => {
          const markers = [...prompt.matchAll(/TURN_MARKER_(\d+)/g)].map((m) => Number(m[1]));
          seenWave2.push(...markers);
          return {
            backend: "conversation-api",
            output: JSON.stringify({ noop: true, reason: "wave 2 ok" }),
          };
        },
      },
    );
    assert.equal(finalRes.status, "completed");
    assert.equal(finalRes.batchesDrained, 1);
    assert.equal(finalRes.turnsProcessed, 4);
    assert.deepEqual(seenWave2, [6, 7, 8, 9]);
    assert.equal(listPendingBatchesSync(paths, project.key).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isAbortError only treats active shutdown signals as aborts; non-shutdown AbortError fails normally instead of requeueing forever", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-nonshutdown-abort-"));
  try {
    const dataDir = join(root, "data");
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    mkdirSync(paths.jobsDir, { recursive: true });

    const strayAbort = new Error("response body read timed out");
    strayAbort.name = "AbortError";

    const activeCtrl = new AbortController();
    assert.equal(isAbortError(strayAbort, activeCtrl.signal), false, "stray AbortError must not mimic shutdown");
    assert.equal(isAbortError(strayAbort, null), false, "no shutdown signal means never a shutdown abort");
    activeCtrl.abort();
    assert.equal(isAbortError(new Error("anything"), activeCtrl.signal), true);

    enqueueSidecarJob(paths, { conversationId: "body-timeout-conv" });
    const nonAbortedCtrl = new AbortController();
    const res = await drainSidecarJobsOnce({
      paths,
      env,
      signal: nonAbortedCtrl.signal,
      processPayload: async () => {
        throw strayAbort;
      },
    });
    assert.equal(res.failed, 1, "non-shutdown AbortError must be counted as failure");
    assert.deepEqual(readdirSync(paths.jobsDir), [], "non-shutdown AbortError must not requeue the job forever");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
