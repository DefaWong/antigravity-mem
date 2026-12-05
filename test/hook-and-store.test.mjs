import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getPaths } from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { INTERNAL_SENTINEL, registerInternalSession } from "../src/internal-guard.mjs";
import { handleRpcMessage } from "../src/mcp-server.mjs";
import { resolveProject } from "../src/project.mjs";
import {
  applyMemoryPatch,
  clearPendingExtract,
  getProjectPaths,
  listPendingBatchesSync,
  prunePendingBatches,
  readJsonSync,
  recordMcpWriteActivity,
  sanitizeTopicFilename,
  savePendingExtract,
  saveProjectMeta,
} from "../src/store.mjs";
import { cursorPathFor, processStopJob } from "../src/worker.mjs";

const step = (index, fields) => `${JSON.stringify({ step_index: index, status: "DONE", ...fields })}\n`;

test("sanitizeTopicFilename blocks traversal and reserved filenames", () => {
  assert.equal(sanitizeTopicFilename("Debugging Notes"), "debugging-notes.md");
  assert.equal(sanitizeTopicFilename("../user.md"), null);
  assert.equal(sanitizeTopicFilename("MEMORY.md"), null);
  assert.equal(sanitizeTopicFilename(".."), null);
  assert.equal(sanitizeTopicFilename("api_conventions.md"), "api_conventions.md");
});

test("resolveProject shares key across subdirectories and git worktrees (with or without origin)", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-auto-mem-git-"));
  try {
    const repo = join(dir, "my-app");
    const sub = join(repo, "packages", "web");
    const wt = join(dir, "my-app-feature-wt");
    const wtGitDir = join(repo, ".git", "worktrees", "my-app-feature-wt");
    mkdirSync(wtGitDir, { recursive: true });
    mkdirSync(sub, { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:org/my-app.git\n');
    writeFileSync(join(wt, ".git"), `gitdir: ${wtGitDir}\n`);
    writeFileSync(join(wtGitDir, "commondir"), "../..\n");

    const rootProj = resolveProject(repo);
    const subProj = resolveProject(sub);
    const wtProj = resolveProject(wt);
    assert.equal(rootProj.key, subProj.key);
    assert.equal(rootProj.key, wtProj.key);
    assert.equal(rootProj.gitOrigin, "github.com/org/my-app");

    const localRepo = join(dir, "local-only");
    const localWt = join(dir, "wt-different-name");
    const localWtGitDir = join(localRepo, ".git", "worktrees", "wt-different-name");
    mkdirSync(localWtGitDir, { recursive: true });
    mkdirSync(localWt, { recursive: true });
    writeFileSync(join(localRepo, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
    writeFileSync(join(localWt, ".git"), `gitdir: ${localWtGitDir}\n`);
    writeFileSync(join(localWtGitDir, "commondir"), "../..\n");

    assert.equal(resolveProject(localRepo).key, resolveProject(localWt).key);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveProject reuses existing project directory by sharedRoot/repoRoot across git origin additions, SSH alias changes, and remote renames", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-reuse-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "demo-service");
    const wtDir = join(root, "demo-service-wt");
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    mkdirSync(repoDir, { recursive: true });

    // 1. Start as a plain local directory (no .git / no origin) and persist memory + .project.json via MCP.
    const initialProj = resolveProject(repoDir, [], { projectsDir: paths.projectsDir });
    const writeRes = await handleRpcMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_write",
          arguments: { scope: "project", content: "# Demo Service\n- Keep original memory intact.", cwd: repoDir },
        },
      },
      { env },
    );
    assert.ok(!writeRes.result.isError);
    assert.equal(readdirSync(paths.projectsDir).length, 1);

    // 2. Later run `git init` + `git remote add origin` -> raw key changes, but fallback reuses original folder!
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    writeFileSync(join(repoDir, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:acme/demo-service.git\n');
    const rawAfterOrigin = resolveProject(repoDir);
    assert.notEqual(rawAfterOrigin.key, initialProj.key);

    const reusedAfterOrigin = resolveProject(repoDir, [], { projectsDir: paths.projectsDir });
    assert.equal(reusedAfterOrigin.key, initialProj.key);
    assert.equal(reusedAfterOrigin.gitOrigin, "github.com/acme/demo-service");

    // SessionStart and MCP memory_read both hit the reused directory transparently.
    const startOut = await handleHookEvent("session-start", { conversationId: "c-reuse", cwd: repoDir }, { env });
    assert.match(startOut.injectSteps?.[0]?.systemMessage?.systemMessage || "", /Keep original memory intact/);

    const readRes = await handleRpcMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_read", arguments: { scope: "project", cwd: repoDir } } },
      { env },
    );
    assert.equal(JSON.parse(readRes.result.content[0].text).projectKey, initialProj.key);

    // 3. Switch origin to a custom SSH alias AND rename the remote repo -> still reuses the same directory,
    //    and a linked git worktree resolves to the exact same reused key via sharedRoot!
    writeFileSync(join(repoDir, ".git", "config"), '[remote "origin"]\n\turl = git@acme-alias:acme/demo-service-v2.git\n');
    const wtGitDir = join(repoDir, ".git", "worktrees", "demo-service-wt");
    mkdirSync(wtGitDir, { recursive: true });
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);
    writeFileSync(join(wtGitDir, "commondir"), "../..\n");

    const reusedAfterAlias = resolveProject(repoDir, [], { projectsDir: paths.projectsDir });
    const reusedFromWt = resolveProject(wtDir, [], { projectsDir: paths.projectsDir });
    assert.equal(reusedAfterAlias.key, initialProj.key);
    assert.equal(reusedFromWt.key, initialProj.key);
    assert.equal(reusedAfterAlias.name, "demo-service-v2");

    // Writing updates .project.json in place without creating a second project folder.
    await saveProjectMeta(paths, reusedAfterAlias, { sessionsSinceDream: 1, countedSessions: ["c-reuse"] });
    assert.equal(readdirSync(paths.projectsDir).length, 1);
    const updatedMeta = readJsonSync(getProjectPaths(paths, initialProj.key).metaFile);
    assert.equal(updatedMeta.gitOrigin, "acme-alias/acme/demo-service-v2");
    assert.equal(updatedMeta.sharedRoot, reusedAfterAlias.sharedRoot);

    // 4. Fast path: if a directory for the computed new key already exists, prefer it instead of overriding.
    const rawV2Key = resolveProject(repoDir).key;
    mkdirSync(join(paths.projectsDir, rawV2Key), { recursive: true });
    assert.equal(resolveProject(repoDir, [], { projectsDir: paths.projectsDir }).key, rawV2Key);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SessionStart injects memory with cwd hints, PreInvocation reinjects after CHECKPOINT, and Stop handles all gates safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-hook-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "demo-repo");
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);

    await applyMemoryPatch(paths, project, {
      user_md: "# User\n- Prefers concise Chinese replies.",
      memory_md: "# Project Memory\n- Use `node --test` to run tests.",
      topics: [{ file: "debugging.md", action: "write", content: "# Debugging\n- Check hooks log." }],
    });

    // 1. SessionStart injects USER.md, MEMORY.md (with Topic Index), and compact cwd read-hint without duplicating indexed topics
    const startOut = await handleHookEvent(
      "session-start",
      { conversationId: "conv-1", cwd: repoDir },
      { env },
    );
    const injectedText = startOut.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(injectedText, /<antigravity-mem/);
    assert.match(injectedText, /Prefers concise Chinese replies/);
    assert.match(injectedText, /Use `node --test`/);
    assert.match(injectedText, /\[debugging\.md\]\(topics\/debugging\.md\)/);
    assert.doesNotMatch(injectedText, /## Available Topic Files/, "already-indexed topics must not be duplicated");
    assert.ok(
      injectedText.includes(`memory_read(scope="topic", topic="<file>", cwd="${project.cwd}")`),
      "topic injection must include explicit cwd read hint",
    );

    // 2. PreInvocation without CHECKPOINT returns {}
    const transcript = join(root, "transcript_full.jsonl");
    writeFileSync(transcript, step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "hello" }));
    assert.deepEqual(
      await handleHookEvent(
        "pre-invocation",
        { conversationId: "conv-1", cwd: repoDir, invocationNum: 0, transcriptPath: transcript },
        { env },
      ),
      {},
    );

    // 3. After a CHECKPOINT compaction step, PreInvocation re-injects once
    writeFileSync(
      transcript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "hello" }) +
        step(12, { source: "SYSTEM", type: "CHECKPOINT", content: "compacted" }),
    );
    const afterCompact = await handleHookEvent(
      "pre-invocation",
      { conversationId: "conv-1", cwd: repoDir, invocationNum: 0, transcriptPath: transcript },
      { env },
    );
    assert.match(afterCompact.injectSteps?.[0]?.systemMessage?.systemMessage || "", /Use `node --test`/);

    // Repeating with the same checkpoint does NOT re-inject
    assert.deepEqual(
      await handleHookEvent(
        "pre-invocation",
        { conversationId: "conv-1", cwd: repoDir, invocationNum: 0, transcriptPath: transcript },
        { env },
      ),
      {},
    );

    // 4. Recursion guards block sentinel prompt, invoke_subagent [Message] sentinel, and registered internal sessions
    const spawnedPayloads = [];
    const fakeSpawn = (_paths, payload, _env, backend) => {
      spawnedPayloads.push({ payload, backend });
    };
    assert.deepEqual(
      await handleHookEvent(
        "stop",
        {
          conversationId: "worker-1",
          cwd: repoDir,
          transcriptPath: transcript,
          lastUserInput: `${INTERNAL_SENTINEL}\nExtract memory`,
        },
        { env, spawnWorker: fakeSpawn },
      ),
      {},
    );
    assert.equal(spawnedPayloads.length, 0);

    const subagentTranscript = join(root, "transcript_subagent.jsonl");
    writeFileSync(
      subagentTranscript,
      step(0, { source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: "<antigravity-mem>mem</antigravity-mem>" }) +
        step(1, {
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01 sender=p priority=HIGH content=${INTERNAL_SENTINEL}\n记住：extract\n</SYSTEM_MESSAGE>`,
        }) +
        step(2, { source: "MODEL", type: "PLANNER_RESPONSE", content: "done" }),
    );
    assert.deepEqual(
      await handleHookEvent(
        "stop",
        { conversationId: "subagent-1", cwd: repoDir, transcriptPath: subagentTranscript, terminationReason: "NO_TOOL_CALL" },
        { env, spawnWorker: fakeSpawn, detectBackend: () => null },
      ),
      {},
    );

    // Normal user transcript quoting the sentinel inside prose is NOT misclassified as internal
    const dreamHintTranscript = join(root, "transcript_dream_hint.jsonl");
    writeFileSync(
      dreamHintTranscript,
      step(0, {
        source: "SYSTEM_SDK",
        type: "SYSTEM_MESSAGE",
        content: `<antigravity-mem>Note quoting \`${INTERNAL_SENTINEL}\`</antigravity-mem>`,
      }) +
        step(1, {
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: `<USER_REQUEST>\n记住：也讨论了 ${INTERNAL_SENTINEL} 占位符，始终用 pnpm\n</USER_REQUEST>`,
        }) +
        step(2, { source: "MODEL", type: "PLANNER_RESPONSE", content: "收到" }),
    );
    const offlineStop = await handleHookEvent(
      "stop",
      { conversationId: "conv-dream-hint", cwd: repoDir, transcriptPath: dreamHintTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, spawnWorker: fakeSpawn, detectBackend: () => null },
    );
    assert.deepEqual(offlineStop, {}, "Stop must never interrupt chat with continuations");
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1);

    await registerInternalSession(paths.internalSessionsFile, "worker-2");
    assert.deepEqual(
      await handleHookEvent(
        "stop",
        { conversationId: "worker-2", cwd: repoDir, transcriptPath: transcript },
        { env, spawnWorker: fakeSpawn },
      ),
      {},
    );
    assert.equal(spawnedPayloads.length, 0);

    // 5. Stop skips when fullyIdle === false
    const rememberTranscript = join(root, "transcript_remember.jsonl");
    writeFileSync(
      rememberTranscript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n记住：始终使用 pnpm\n</USER_REQUEST>" }) +
        step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "好的，已记住。" }),
    );
    assert.deepEqual(
      await handleHookEvent(
        "stop",
        {
          conversationId: "conv-busy",
          cwd: repoDir,
          transcriptPath: rememberTranscript,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: false,
        },
        { env, spawnWorker: fakeSpawn, detectBackend: () => null },
      ),
      {},
    );
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1);

    // 6. Secrets are redacted before being persisted in cursor.pendingTurns on deferred turns
    const secretTranscript = join(root, "transcript_secret.jsonl");
    writeFileSync(
      secretTranscript,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: '<USER_REQUEST>\nCheck key sk-proj-1234567890abcdefghijklmnop and {"password": "topsecret999"} <private>hidden</private>\n</USER_REQUEST>',
      }) +
        step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "ok" }),
    );
    assert.deepEqual(
      await handleHookEvent(
        "stop",
        { conversationId: "conv-secret", cwd: repoDir, transcriptPath: secretTranscript, terminationReason: "NO_TOOL_CALL" },
        { env, spawnWorker: fakeSpawn, detectBackend: () => null },
      ),
      {},
    );
    const secretCursorRaw = readFileSync(cursorPathFor(paths, "conv-secret"), "utf8");
    assert.doesNotMatch(secretCursorRaw, /sk-proj-/);
    assert.doesNotMatch(secretCursorRaw, /topsecret999/);
    assert.doesNotMatch(secretCursorRaw, /hidden/);

    // 7. Another conversation's MCP write must NOT suppress THIS conversation's Stop extraction
    await recordMcpWriteActivity(paths, project, { conversationId: "other-conv" });
    await handleHookEvent(
      "stop",
      { conversationId: "conv-2b", cwd: repoDir, transcriptPath: rememberTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, spawnWorker: fakeSpawn, detectBackend: () => null },
    );
    assert.equal(listPendingBatchesSync(paths, project.key).length, 2);

    // 8. Successful MCP memory_write in THIS conversation skips redundant extraction AND counts session toward Auto Dream
    const alreadySavedTranscript = join(root, "transcript_saved.jsonl");
    writeFileSync(
      alreadySavedTranscript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n记住：始终使用 pnpm\n</USER_REQUEST>" }) +
        step(1, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "call_mcp_tool", args: { ServerName: '"antigravity-mem_memory"', ToolName: '"memory_write"' } }],
        }) +
        step(2, { source: "MODEL", type: "GENERIC", status: "DONE", content: '{"ok": true}' }) +
        step(3, { source: "MODEL", type: "PLANNER_RESPONSE", content: "已写入记忆。" }),
    );
    assert.deepEqual(
      await handleHookEvent(
        "stop",
        { conversationId: "conv-3", cwd: repoDir, transcriptPath: alreadySavedTranscript, terminationReason: "NO_TOOL_CALL" },
        { env, spawnWorker: fakeSpawn, detectBackend: () => null },
      ),
      {},
    );
    assert.equal(listPendingBatchesSync(paths, project.key).length, 2);
    const metaAfterMcp = readJsonSync(getProjectPaths(paths, project.key).metaFile, {});
    assert.ok(metaAfterMcp.countedSessions.includes("conv-3"), "proactive MCP session counted toward Auto Dream");

    // 9. Headless Sidecar dispatch persists redacted turns + lastStep BEFORE dispatching and omits raw lastUserInput
    const deepTranscript = join(root, "transcript_deep.jsonl");
    writeFileSync(
      deepTranscript,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nCheck why the staging server logs fail to rotate on test-box-a.\n</USER_REQUEST>",
      }) +
        step(1, { source: "MODEL", type: "GENERIC", content: "checked ssh" }) +
        step(2, { source: "MODEL", type: "GENERIC", content: "read /var/log/app.log" }) +
        step(3, { source: "MODEL", type: "GENERIC", content: "inspected systemd unit" }) +
        step(4, { source: "MODEL", type: "GENERIC", content: "checked logrotate.d" }) +
        step(5, { source: "MODEL", type: "GENERIC", content: "verified fix" }) +
        step(6, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "Fixed: test-box-a uses `sudo systemctl reload app-worker` after rotating `/var/log/app/worker.log`.",
        }),
    );

    const oldCursorFile = cursorPathFor(paths, "conv-old-abandoned");
    mkdirSync(paths.cursorsDir, { recursive: true });
    writeFileSync(
      oldCursorFile,
      JSON.stringify({
        conversationId: "conv-old-abandoned",
        projectKey: project.key,
        lastStep: 2,
        updatedAt: Date.now() - 20 * 60_000,
        pendingTurns: [{ role: "user", stepIndex: 0, content: "Staging SSH box is ssh test-box-a on port 2222." }],
      }),
    );

    writeFileSync(paths.configFile, JSON.stringify({ deepWorkSteps: 6 }));
    assert.deepEqual(
      await handleHookEvent(
        "stop",
        {
          conversationId: "conv-headless-deep",
          cwd: repoDir,
          transcriptPath: deepTranscript,
          lastUserInput: "raw-secret-sk-proj-1234567890abcdefghijklmnop",
          terminationReason: "NO_TOOL_CALL",
        },
        { env, spawnWorker: fakeSpawn, detectBackend: () => "sidecar" },
      ),
      {},
    );
    assert.equal(spawnedPayloads.length, 1);
    assert.equal(spawnedPayloads[0].backend, "sidecar");
    assert.equal(spawnedPayloads[0].payload.lastUserInput, undefined, "raw lastUserInput must not be persisted in job file");

    const preSavedCursor = readJsonSync(cursorPathFor(paths, "conv-headless-deep"), {});
    assert.equal(preSavedCursor.lastStep, 6);
    assert.equal(preSavedCursor.pendingTurns.length, 3);
    assert.ok(preSavedCursor.pendingStepDelta >= 6);

    const workerRes = await processStopJob(spawnedPayloads[0].payload, {
      config: { extractModel: "flash", dreamEnabled: false, deepWorkSteps: 6, minChars: 120, batchTurns: 4 },
      paths,
      env,
      runModel: async () => ({ backend: "conversation-api", output: '{"noop": true, "reason": "ok"}' }),
    });
    assert.equal(workerRes.status, "completed");
    assert.equal(workerRes.trigger, "deep_work_turn");

    // 10. continuationActive advances cursor.lastStep cleanly without re-triggering
    const contTranscript = join(root, "transcript_cont.jsonl");
    writeFileSync(
      contTranscript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nhello\n</USER_REQUEST>" }) +
        step(5, { source: "MODEL", type: "PLANNER_RESPONSE", content: "done" }),
    );
    assert.deepEqual(
      await handleHookEvent(
        "stop",
        {
          conversationId: "conv-cont",
          cwd: repoDir,
          transcriptPath: contTranscript,
          continuationActive: true,
          terminationReason: "NO_TOOL_CALL",
        },
        { env, spawnWorker: fakeSpawn, detectBackend: () => null },
      ),
      {},
    );
    assert.equal(readJsonSync(cursorPathFor(paths, "conv-cont"), {}).lastStep, 5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prunePendingBatches removes expired and overflowing batches", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-pending-prune-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);

    const b1 = await savePendingExtract(paths, project, {
      conversationId: "c1",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "old batch" }],
    });
    const b2 = await savePendingExtract(paths, project, {
      conversationId: "c2",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "mid batch" }],
    });
    const b3 = await savePendingExtract(paths, project, {
      conversationId: "c3",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "new batch" }],
    });

    // Age b1 past 14 days
    const b1Data = JSON.parse(readFileSync(b1.path, "utf8"));
    b1Data.createdAt = new Date(Date.now() - 20 * 86_400_000).toISOString();
    writeFileSync(b1.path, JSON.stringify(b1Data));

    const pruned = await prunePendingBatches(paths, project.key, { pendingMaxAgeDays: 14, pendingMaxBatches: 1 });
    assert.equal(pruned.removed, 2, "must remove expired b1 and overflowing b2");
    assert.deepEqual(
      listPendingBatchesSync(paths, project.key).map((b) => b.batchId),
      [b3.batchId],
      "newest batch must survive",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stop hook does not drop project extraction on user-only memory_write, post-write work, late bg tasks, or clearPending drains", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-stop-scope-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    writeFileSync(paths.configFile, JSON.stringify({ deepWorkSteps: 6 }));

    // 1. User-only write must NOT suppress project queueing
    const userWriteTranscript = join(root, "user_only.jsonl");
    writeFileSync(
      userWriteTranscript,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n帮我把 demo-bff 重新编译并发布到 staging 服务器，另外我更喜欢简明一点的回复风格。\n</USER_REQUEST>",
      }) +
        step(1, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"antigravity-mem_memory"',
                ToolName: '"memory_write"',
                Arguments: JSON.stringify({ scope: "user", content: "Keep replies concise." }),
              },
            },
          ],
        }) +
        step(2, { source: "MODEL", type: "GENERIC", content: '{"ok": true, "scope": "user"}' }) +
        step(3, { source: "MODEL", type: "GENERIC", content: "step 3" }) +
        step(4, { source: "MODEL", type: "GENERIC", content: "step 4" }) +
        step(5, { source: "MODEL", type: "GENERIC", content: "step 5" }) +
        step(6, { source: "MODEL", type: "GENERIC", content: "step 6" }) +
        step(7, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "已通过 ssh staging 在 /opt/demo-bff 使用 musl-gcc 编译静态二进制并完成发布，同时更新了你的全局回复风格偏好。",
        }),
    );
    await handleHookEvent(
      "stop",
      { conversationId: "conv-user-only", cwd: repoDir, transcriptPath: userWriteTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1);

    // 2. Mid-turn topic write followed by >=6 steps of additional work + trailing user write still queues post-write work
    const splitTranscript = join(root, "split_write.jsonl");
    writeFileSync(
      splitTranscript,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nDocument deploy basics, run build checks on harbor, and remember I prefer concise answers.\n</USER_REQUEST>",
      }) +
        step(1, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"antigravity-mem_memory"',
                ToolName: '"memory_write"',
                Arguments: JSON.stringify({ scope: "topic", topic: "deploy.md", content: "initial" }),
              },
            },
            { name: "run_command", args: { CommandLine: "ssh harbor 'cargo build --release'" } },
          ],
        }) +
        step(2, { source: "MODEL", type: "GENERIC", content: '{"ok": true, "scope": "topic"}' }) +
        step(3, { source: "MODEL", type: "GENERIC", content: "Command exited with code 0.\n\nCommand output:\nFinished release target" }) +
        step(4, { source: "MODEL", type: "GENERIC", content: "step 4" }) +
        step(5, { source: "MODEL", type: "GENERIC", content: "step 5" }) +
        step(6, { source: "MODEL", type: "GENERIC", content: "step 6" }) +
        step(7, { source: "MODEL", type: "GENERIC", content: "step 7" }) +
        step(8, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"antigravity-mem_memory"',
                ToolName: '"memory_write"',
                Arguments: JSON.stringify({ scope: "user", content: "Prefer concise answers." }),
              },
            },
          ],
        }) +
        step(9, { source: "MODEL", type: "GENERIC", content: '{"ok": true, "scope": "user"}' }) +
        step(10, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "Verified cargo release build on harbor and recorded your preference for concise answers.",
        }),
    );
    await handleHookEvent(
      "stop",
      { conversationId: "conv-split", cwd: repoDir, transcriptPath: splitTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    const afterSplit = listPendingBatchesSync(paths, project.key);
    assert.equal(afterSplit.length, 2);
    assert.ok(afterSplit[1].turns.some((t) => t.role === "tool" && /Finished release target/.test(t.content)));
    const meta = readJsonSync(getProjectPaths(paths, project.key).metaFile, {});
    assert.equal(meta.lastExtractAt || 0, 0, "Stop recordSessionActivity after MCP writes must NOT stamp lastExtractAt");

    // 3. Late background task completion arriving after original user turn dequeued is NOT dropped as no_user_turns
    const bgTranscript = join(root, "bg_late.jsonl");
    const part1 =
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nRun full test and publish v0.2.3 to harbor now.\n</USER_REQUEST>" }) +
      step(1, { source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "./scripts/release.sh publish" } }] }) +
      step(2, { source: "MODEL", type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: conv-bg/task-1\nTask Description: publish" }) +
      step(3, { source: "MODEL", type: "GENERIC", content: "wait 1" }) +
      step(4, { source: "MODEL", type: "GENERIC", content: "wait 2" }) +
      step(5, { source: "MODEL", type: "GENERIC", content: "wait 3" }) +
      step(6, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Started release publish in the background; I will report back once harbor verification completes." });
    writeFileSync(bgTranscript, part1);
    await handleHookEvent("stop", { conversationId: "conv-bg", cwd: repoDir, transcriptPath: bgTranscript, terminationReason: "NO_TOOL_CALL" }, { env, detectBackend: () => null });
    const beforeLate = listPendingBatchesSync(paths, project.key).length;

    const part2 =
      part1 +
      step(7, {
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: '<SYSTEM_MESSAGE>\n[Message] sender=conv-bg/task-1 content=Task id "conv-bg/task-1" finished with result:\nCommand exited with code 0.\n\nCommand output:\nPublished v0.2.3 to harbor successfully!\n</SYSTEM_MESSAGE>',
      }) +
      step(8, { source: "MODEL", type: "GENERIC", content: "verify 1" }) +
      step(9, { source: "MODEL", type: "GENERIC", content: "verify 2" }) +
      step(10, { source: "MODEL", type: "GENERIC", content: "verify 3" }) +
      step(11, { source: "MODEL", type: "GENERIC", content: "verify 4" }) +
      step(12, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Background release publish finished with exit 0 and v0.2.3 is now live on harbor." });
    writeFileSync(bgTranscript, part2);
    await handleHookEvent("stop", { conversationId: "conv-bg", cwd: repoDir, transcriptPath: bgTranscript, terminationReason: "NO_TOOL_CALL" }, { env, detectBackend: () => null });
    const afterLate = listPendingBatchesSync(paths, project.key);
    assert.equal(afterLate.length, beforeLate + 1);
    assert.ok(afterLate[afterLate.length - 1].turns.some((t) => t.role === "tool" && /Published v0\.2\.3/.test(t.content)));

    // 4. Historical `memory_write(clearPending=true)` drain must NOT hide current turn's own remember request
    await clearPendingExtract(paths, project.key);
    const drainThenWork = join(root, "drain_then_work.jsonl");
    writeFileSync(
      drainThenWork,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n记住：当前回合的新规范是生产发布必须先跑 smoke-test.sh。\n</USER_REQUEST>" }) +
        step(1, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"antigravity-mem_memory"',
                ToolName: '"memory_write"',
                Arguments: JSON.stringify({
                  scope: "topic",
                  topic: "old-batch.md",
                  content: "archived prior batch",
                  batchId: "1796000000000-old11111",
                  clearPending: true,
                }),
              },
            },
          ],
        }) +
        step(2, { source: "MODEL", type: "GENERIC", content: '{"ok": true, "scope": "topic", "clearedPending": true, "batchId": "1796000000000-old11111"}' }) +
        step(3, { source: "MODEL", type: "PLANNER_RESPONSE", content: "好的，已记下 smoke-test.sh 规范。" }),
    );
    await handleHookEvent("stop", { conversationId: "conv-drain-t2", cwd: repoDir, transcriptPath: drainThenWork, terminationReason: "NO_TOOL_CALL" }, { env, detectBackend: () => null });
    const queuedAfterDrain = listPendingBatchesSync(paths, project.key);
    assert.equal(queuedAfterDrain.length, 1);
    assert.ok(queuedAfterDrain[0].turns.some((t) => /smoke-test\.sh/.test(t.content)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SessionStart survives escaping symlinked USER.md, migrates legacy user.md, and dispatches headless Auto Dream cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-ss-dream-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    const outside = join(root, "outside.txt");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(outside, "SECRET");
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    const proj = getProjectPaths(paths, project.key);

    await applyMemoryPatch(paths, project, {
      memory_md: "# Project\n- Keep things clean.",
      topics: [
        { file: "a.md", action: "write", description: "Topic A", content: "# A\n- alpha" },
        { file: "b.md", action: "write", description: "Topic B", content: "# B\n- beta" },
      ],
    });
    writeFileSync(
      proj.metaFile,
      JSON.stringify({ key: project.key, name: project.name, sessionsSinceDream: 6, lastDreamAt: 0 }),
    );

    // Escaping symlink at USER.md must be ignored without breaking project memory injection
    symlinkSync(outside, paths.userFile);
    const offlineStart = await handleHookEvent(
      "session-start",
      { conversationId: "s-offline", cwd: repoDir },
      { env, detectBackend: () => null },
    );
    const offlineText = offlineStart.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(offlineText, /Keep things clean\./);
    assert.doesNotMatch(offlineText, /SECRET/);
    assert.match(offlineText, /Auto Dream Ready/, "offline SessionStart shows calm Auto Dream Ready note");
    assert.doesNotMatch(offlineText, /invoke_subagent/, "must not ask agent to spawn a subagent");

    // In headless:sidecar mode, SessionStart suppresses the text note and dispatches standalone dream job
    const spawned = [];
    const fakeSpawn = (_p, payload, _e, backend) => spawned.push({ payload, backend });
    const headlessStart = await handleHookEvent(
      "session-start",
      { conversationId: "s-sidecar", cwd: repoDir },
      { env, detectBackend: () => "sidecar", spawnWorker: fakeSpawn },
    );
    const headlessText = headlessStart.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.doesNotMatch(headlessText, /Auto Dream Ready/);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].payload.mode, "dream");
    assert.equal(spawned[0].backend, "sidecar");

    // stop_already_saved_via_mcp in headless:sidecar mode also dispatches standalone Auto Dream when due
    const directWriteTranscript = join(root, "direct_write_only.jsonl");
    writeFileSync(
      directWriteTranscript,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nUpdate deploy note.\n</USER_REQUEST>" }) +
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
        step(2, { source: "MODEL", type: "GENERIC", content: '{"ok": true, "scope": "topic"}' }) +
        step(3, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Done." }),
    );
    spawned.length = 0;
    await handleHookEvent(
      "stop",
      { conversationId: "conv-direct-dream", cwd: repoDir, transcriptPath: directWriteTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => "sidecar", spawnWorker: fakeSpawn },
    );
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].payload.mode, "dream");
    assert.equal(spawned[0].backend, "sidecar");

    // Legacy user.md migration
    rmSync(paths.userFile, { force: true });
    writeFileSync(join(dataDir, "user.md"), "# User\n- Legacy lowercase preference.\n");
    const legacyOut = await handleHookEvent("session-start", { conversationId: "u1", cwd: repoDir }, { env, detectBackend: () => null });
    assert.match(legacyOut.injectSteps?.[0]?.systemMessage?.systemMessage || "", /Legacy lowercase preference/);
    await applyMemoryPatch(paths, project, { user_append: "- Migrated uppercase bullet." });
    const entries = readdirSync(dataDir);
    assert.ok(entries.includes("USER.md"));
    assert.ok(!entries.includes("user.md"));
    const body = readFileSync(paths.userFile, "utf8");
    assert.match(body, /Legacy lowercase preference/);
    assert.match(body, /Migrated uppercase bullet/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
