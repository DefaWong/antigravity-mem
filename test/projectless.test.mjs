import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getPaths, loadConfig } from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { handleRpcMessage } from "../src/mcp-server.mjs";
import { USER_SCOPE_KEY, isExcludedWorkspace, isNonProjectDir, resolveProject } from "../src/project.mjs";
import { parseJsonResponse } from "../src/prompts.mjs";
import {
  applyMemoryPatch,
  listPendingBatchesSync,
  recordBackgroundSaveNotice,
  savePendingExtract,
  saveProjectMeta,
} from "../src/store.mjs";
import { cursorPathFor, isExplicitRememberText, processWorkerPayload } from "../src/worker.mjs";

const step = (index, fields) => {
  const defaultSource =
    fields.type === "USER_INPUT"
      ? "USER_EXPLICIT"
      : fields.type === "PLANNER_RESPONSE"
        ? "MODEL"
        : "SYSTEM";
  return `${JSON.stringify({ step_index: index, status: "DONE", source: defaultSource, ...fields })}\n`;
};

test("resolveProject returns null when cwd and workspacePaths are absent (never falls back to process.cwd())", async () => {
  assert.equal(resolveProject(), null);
  assert.equal(resolveProject("", []), null);
  assert.equal(resolveProject("   ", ["", "  "]), null);
  assert.equal(isExcludedWorkspace(null, [process.cwd()]), false);

  const dir = mkdtempSync(join(tmpdir(), "antigravity-mem-ws-"));
  try {
    const resolved = resolveProject("", ["  ", dir]);
    assert.ok(resolved);
    assert.ok(resolved.key.startsWith("antigravity-mem-ws-"));

    // Home root, system temp root, filesystem root, and Antigravity's own ~/.gemini/antigravity* dirs downgrade to projectless.
    assert.equal(resolveProject(homedir()), null);
    assert.equal(resolveProject(tmpdir()), null);
    if (process.platform !== "win32") {
      assert.equal(resolveProject("/"), null);
      assert.equal(resolveProject("/tmp"), null);
    }
    assert.equal(resolveProject(join(homedir(), ".gemini", "antigravity")), null);
    assert.equal(resolveProject(join(homedir(), ".gemini", "antigravity", "scratch")), null);
    assert.equal(resolveProject(join(homedir(), ".gemini", "antigravity", "brain", "conv-1", "scratch")), null);
    assert.equal(resolveProject(join(homedir(), ".gemini", "antigravity-cli")), null);
    assert.equal(resolveProject(join(homedir(), ".gemini", "antigravity-ide")), null);
    assert.equal(isNonProjectDir(dir), false, "dedicated temp subdirectory remains a valid workspace");

    // If cwd is a non-project dir (e.g. home root) but workspacePaths carries a real workspace, pick the real workspace.
    const fromFallback = resolveProject(homedir(), [dir]);
    assert.ok(fromFallback);
    assert.equal(fromFallback.key, resolved.key);

    // On macOS, uppercase/mixed-case aliases of non-project dirs still resolve as non-project.
    if (process.platform === "darwin") {
      assert.equal(resolveProject(homedir().toUpperCase()), null);
      assert.equal(resolveProject(join(homedir(), ".gemini", "antigravity").toUpperCase()), null);
    }

    // excludePaths still completely ignores sessions even when cwd would otherwise downgrade to projectless.
    const appDir = join(homedir(), ".gemini", "antigravity");
    const scratchDir = join(appDir, "scratch");
    assert.equal(resolveProject(scratchDir), null);
    assert.equal(isExcludedWorkspace(null, [appDir], { cwd: scratchDir }), true);
    assert.equal(isExcludedWorkspace(null, [appDir], { cwd: "" }), false);

    // End-to-end hook check: SessionStart and Stop return {} when cwd is both non-project and in excludePaths.
    const exDataDir = join(dir, "ex-data");
    mkdirSync(exDataDir, { recursive: true });
    writeFileSync(join(exDataDir, "USER.md"), "# User\n- DO_NOT_INJECT_EXCLUDED\n");
    writeFileSync(join(exDataDir, "config.json"), JSON.stringify({ excludePaths: [appDir] }));
    const exEnv = { ANTIGRAVITY_MEM_DATA_DIR: exDataDir };
    const exStart = await handleHookEvent(
      "session-start",
      { conversationId: "ex-nonproj-1", cwd: scratchDir, workspacePaths: [] },
      { env: exEnv },
    );
    assert.deepEqual(exStart, {}, "excluded non-project cwd must not inject USER.md");
    const exWrite = await handleRpcMessage(
      {
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "memory_write", arguments: { scope: "user", content: "- blocked", cwd: scratchDir } },
      },
      { env: exEnv },
    );
    assert.equal(exWrite.result.isError, true);
    assert.match(exWrite.result.content[0].text, /excludePaths/);

    // CLI status, inspect, and dream handle non-project directories (null project) cleanly without crashing.
    const cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.mjs");
    const cliDataDir = join(dir, "cli-data");
    const cliEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      ANTIGRAVITY_MEM_DATA_DIR: cliDataDir,
    };
    const statusOut = JSON.parse(
      execFileSync(process.execPath, [cliPath, "status", "--cwd", homedir()], { env: cliEnv, encoding: "utf8" }),
    );
    assert.equal(statusOut.project, null);
    assert.equal(statusOut.userLines, 0);

    const inspectOut = execFileSync(process.execPath, [cliPath, "inspect", "--cwd", tmpdir()], {
      env: cliEnv,
      encoding: "utf8",
    });
    assert.match(inspectOut, /projectless directory/);

    const dreamOut = JSON.parse(
      execFileSync(process.execPath, [cliPath, "dream", "--cwd", homedir()], { env: cliEnv, encoding: "utf8" }),
    );
    assert.equal(dreamOut.status, "skipped");
    assert.equal(dreamOut.reason, "no_project_workspace");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("projectless SessionStart and PreInvocation inject USER.md only and never leak process.cwd() project memory", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-mem-pl-inj-"));
  try {
    const dataDir = join(root, "data");
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);

    // Seed memory for process.cwd() (simulating a symlinked plugin directory) PLUS Dream-ready metadata.
    const pluginDirProject = resolveProject(process.cwd());
    assert.ok(pluginDirProject);
    await applyMemoryPatch(paths, pluginDirProject, {
      user_md: "# User Memory\n- Prefer concise direct answers.",
      memory_md: "# Plugin Repo Memory\n- INTERNAL_PLUGIN_FACT_DO_NOT_LEAK",
      topics: [
        {
          file: "deploy-quirks.md",
          action: "write",
          description: "Harbor deployment quirks and release flags",
          content: "# Deploy Quirks\n- PLUGIN_TOPIC_SECRET_DO_NOT_RECALL via harbor deploy.",
        },
      ],
    });
    await saveProjectMeta(paths, pluginDirProject, {
      sessionsSinceDream: 10,
      countedSessions: ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"],
      lastDreamAt: 0,
    });

    // 1. Projectless SessionStart injects USER.md only, with <antigravity-mem scope="user">, and dispatches no Dream.
    const spawned = [];
    const startOut = await handleHookEvent(
      "session-start",
      { conversationId: "pl-conv-1", workspacePaths: [] },
      {
        env,
        detectBackend: () => "sidecar",
        spawnWorker: (_p, payload) => spawned.push(payload),
      },
    );
    const injected = startOut.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(injected, /<antigravity-mem scope="user">/);
    assert.match(injected, /Prefer concise direct answers/);
    assert.doesNotMatch(injected, /INTERNAL_PLUGIN_FACT_DO_NOT_LEAK/);
    assert.doesNotMatch(injected, /deploy-quirks\.md/);
    assert.doesNotMatch(injected, /Auto Dream Ready/);
    assert.equal(spawned.length, 0, "projectless SessionStart must not dispatch project Auto Dream");

    // 2. Projectless PreInvocation skips topic recall even when user prompt matches pluginDirProject topic terms.
    const transcript = join(root, "pl-conv-1.jsonl");
    writeFileSync(
      transcript,
      step(0, { type: "USER_INPUT", content: "Explain harbor deployment quirks and release flags" }),
    );
    const preOut = await handleHookEvent(
      "pre-invocation",
      { conversationId: "pl-conv-1", transcriptPath: transcript, workspacePaths: [], invocationNum: 0 },
      { env },
    );
    assert.deepEqual(preOut, {}, "projectless PreInvocation must not recall project topics");

    // 3. After compaction CHECKPOINT, PreInvocation re-injects USER.md only (no project memory leak).
    writeFileSync(
      transcript,
      [
        step(0, { type: "USER_INPUT", content: "Explain harbor deployment quirks" }),
        step(1, { type: "CHECKPOINT", content: "compacted" }),
        step(2, { type: "USER_INPUT", content: "Continue" }),
      ].join(""),
    );
    const compactOut = await handleHookEvent(
      "pre-invocation",
      { conversationId: "pl-conv-1", transcriptPath: transcript, workspacePaths: [], invocationNum: 0 },
      { env },
    );
    const reInjected = compactOut.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(reInjected, /<antigravity-mem scope="user">/);
    assert.match(reInjected, /Prefer concise direct answers/);
    assert.doesNotMatch(reInjected, /INTERNAL_PLUGIN_FACT_DO_NOT_LEAK/);

    // 4. Optional background save notices still work in user-only scope when notifyBackgroundSaves: true.
    writeFileSync(paths.configFile, JSON.stringify({ notifyBackgroundSaves: true }));
    await recordBackgroundSaveNotice(paths, null, {
      kind: "extract",
      reason: "Saved user preference",
      applied: { userUpdated: true, memoryUpdated: false, topicsWritten: [], topicsDeleted: [] },
    });
    writeFileSync(
      transcript,
      [
        step(0, { type: "USER_INPUT", content: "Explain harbor deployment quirks" }),
        step(1, { type: "CHECKPOINT", content: "compacted" }),
        step(2, { type: "USER_INPUT", content: "Continue" }),
        step(3, { type: "USER_INPUT", content: "Next question" }),
      ].join(""),
    );
    const noticeOut = await handleHookEvent(
      "pre-invocation",
      { conversationId: "pl-conv-1", transcriptPath: transcript, workspacePaths: [], invocationNum: 0 },
      { env },
    );
    const noticeText = noticeOut.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(noticeText, /<antigravity-mem kind="notice" scope="user">/);
    assert.match(noticeText, /updated your global user memory/);
    assert.match(noticeText, /`USER\.md`/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("projectless Stop skips routine turns but preserves explicit remember extraction strictly into USER.md", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-mem-pl-stop-"));
  try {
    const dataDir = join(root, "data");
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const transcript = join(root, "pl-stop.jsonl");

    // 1. Heavy routine projectless conversation (5 user turns + 15 steps, well above batchTurns & deepWorkSteps)
    //    must NOT trigger extraction, accumulate pendingTurns, or create any project directory.
    const routineSteps = [];
    let idx = 0;
    for (let i = 0; i < 5; i += 1) {
      routineSteps.push(step(idx++, { type: "USER_INPUT", content: `General question #${i}: explain HTTP caching headers in detail.` }));
      routineSteps.push(step(idx++, { type: "GENERIC", content: "tool output" }));
      routineSteps.push(step(idx++, { type: "PLANNER_RESPONSE", content: `Detailed explanation #${i} about Cache-Control and ETag.` }));
    }
    writeFileSync(transcript, routineSteps.join(""));

    const spawned = [];
    await handleHookEvent(
      "stop",
      {
        conversationId: "pl-conv-stop",
        transcriptPath: transcript,
        cwd: "",
        workspacePaths: [],
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      },
      {
        env,
        detectBackend: () => "sidecar",
        spawnWorker: (_p, payload) => spawned.push(payload),
      },
    );

    assert.equal(spawned.length, 0, "routine projectless turns must never dispatch extraction");
    assert.equal(listPendingBatchesSync(paths, USER_SCOPE_KEY).length, 0);
    assert.equal(existsSync(paths.projectsDir), false, "routine projectless turns must never create projects/");
    const cursorAfterRoutine = JSON.parse(readFileSync(cursorPathFor(paths, "pl-conv-stop"), "utf8"));
    assert.equal(cursorAfterRoutine.projectKey, null);
    assert.equal(cursorAfterRoutine.scope, "user");
    assert.deepEqual(cursorAfterRoutine.pendingTurns, []);
    assert.equal(cursorAfterRoutine.lastStep, idx - 1);

    // 2. Explicit remember turn triggers user-only background extraction.
    routineSteps.push(
      step(idx++, {
        type: "USER_INPUT",
        content: "记住：以后写技术方案先给 TL;DR 结论，再展开细节。",
      }),
    );
    routineSteps.push(
      step(idx++, {
        type: "PLANNER_RESPONSE",
        content: "好的，以后写技术方案我会先给 TL;DR 结论再展开细节。",
      }),
    );
    writeFileSync(transcript, routineSteps.join(""));

    await handleHookEvent(
      "stop",
      {
        conversationId: "pl-conv-stop",
        transcriptPath: transcript,
        cwd: "",
        workspacePaths: [],
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      },
      {
        env,
        detectBackend: () => "sidecar",
        spawnWorker: (_p, payload) => spawned.push(payload),
      },
    );

    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cwd, "");
    assert.deepEqual(spawned[0].workspacePaths, []);
    assert.equal(spawned[0].userOnly, true);

    // 3. Worker runs with user-only prompt, strips hallucinated project fields, writes ONLY USER.md, never creates projects/.
    let capturedPrompt = "";
    const outcome = await processWorkerPayload(spawned[0], {
      config,
      paths,
      env,
      runModel: async ({ prompt }) => {
        capturedPrompt = prompt;
        return {
          backend: "conversation-api",
          output: JSON.stringify({
            noop: false,
            reason: "Saved standing response structure preference",
            user_append: "- 写技术方案时优先给 TL;DR 结论，再展开细节。",
            memory_append: "- HALLUCINATED_PROJECT_NOTE_MUST_BE_DROPPED",
            topics: [
              {
                file: "hallucinated.md",
                action: "write",
                description: "Should never be written",
                content: "SHOULD NOT EXIST",
              },
            ],
          }),
        };
      },
    });

    assert.equal(outcome.status, "completed");
    assert.equal(outcome.shouldCheckDream, false);
    assert.match(capturedPrompt, /projectless \(workspace-free\) conversation/i);
    assert.doesNotMatch(capturedPrompt, /=== CURRENT MEMORY\.md ===/);
    assert.equal(existsSync(paths.userFile), true);
    assert.match(readFileSync(paths.userFile, "utf8"), /TL;DR/);
    assert.equal(existsSync(paths.projectsDir), false, "user-only extraction must never touch projects/");

    // 4. Direct MCP memory_write(scope="user") in a projectless explicit-remember turn suppresses redundant extraction.
    routineSteps.push(step(idx++, { type: "USER_INPUT", content: "记住：以后代码注释保持简洁。" }));
    routineSteps.push(
      step(idx++, {
        type: "PLANNER_RESPONSE",
        content: "已写入全局偏好。",
        tool_calls: [{ name: "mcp_antigravity-mem_memory_memory_write", arguments: { scope: "user" } }],
      }),
    );
    routineSteps.push(
      step(idx++, {
        type: "GENERIC",
        content: JSON.stringify({ ok: true, scope: "user", mode: "append", clearedPending: false }),
      }),
    );
    writeFileSync(transcript, routineSteps.join(""));

    const spawnedAfterMcp = [];
    await handleHookEvent(
      "stop",
      {
        conversationId: "pl-conv-stop",
        transcriptPath: transcript,
        workspacePaths: [],
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      },
      {
        env,
        detectBackend: () => "sidecar",
        spawnWorker: (_p, payload) => spawnedAfterMcp.push(payload),
      },
    );
    assert.equal(spawnedAfterMcp.length, 0, "direct MCP user write in projectless turn must skip redundant worker");

    // 5. Failed retry preservation: if an earlier explicit-remember turn stays in cursor.pendingTurns,
    //    a subsequent ordinary turn retries ONLY the prior remember turn without polluting it with the ordinary turn.
    const retryTranscript = join(root, "pl-retry.jsonl");
    writeFileSync(
      retryTranscript,
      [
        step(0, { type: "USER_INPUT", content: "Remember this: always format dates as ISO-8601." }),
        step(1, { type: "PLANNER_RESPONSE", content: "Got it, ISO-8601 dates." }),
      ].join(""),
    );
    const retryDispatches = [];
    await handleHookEvent(
      "stop",
      {
        conversationId: "pl-conv-retry",
        transcriptPath: retryTranscript,
        workspacePaths: [],
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      },
      {
        env,
        detectBackend: () => "sidecar",
        spawnWorker: (_p, payload) => retryDispatches.push(payload),
      },
    );
    assert.equal(retryDispatches.length, 1);

    // Simulate worker transient failure leaving turn 0-1 in cursor.pendingTurns, then an ordinary turn arrives.
    writeFileSync(
      retryTranscript,
      [
        step(0, { type: "USER_INPUT", content: "Remember this: always format dates as ISO-8601." }),
        step(1, { type: "PLANNER_RESPONSE", content: "Got it, ISO-8601 dates." }),
        step(2, { type: "USER_INPUT", content: "UNRELATED_ORDINARY_CHAT_ABOUT_WEATHER" }),
        step(3, { type: "PLANNER_RESPONSE", content: "It looks sunny today." }),
      ].join(""),
    );
    await handleHookEvent(
      "stop",
      {
        conversationId: "pl-conv-retry",
        transcriptPath: retryTranscript,
        workspacePaths: [],
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      },
      {
        env,
        detectBackend: () => "sidecar",
        spawnWorker: (_p, payload) => retryDispatches.push(payload),
      },
    );
    assert.equal(retryDispatches.length, 2);
    const retryCursor = JSON.parse(readFileSync(cursorPathFor(paths, "pl-conv-retry"), "utf8"));
    assert.ok(retryCursor.pendingTurns.some((t) => /ISO-8601/.test(t.content)));
    assert.ok(
      !retryCursor.pendingTurns.some((t) => /UNRELATED_ORDINARY_CHAT_ABOUT_WEATHER/.test(t.content)),
      "ordinary projectless turn must not pollute pending explicit-remember retry turns",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("projectless offline pending queue drains cleanly into USER.md and MCP guards reject project ops without cwd", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-mem-pl-mcp-"));
  try {
    const dataDir = join(root, "data");
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);

    // Seed a real project memory for process.cwd() to prove projectless MCP calls never fall back to it.
    const cwdProject = resolveProject(process.cwd());
    await applyMemoryPatch(paths, cwdProject, {
      user_md: "# User Memory\n- Existing global preference.",
      memory_md: "# CWD Project\n- CWD_PROJECT_ONLY_TOKEN",
    });

    // 1. Offline explicit-remember Stop queues into `.state/pending/_user/` (not projects/).
    const transcript = join(root, "pl-offline.jsonl");
    writeFileSync(
      transcript,
      [
        step(0, { type: "USER_INPUT", content: "Don't forget: I prefer dark-mode terminal themes." }),
        step(1, { type: "PLANNER_RESPONSE", content: "Noted!" }),
      ].join(""),
    );
    await handleHookEvent(
      "stop",
      {
        conversationId: "pl-offline-1",
        transcriptPath: transcript,
        workspacePaths: [],
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      },
      { env, detectBackend: () => null },
    );

    const userBatches = listPendingBatchesSync(paths, USER_SCOPE_KEY);
    assert.equal(userBatches.length, 1);
    assert.equal(userBatches[0].projectKey, null);
    assert.equal(userBatches[0].scope, "user");

    // 2. Offline SessionStart surfaces user-only pending backlog hint (no project memory leak).
    const offlineStart = await handleHookEvent(
      "session-start",
      { conversationId: "pl-offline-2", workspacePaths: [] },
      { env, detectBackend: () => null },
    );
    const offlineText = offlineStart.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(offlineText, /<antigravity-mem scope="user">/);
    assert.match(offlineText, /Global User Memory has 1 queued pending batch/);
    assert.doesNotMatch(offlineText, /CWD_PROJECT_ONLY_TOKEN/);

    // 3. Online SessionStart dispatches user-only drain-pending job and digests into USER.md.
    const drainJobs = [];
    await handleHookEvent(
      "session-start",
      { conversationId: "pl-online-1", workspacePaths: [] },
      {
        env,
        detectBackend: () => "sidecar",
        spawnWorker: (_p, payload) => drainJobs.push(payload),
      },
    );
    assert.equal(drainJobs.length, 1);
    assert.equal(drainJobs[0].mode, "drain-pending");
    assert.equal(drainJobs[0].userOnly, true);
    assert.equal(drainJobs[0].cwd, "");

    const drainRes = await processWorkerPayload(drainJobs[0], {
      config,
      paths,
      env,
      runModel: async () => ({
        backend: "conversation-api",
        output: JSON.stringify({
          noop: false,
          reason: "Saved terminal theme preference",
          user_append: "- Prefers dark-mode terminal themes.",
        }),
      }),
    });
    assert.equal(drainRes.status, "completed");
    assert.equal(drainRes.shouldCheckDream, false);
    assert.equal(listPendingBatchesSync(paths, USER_SCOPE_KEY).length, 0);
    assert.match(readFileSync(paths.userFile, "utf8"), /dark-mode terminal themes/);

    // 4. MCP tools called WITHOUT cwd operate in projectless user-only mode and block project/topic/dream ops.
    const callRaw = (name, args) =>
      handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { env });
    const callOk = async (name, args) => {
      const res = await callRaw(name, args);
      assert.ok(!res.result.isError, res.result.content?.[0]?.text);
      return JSON.parse(res.result.content[0].text);
    };

    // Seed another _user pending batch to verify MCP pending inspect/clear without cwd.
    const pendingUserBatch = await savePendingExtract(paths, null, {
      conversationId: "pl-mcp-pending",
      trigger: "explicit_remember_intent",
      turns: [{ role: "user", stepIndex: 0, content: "Remember: prefer 2-space indentation." }],
    });

    const status = await callOk("memory_status", {});
    assert.equal(status.project, null, "memory_status without cwd must report project: null");
    assert.equal(status.userPendingBatchesCount, 1);
    assert.ok(status.userLines >= 2);

    const userRead = await callOk("memory_read", { scope: "user" });
    assert.match(userRead.content, /dark-mode terminal themes/);

    const pendingRead = await callOk("memory_read", { scope: "pending" });
    assert.equal(pendingRead.projectKey, null);
    assert.equal(pendingRead.userOnly, true);
    assert.deepEqual(pendingRead.batchIds, [pendingUserBatch.batchId]);

    // Search without cwd searches USER.md only (must NOT leak CWD_PROJECT_ONLY_TOKEN unless includeAllProjects=true).
    const searchLocal = await callOk("memory_search", { query: "CWD_PROJECT_ONLY_TOKEN" });
    assert.equal(searchLocal.projectKey, null);
    assert.equal(searchLocal.count, 0);
    const searchAll = await callOk("memory_search", { query: "CWD_PROJECT_ONLY_TOKEN", includeAllProjects: true });
    assert.equal(searchAll.count, 1);

    // User write + clearPending works without cwd.
    const userWrite = await callOk("memory_write", {
      scope: "user",
      mode: "append",
      content: "- Prefer 2-space indentation.",
      clearPending: true,
      batchId: pendingUserBatch.batchId,
    });
    assert.equal(userWrite.clearedPending, true);
    assert.equal((await callOk("memory_read", { scope: "pending" })).hasPending, false);

    // User delete works without cwd.
    const userDel = await callOk("memory_delete", { scope: "user", matchText: "2-space indentation" });
    assert.equal(userDel.removed, 1);

    // Project / topic / dream operations without cwd MUST fail cleanly with isError: true.
    for (const [tool, args] of [
      ["memory_read", { scope: "project" }],
      ["memory_read", { scope: "topic", topic: "notes.md" }],
      ["memory_write", { scope: "project", content: "nope" }],
      ["memory_write", { scope: "topic", topic: "notes.md", content: "nope" }],
      ["memory_delete", { scope: "project", matchText: "nope" }],
      ["memory_delete", { scope: "topic", topic: "notes.md" }],
      ["memory_dream_snapshot", {}],
    ]) {
      const res = await callRaw(tool, args);
      assert.equal(res.result.isError, true, `${tool}(${JSON.stringify(args)}) must fail without cwd`);
      assert.match(res.result.content[0].text, /requires a workspace `cwd`/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("defense-in-depth: parseJsonResponse(userOnly) and applyMemoryPatch(null) strip all project writes", async () => {
  const onlyProject = parseJsonResponse(
    JSON.stringify({
      noop: false,
      reason: "Tried to write project memory",
      memory_md: "# Should be ignored",
      memory_append: "- Also ignored",
      topics: [{ file: "foo.md", action: "write", content: "ignored" }],
    }),
    { additiveOnly: true, userOnly: true },
  );
  assert.equal(onlyProject.noop, true);
  assert.equal(onlyProject.ignoredProjectScope, true);
  assert.equal(onlyProject.memory_md, null);
  assert.equal(onlyProject.memory_append, null);
  assert.deepEqual(onlyProject.topics, []);

  const root = mkdtempSync(join(tmpdir(), "antigravity-mem-pl-patch-"));
  try {
    const paths = getPaths(join(root, "data"));
    const applied = await applyMemoryPatch(paths, null, {
      user_append: "- Safe user fact",
      memory_md: "# Forbidden",
      memory_append: "- Forbidden",
      topics: [{ file: "bad.md", action: "write", content: "Forbidden" }],
    });
    assert.equal(applied.userUpdated, true);
    assert.equal(applied.memoryUpdated, false);
    assert.deepEqual(applied.topicsWritten, []);
    assert.equal(existsSync(paths.projectsDir), false);
    assert.match(readFileSync(paths.userFile, "utf8"), /Safe user fact/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit remember intent distinguishes imperative save requests from questions and code fences", () => {
  // Positives: imperative/polite English & Chinese save requests
  for (const text of [
    "Remember: I prefer brief answers.",
    "Remember, always run pnpm test.",
    "Remember that for next time.",
    "Remember this: always format dates as ISO-8601.",
    "Please remember to reply concisely.",
    "Can you remember that I prefer concise replies?",
    "Document deploy basics, and remember I prefer concise answers.",
    "Don't forget: I use dark mode.",
    "Save this to memory.",
    "From now on, prefer bullet lists.",
    "记住：以后回答先给结论。",
    "帮我记一下刚才说的偏好",
    "帮我记住我喜欢简洁回复好吗？",
  ]) {
    assert.equal(isExplicitRememberText(text), true, `expected explicit remember match for: ${text}`);
  }

  // Negatives: ordinary questions, recall queries, mid-sentence prose, and fenced code comments
  for (const text of [
    "What is the best way to remember this formula?",
    "How can I remember this shortcut?",
    "Do you remember what we discussed yesterday?",
    "Can you remember what we discussed yesterday?",
    "I can't remember that flag.",
    "You should never use var here.",
    "怎么记住这个英语单词？",
    "如何快速记住这些公式？",
    "你记得我昨天说的话吗？",
    "你还记住上周那个问题吗？",
    "Check this code:\n```js\n// Remember: do not mutate state\n```",
  ]) {
    assert.equal(isExplicitRememberText(text), false, `expected NO remember match for: ${text}`);
  }
});

test("back-referencing projectless remember request backfills immediately preceding turn on demand without accumulating routine turns", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-mem-pl-backref-"));
  try {
    const dataDir = join(root, "data");
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config, paths } = loadConfig(env);
    const transcript = join(root, "pl-backref.jsonl");

    // Turn 1: user states a preference WITHOUT an explicit remember cue (plus a secret to ensure redaction).
    const steps = [
      step(0, {
        type: "USER_INPUT",
        content: "In Go I prefer slog and fmt.Errorf %w (ignore token sk-proj-1234567890abcdefghijklmnop).",
      }),
      step(1, { type: "PLANNER_RESPONSE", content: "Makes sense, slog with %w is clean." }),
    ];
    writeFileSync(transcript, steps.join(""));

    const spawned = [];
    await handleHookEvent(
      "stop",
      {
        conversationId: "pl-backref-1",
        transcriptPath: transcript,
        workspacePaths: [],
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      },
      { env, detectBackend: () => "sidecar", spawnWorker: (_p, p) => spawned.push(p) },
    );
    assert.equal(spawned.length, 0);
    const cursor1 = JSON.parse(readFileSync(cursorPathFor(paths, "pl-backref-1"), "utf8"));
    assert.deepEqual(cursor1.pendingTurns, [], "routine turn 1 must not accumulate");

    // Turn 2: user references Turn 1 ("Remember that for next time.") and assistant gives a short ack without repeating it.
    steps.push(
      step(2, { type: "USER_INPUT", content: "Remember that for next time." }),
      step(3, { type: "PLANNER_RESPONSE", content: "Got it, noted!" }),
    );
    writeFileSync(transcript, steps.join(""));

    await handleHookEvent(
      "stop",
      {
        conversationId: "pl-backref-1",
        transcriptPath: transcript,
        workspacePaths: [],
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      },
      { env, detectBackend: () => "sidecar", spawnWorker: (_p, p) => spawned.push(p) },
    );
    assert.equal(spawned.length, 1);

    let capturedPrompt = "";
    const res = await processWorkerPayload(spawned[0], {
      config,
      paths,
      env,
      runModel: async ({ prompt }) => {
        capturedPrompt = prompt;
        return {
          backend: "conversation-api",
          output: JSON.stringify({
            noop: false,
            reason: "Saved Go logging and error-wrapping preference",
            user_append: "- In Go, prefer `slog` and `fmt.Errorf` with `%w`.",
          }),
        };
      },
    });
    assert.equal(res.status, "completed");
    assert.match(capturedPrompt, /slog and fmt\.Errorf %w/, "preceding turn context must be included in extraction prompt");
    assert.doesNotMatch(capturedPrompt, /sk-proj-/, "backfilled preceding turn must be secret-redacted");
    assert.match(readFileSync(paths.userFile, "utf8"), /slog/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace SessionStart drains offline global _user backlog when Sidecar recovers, and multi-batch global pending preserves null projectKey & user scope", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-mem-pl-drain-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "normal-workspace");
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);

    // Queue TWO offline global user-only pending batches.
    await savePendingExtract(paths, null, {
      conversationId: "pl-off-1",
      trigger: "explicit_remember_intent",
      turns: [{ role: "user", stepIndex: 0, content: "Remember: prefer concise replies." }],
    });
    await savePendingExtract(paths, null, {
      conversationId: "pl-off-2",
      trigger: "explicit_remember_intent",
      turns: [{ role: "user", stepIndex: 0, content: "Remember: use ISO dates." }],
    });

    // Multi-batch MCP memory_read(scope="pending") without cwd must preserve projectKey: null and scope: "user" (never "_user").
    const pendingRes = await handleRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_read", arguments: { scope: "pending" } } },
      { env },
    );
    assert.ok(!pendingRes.result.isError);
    const parsedPending = JSON.parse(pendingRes.result.content[0].text);
    assert.equal(parsedPending.projectKey, null);
    assert.equal(parsedPending.userOnly, true);
    assert.equal(parsedPending.batchCount, 2);
    assert.equal(parsedPending.pending.projectKey, null, "merged global pending must not leak internal _user key");
    assert.equal(parsedPending.pending.scope, "user", "merged global pending must preserve scope: user");

    // When Sidecar recovers and user opens a NORMAL workspace session, SessionStart still dispatches global _user drain!
    const dispatched = [];
    await handleHookEvent(
      "session-start",
      { conversationId: "ws-conv-1", cwd: repoDir, workspacePaths: [repoDir] },
      {
        env,
        detectBackend: () => "sidecar",
        spawnWorker: (_p, payload) => dispatched.push(payload),
      },
    );
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].mode, "drain-pending");
    assert.equal(dispatched[0].userOnly, true);
    assert.equal(dispatched[0].cwd, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
