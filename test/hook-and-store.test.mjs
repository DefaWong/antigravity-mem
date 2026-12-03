import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, getPaths, loadConfig, normalizeStopFallback } from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { INTERNAL_SENTINEL, registerInternalSession } from "../src/internal-guard.mjs";
import { resolveProject } from "../src/project.mjs";
import {
  applyMemoryPatch,
  buildInlineSyncBlock,
  claimInlinePendingBatches,
  clearPendingExtract,
  getProjectPaths,
  listPendingBatchesSync,
  prunePendingBatches,
  readJsonSync,
  readPendingExtractSync,
  recordMcpWriteActivity,
  sanitizeTopicFilename,
  savePendingExtract,
} from "../src/store.mjs";
import { cursorPathFor, hasMilestoneToolSignal, processStopJob, shouldTriggerStopFallback } from "../src/worker.mjs";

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
    // 1. Subdirectories + worktree with origin remote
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

    // 2. Worktree of a local repo with NO origin remote still shares key via commonDir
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

    // 1. SessionStart injects user.md, MEMORY.md (with Topic Index), and compact cwd read-hint without duplicating indexed topics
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
    const fakeSpawn = (_paths, payload) => {
      spawnedPayloads.push(payload);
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

    // AGY invoke_subagent transcript with SYSTEM [Message] sentinel is skipped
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

    // Normal user transcript whose SessionStart injected Auto Dream hint quoting the sentinel is NOT misclassified!
    const dreamHintTranscript = join(root, "transcript_dream_hint.jsonl");
    writeFileSync(
      dreamHintTranscript,
      step(0, {
        source: "SYSTEM_SDK",
        type: "SYSTEM_MESSAGE",
        content: `<antigravity-mem>Launch subagent whose prompt starts with \`${INTERNAL_SENTINEL}\`</antigravity-mem>`,
      }) +
        step(1, {
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: `<USER_REQUEST>\n记住：也讨论了 ${INTERNAL_SENTINEL} 占位符，始终用 pnpm\n</USER_REQUEST>`,
        }) +
        step(2, { source: "MODEL", type: "PLANNER_RESPONSE", content: "收到" }),
    );
    const notInternal = await handleHookEvent(
      "stop",
      { conversationId: "conv-dream-hint", cwd: repoDir, transcriptPath: dreamHintTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, spawnWorker: fakeSpawn, detectBackend: () => null },
    );
    // Default stopFallback is "off" (zero-interruption desktop-inline): explicit remember queues pending silently without continuation.
    assert.equal(DEFAULT_CONFIG.stopFallback, "off");
    assert.deepEqual(notInternal, {});
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1);

    // Opt-in stopFallback: "smart" requests continuation immediately on explicit remember (not skipped as internal).
    writeFileSync(paths.configFile, JSON.stringify({ stopFallback: "smart" }));
    const smartOut = await handleHookEvent(
      "stop",
      { conversationId: "conv-dream-hint-smart", cwd: repoDir, transcriptPath: dreamHintTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, spawnWorker: fakeSpawn, detectBackend: () => null },
    );
    assert.equal(smartOut.decision, "continue");
    assert.equal(listPendingBatchesSync(paths, project.key).length, 2);

    // Explicit stopFallback: false ("off") queues pending without continuation.
    writeFileSync(paths.configFile, JSON.stringify({ stopFallback: false }));
    const offOut = await handleHookEvent(
      "stop",
      { conversationId: "conv-dream-hint-off", cwd: repoDir, transcriptPath: dreamHintTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, spawnWorker: fakeSpawn, detectBackend: () => null },
    );
    assert.deepEqual(offOut, {});
    assert.equal(listPendingBatchesSync(paths, project.key).length, 3);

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

    // 7. With stopFallback enabled, explicit "记住" in AGY Desktop App creates per-batch pending file with batchId (without overwriting earlier batch!)
    writeFileSync(paths.configFile, JSON.stringify({ stopFallback: true }));
    const appFallback = await handleHookEvent(
      "stop",
      { conversationId: "conv-2", cwd: repoDir, transcriptPath: rememberTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, spawnWorker: fakeSpawn, detectBackend: () => null },
    );
    assert.equal(appFallback.decision, "continue");
    assert.match(appFallback.reason, /invoke_subagent/);
    assert.match(appFallback.reason, /batchId="/);
    assert.ok(listPendingBatchesSync(paths, project.key).length >= 2, "each fallback creates its own batch file");

    // 8. Another conversation's MCP write (lastMcpWriteAt) must NOT suppress THIS conversation's Stop extraction
    await recordMcpWriteActivity(paths, project, { conversationId: "other-conv" });
    const anotherConvOut = await handleHookEvent(
      "stop",
      { conversationId: "conv-2b", cwd: repoDir, transcriptPath: rememberTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, spawnWorker: fakeSpawn, detectBackend: () => null },
    );
    assert.equal(anotherConvOut.decision, "continue");

    // 9. Successful MCP memory_write in THIS conversation skips fallback AND counts session toward Auto Dream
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
    const metaAfterMcp = readJsonSync(getProjectPaths(paths, project.key).metaFile, {});
    assert.ok(metaAfterMcp.countedSessions.includes("conv-3"), "proactive MCP session counted toward Auto Dream");

    // 10. Headless worker dispatch persists redacted turns + lastStep BEFORE spawning and omits raw lastUserInput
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

    // Pin deepWorkSteps: 6 for these 6-step synthetic fixtures (default deepWorkSteps is 10)
    writeFileSync(paths.configFile, JSON.stringify({ stopFallback: true, deepWorkSteps: 6 }));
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
        { env, spawnWorker: fakeSpawn, detectBackend: () => "agy-cli" },
      ),
      {},
    );
    assert.equal(spawnedPayloads.length, 1);
    assert.equal(spawnedPayloads[0].lastUserInput, undefined, "raw lastUserInput must not be persisted in job file");

    // Verify cursor ALREADY persisted swept + deep-work turns + pendingStepDelta so lock_busy cannot drop them
    const preSavedCursor = readJsonSync(cursorPathFor(paths, "conv-headless-deep"), {});
    assert.equal(preSavedCursor.lastStep, 6);
    assert.equal(preSavedCursor.pendingTurns.length, 3);
    assert.ok(preSavedCursor.pendingStepDelta >= 6);

    // And when worker runs afterwards, it still triggers immediately on deep_work_turn!
    const workerRes = await processStopJob(spawnedPayloads[0], {
      config: { extractModel: "flash", dreamEnabled: false, deepWorkSteps: 6, minChars: 120, batchTurns: 4 },
      paths,
      env,
      runModel: async () => ({ backend: "mock", output: '{"noop": true, "reason": "ok"}' }),
    });
    assert.equal(workerRes.status, "completed");
    assert.equal(workerRes.trigger, "deep_work_turn");

    // 11. Stop continuation + subsequent Memory Extractor callback MUST NOT cause a deep_work_turn echo loop!
    const loopTranscript = join(root, "transcript_loop.jsonl");
    const phase1 =
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nFix the production bug in service-x with detailed trace analysis.\n</USER_REQUEST>" }) +
      step(1, { source: "MODEL", type: "GENERIC", content: "tool 1" }) +
      step(2, { source: "MODEL", type: "GENERIC", content: "tool 2" }) +
      step(3, { source: "MODEL", type: "GENERIC", content: "tool 3" }) +
      step(4, { source: "MODEL", type: "GENERIC", content: "tool 4" }) +
      step(5, { source: "MODEL", type: "GENERIC", content: "tool 5" }) +
      step(6, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Fixed the production bug in service-x by adjusting pool timeout." });
    writeFileSync(loopTranscript, phase1);

    // Step A: initial deep_work_turn triggers continuation
    const firstStop = await handleHookEvent(
      "stop",
      { conversationId: "conv-loop", cwd: repoDir, transcriptPath: loopTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, spawnWorker: fakeSpawn, detectBackend: () => null },
    );
    assert.equal(firstStop.decision, "continue");

    // Step B: continuation turn launches Memory Extractor & stops with continuationActive: true -> advances cursor.lastStep
    const phase2 =
      phase1 +
      step(7, { source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "Stop hook blocked termination" }) +
      step(8, { source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent" }] }) +
      step(9, { source: "MODEL", type: "GENERIC", content: "Created subagent" }) +
      step(10, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Launched Memory Extractor in background." });
    writeFileSync(loopTranscript, phase2);
    assert.deepEqual(
      await handleHookEvent(
        "stop",
        {
          conversationId: "conv-loop",
          cwd: repoDir,
          transcriptPath: loopTranscript,
          continuationActive: true,
          terminationReason: "NO_TOOL_CALL",
        },
        { env, spawnWorker: fakeSpawn, detectBackend: () => null },
      ),
      {},
    );
    assert.equal(readJsonSync(cursorPathFor(paths, "conv-loop"), {}).lastStep, 10);

    // Step C: Memory Extractor finishes and sends [Message]; assistant sends long acknowledgement across >= 6 steps
    const phase3 =
      phase2 +
      step(11, { source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "[Message] sender=subagent content=No updates" }) +
      step(12, { source: "MODEL", type: "GENERIC", content: "internal step 1" }) +
      step(13, { source: "MODEL", type: "GENERIC", content: "internal step 2" }) +
      step(14, { source: "MODEL", type: "GENERIC", content: "internal step 3" }) +
      step(15, { source: "MODEL", type: "GENERIC", content: "internal step 4" }) +
      step(16, { source: "MODEL", type: "GENERIC", content: "internal step 5" }) +
      step(17, {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Background Memory Extractor completed cleanly without needing any updates to MEMORY.md. Reload the plugin to pick up batchId support.",
      });
    writeFileSync(loopTranscript, phase3);
    assert.deepEqual(
      await handleHookEvent(
        "stop",
        {
          conversationId: "conv-loop",
          cwd: repoDir,
          transcriptPath: loopTranscript,
          continuationActive: false,
          terminationReason: "NO_TOOL_CALL",
        },
        { env, spawnWorker: fakeSpawn, detectBackend: () => null },
      ),
      {},
      "subagent callback acknowledgement with zero user turns must NOT re-trigger Stop extraction",
    );
    const loopCursor = readJsonSync(cursorPathFor(paths, "conv-loop"), {});
    assert.equal(loopCursor.lastStep, 17);
    assert.equal(loopCursor.pendingStepDelta, 0);
    assert.deepEqual(loopCursor.pendingTurns, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("graded stopFallback policy enforces smart thresholds, cooldown, and explicit bypass", async () => {
  assert.equal(normalizeStopFallback(false), "off");
  assert.equal(normalizeStopFallback(true), "always");
  assert.equal(normalizeStopFallback("explicit"), "explicit");
  assert.equal(normalizeStopFallback("smart"), "smart");
  assert.equal(normalizeStopFallback("unknown"), "off");

  const smartConfig = { ...DEFAULT_CONFIG, stopFallback: "smart" };
  const now = 1_800_000_000_000;
  const routineTurns = [
    { role: "user", content: "调整一下这个按钮颜色和间距" },
    { role: "tool", content: "edit: /repo/Button.swift\n$ git status  → exit 0" },
    { role: "assistant", content: "已调整完成。" },
  ];

  // Routine 8-step turn stays quiet in "smart" mode (below smartDeepWorkSteps=18 and no milestone command)
  assert.equal(
    shouldTriggerStopFallback({
      triggerReason: "deep_work_turn",
      pendingTurns: routineTurns,
      stepDelta: 8,
      config: smartConfig,
      lastFallbackAt: 0,
      now,
    }).run,
    false,
  );

  // Explicit remember intent fires immediately even in "explicit" or during "smart" cooldown
  assert.equal(
    shouldTriggerStopFallback({
      triggerReason: "explicit_remember_intent",
      pendingTurns: routineTurns,
      stepDelta: 2,
      config: smartConfig,
      lastFallbackAt: now - 60_000,
      now,
    }).run,
    true,
  );
  assert.equal(
    shouldTriggerStopFallback({
      triggerReason: "explicit_remember_intent",
      pendingTurns: routineTurns,
      stepDelta: 2,
      config: { ...DEFAULT_CONFIG, stopFallback: "explicit" },
      lastFallbackAt: 0,
      now,
    }).run,
    true,
  );

  // Release/deploy milestone tool activity fires in "smart" mode when not in cooldown, then respects 20m cooldown
  const releaseTurns = [
    { role: "user", content: "发布新版本" },
    { role: "tool", content: "$ cd macos && ./scripts/release.sh pack --version 0.2.2 && ./scripts/release.sh publish  → exit 0" },
    { role: "assistant", content: "已发布 v0.2.2。" },
  ];
  assert.deepEqual(
    shouldTriggerStopFallback({
      triggerReason: "deep_work_turn",
      pendingTurns: releaseTurns,
      stepDelta: 10,
      config: smartConfig,
      lastFallbackAt: 0,
      now,
    }),
    { run: true, reason: "smart_milestone_tool" },
  );
  assert.deepEqual(
    shouldTriggerStopFallback({
      triggerReason: "deep_work_turn",
      pendingTurns: releaseTurns,
      stepDelta: 25,
      config: smartConfig,
      lastFallbackAt: now - 5 * 60_000,
      now,
    }),
    { run: false, reason: "fallback_cooldown" },
  );

  // Failure -> fix sequence for same command counts as a smart milestone, but ok-then-fail or unrelated commands do NOT
  const okThenFailTurns = [
    { role: "user", content: "检查测试" },
    { role: "tool", content: "$ git status  → exit 0\n$ npm test  → exit 1" },
  ];
  assert.equal(hasMilestoneToolSignal(okThenFailTurns), false, "ok followed by unrelated fail must not count as fix");

  const unrelatedFailThenOk = [
    { role: "user", content: "检查测试" },
    { role: "tool", content: "$ npm test  → exit 1\n$ git status  → exit 0" },
  ];
  assert.equal(hasMilestoneToolSignal(unrelatedFailThenOk), false, "unrelated read-only ok after fail must not count as fix");

  const fixTurns = [
    { role: "user", content: "修复构建报错" },
    { role: "tool", content: "$ cargo build  → exit 1\n$ PATH=$HOME/.cargo/bin:$PATH cargo build  → exit 0" },
  ];
  assert.equal(
    shouldTriggerStopFallback({
      triggerReason: "deep_work_turn",
      pendingTurns: fixTurns,
      stepDelta: 10,
      config: smartConfig,
      lastFallbackAt: 0,
      now,
    }).run,
    true,
  );
});

test("SessionStart surfaces Pending Memory Sync hint with cooldown (when inlineSync disabled) and prunes expired/overflow pending batches", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-pending-lifecycle-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ inlineSync: { enabled: false } }));
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    const proj = getProjectPaths(paths, project.key);

    // Queue 3 fresh batches -> triggers SessionStart Pending Memory Sync hint once, then respects cooldown
    for (let i = 0; i < 3; i += 1) {
      await savePendingExtract(paths, project, {
        conversationId: `c-${i}`,
        trigger: "deep_work_turn",
        turns: [{ role: "user", stepIndex: i, content: `turn ${i}` }],
      });
    }
    const first = await handleHookEvent(
      "session-start",
      { conversationId: "s1", cwd: repoDir },
      { env, detectBackend: () => null },
    );
    const firstMsg = first.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(firstMsg, /## Maintenance Hint: Pending Memory Sync/);
    assert.match(firstMsg, /3 unextracted pending batch/);

    // Second SessionStart within cooldown suppresses the hint
    const second = await handleHookEvent(
      "session-start",
      { conversationId: "s2", cwd: repoDir },
      { env, detectBackend: () => null },
    );
    const secondMsg = second.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.doesNotMatch(secondMsg, /Pending Memory Sync/);

    // TTL & max-count pruning removes expired and excess batches
    mkdirSync(proj.pendingProjectDir, { recursive: true });
    writeFileSync(
      join(proj.pendingProjectDir, "0000000000001-expired.json"),
      JSON.stringify({
        batchId: "0000000000001-expired",
        createdAt: new Date(Date.now() - 20 * 86_400_000).toISOString(),
        turns: [{ role: "user", content: "old" }],
      }),
    );
    const pruned = await prunePendingBatches(paths, project.key, { pendingMaxAgeDays: 14, pendingMaxBatches: 2 });
    assert.equal(pruned.removed, 2, "1 expired + 1 oldest over maxBatches=2 removed");
    assert.equal(listPendingBatchesSync(paths, project.key).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stop hook does not drop project extraction on user-only memory_write or post-write work", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-stop-scope-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    writeFileSync(paths.configFile, JSON.stringify({ stopFallback: "off", deepWorkSteps: 6 }));

    // A turn that only wrote scope="user" still queues project deep-work turns!
    const userWriteTranscript = join(root, "user_only.jsonl");
    writeFileSync(
      userWriteTranscript,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content:
          "<USER_REQUEST>\n帮我把 demo-bff 重新编译并发布到 staging 服务器，另外我更喜欢简明一点的回复风格。\n</USER_REQUEST>",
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
          content:
            "已通过 ssh staging 在 /opt/demo-bff 使用 musl-gcc 编译静态二进制并通过 docker compose up -d --build 完成发布，同时更新了你的全局回复风格偏好。",
        }),
    );
    await handleHookEvent(
      "stop",
      { conversationId: "conv-user-only", cwd: repoDir, transcriptPath: userWriteTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1, "user-only write must not suppress project queueing");

    // Mid-turn topic write followed by >=6 steps of additional work still queues the post-write work
    const midWriteTranscript = join(root, "mid_write.jsonl");
    writeFileSync(
      midWriteTranscript,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content:
          "<USER_REQUEST>\n先记录部署配置，然后再把最新版本的海报页和安装包同步构建、签名并发布到 harbor 线上验收。\n</USER_REQUEST>",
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
          ],
        }) +
        step(2, { source: "MODEL", type: "GENERIC", content: '{"ok": true, "scope": "topic"}' }) +
        step(3, { source: "MODEL", type: "GENERIC", content: "extra 1" }) +
        step(4, { source: "MODEL", type: "GENERIC", content: "extra 2" }) +
        step(5, { source: "MODEL", type: "GENERIC", content: "extra 3" }) +
        step(6, { source: "MODEL", type: "GENERIC", content: "extra 4" }) +
        step(7, { source: "MODEL", type: "GENERIC", content: "extra 5" }) +
        step(8, { source: "MODEL", type: "GENERIC", content: "extra 6" }) +
        step(9, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content:
            "发布后在浏览器复检海报截图时又发现顶部系统标签胶囊文字溢出，已改为按文本实际宽度自适应居中并重新执行 rsync 与 harbor musl 构建部署完成验收。",
        }),
    );
    await handleHookEvent(
      "stop",
      { conversationId: "conv-mid-write", cwd: repoDir, transcriptPath: midWriteTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    assert.equal(listPendingBatchesSync(paths, project.key).length, 2, "substantial post-write work must still be queued");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("review regressions: SessionStart serializes Pending Sync vs Auto Dream, claims cooldown atomically, and survives symlinked USER.md", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-review-ss-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    const outside = join(root, "outside.txt");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ inlineSync: { enabled: false } }));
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
    // Make Auto Dream due (5 sessions, 2 topics) AND make Pending Sync due (3 batches)
    writeFileSync(
      proj.metaFile,
      JSON.stringify({ key: project.key, name: project.name, sessionsSinceDream: 6, lastDreamAt: 0 }),
    );
    for (let i = 0; i < 3; i += 1) {
      await savePendingExtract(paths, project, {
        conversationId: `c-${i}`,
        trigger: "deep_work_turn",
        turns: [{ role: "user", stepIndex: i, content: `turn ${i}` }],
      });
    }
    // Also place an escaping symlink at USER.md — SessionStart must skip it and still return valid project memory + hint!
    symlinkSync(outside, paths.userFile);

    // Fire two concurrent SessionStart hooks: at most ONE may claim the Pending Sync cooldown window,
    // and Auto Dream must NOT fire concurrently with Pending Sync.
    const [out1, out2] = await Promise.all([
      handleHookEvent("session-start", { conversationId: "s-1", cwd: repoDir }, { env, detectBackend: () => null }),
      handleHookEvent("session-start", { conversationId: "s-2", cwd: repoDir }, { env, detectBackend: () => null }),
    ]);
    const msgs = [
      out1.injectSteps?.[0]?.systemMessage?.systemMessage || "",
      out2.injectSteps?.[0]?.systemMessage?.systemMessage || "",
    ];
    assert.ok(msgs.every((m) => m.includes("Keep things clean.")), "both sessions must still receive project memory");
    const syncClaimers = msgs.filter((m) => m.includes("## Maintenance Hint: Pending Memory Sync"));
    assert.equal(syncClaimers.length, 1, "only ONE concurrent SessionStart may claim the Pending Sync window");
    assert.doesNotMatch(syncClaimers[0], /## Maintenance Hint: Auto Dream Due/, "Auto Dream must not run concurrently with Pending Sync");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("review regressions: smart mode counts deferred turns up to smartBatchTurns, protects in-flight batches, handles late bg tasks & trailing user write", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-review-stop-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ stopFallback: "smart" }));
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);

    // 1. In opt-in "smart" mode (batchTurns=4, smartBatchTurns=6), 4 routine turns defer to pending,
    //    and 2 more routine turns reach 6 total -> triggers smart_batch_turns and absorbs batch #1!
    const conv6Transcript = join(root, "conv6.jsonl");
    const makePair = (idx, label) =>
      step(idx, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: `<USER_REQUEST>\nRoutine question ${label}: please check config flag behavior and explain details.\n</USER_REQUEST>`,
      }) +
      step(idx + 1, {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: `Checked routine item ${label} and verified expected behavior in the repository.`,
      });

    let content = "";
    for (let i = 0; i < 4; i += 1) content += makePair(i * 2, i + 1);
    writeFileSync(conv6Transcript, content);
    const stop4 = await handleHookEvent(
      "stop",
      { conversationId: "conv-smart-6", cwd: repoDir, transcriptPath: conv6Transcript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    assert.deepEqual(stop4, {}, "4 routine turns stay below smartBatchTurns=6");
    assert.equal(listPendingBatchesSync(paths, project.key).length, 1);

    for (let i = 4; i < 6; i += 1) content += makePair(i * 2, i + 1);
    writeFileSync(conv6Transcript, content);
    const stop6 = await handleHookEvent(
      "stop",
      { conversationId: "conv-smart-6", cwd: repoDir, transcriptPath: conv6Transcript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    assert.equal(stop6.decision, "continue", "4 deferred + 2 new turns must trigger smart_batch_turns");
    const after6 = listPendingBatchesSync(paths, project.key);
    assert.equal(after6.length, 1, "deferred batch absorbed into single consolidated dispatched batch");
    assert.equal(after6[0].turns.filter((t) => t.role === "user").length, 6);
    assert.ok(after6[0].dispatchedAt > 0, "dispatched batch stamped with dispatchedAt");

    // 2. In-flight dispatched batch is protected when pendingMaxBatches=1 and another conversation queues
    await savePendingExtract(
      paths,
      project,
      { conversationId: "conv-other", trigger: "deep_work_turn", turns: [{ role: "user", stepIndex: 0, content: "other" }] },
      { pendingMaxBatches: 1, pendingMaxAgeDays: 14 },
    );
    const idsAfterPrune = listPendingBatchesSync(paths, project.key).map((b) => b.batchId);
    assert.ok(idsAfterPrune.includes(after6[0].batchId), "in-flight dispatched batch must not be evicted by pendingMaxBatches");

    // 3. Late background task completion arriving after original user turn dequeued is NOT dropped as no_user_turns
    writeFileSync(paths.configFile, JSON.stringify({ stopFallback: "off", deepWorkSteps: 6 }));
    const bgTranscript = join(root, "bg_late.jsonl");
    const part1 =
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nRun full swift test and publish v0.2.3 to harbor server now.\n</USER_REQUEST>",
      }) +
      step(1, {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "./scripts/release.sh publish" } }],
      }) +
      step(2, {
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: "Tool is running as a background task with task id: conv-bg/task-1\nTask Description: publish",
      }) +
      step(3, { source: "MODEL", type: "GENERIC", content: "wait 1" }) +
      step(4, { source: "MODEL", type: "GENERIC", content: "wait 2" }) +
      step(5, { source: "MODEL", type: "GENERIC", content: "wait 3" }) +
      step(6, {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Started release publish in the background; I will report back once harbor verification completes.",
      });
    writeFileSync(bgTranscript, part1);
    await handleHookEvent(
      "stop",
      { conversationId: "conv-bg", cwd: repoDir, transcriptPath: bgTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    const beforeLate = listPendingBatchesSync(paths, project.key).length;

    const part2 =
      part1 +
      step(7, {
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content:
          '<SYSTEM_MESSAGE>\n[Message] sender=conv-bg/task-1 content=Task id "conv-bg/task-1" finished with result:\nCommand exited with code 0.\n\nCommand output:\nPublished v0.2.3 to harbor successfully!\n</SYSTEM_MESSAGE>',
      }) +
      step(8, { source: "MODEL", type: "GENERIC", content: "verify 1" }) +
      step(9, { source: "MODEL", type: "GENERIC", content: "verify 2" }) +
      step(10, { source: "MODEL", type: "GENERIC", content: "verify 3" }) +
      step(11, { source: "MODEL", type: "GENERIC", content: "verify 4" }) +
      step(12, {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Background release publish finished with exit 0 and v0.2.3 is now live on harbor.",
      });
    writeFileSync(bgTranscript, part2);
    await handleHookEvent(
      "stop",
      { conversationId: "conv-bg", cwd: repoDir, transcriptPath: bgTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    const afterLateBatches = listPendingBatchesSync(paths, project.key);
    assert.equal(afterLateBatches.length, beforeLate + 1, "late background completion must be queued instead of dropped");
    const lateBatch = afterLateBatches[afterLateBatches.length - 1];
    assert.ok(lateBatch.turns.some((t) => t.role === "tool" && /Published v0\.2\.3/.test(t.content)));

    // 4. Topic write followed by project work AND a trailing user-scope write uses lastProjectWriteStep and never sets lastExtractAt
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
    const beforeSplitCount = listPendingBatchesSync(paths, project.key).length;
    await handleHookEvent(
      "stop",
      { conversationId: "conv-split", cwd: repoDir, transcriptPath: splitTranscript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    const afterSplit = listPendingBatchesSync(paths, project.key);
    assert.equal(afterSplit.length, beforeSplitCount + 1, "work between topic write and trailing user write must still be queued");
    const splitBatch = afterSplit[afterSplit.length - 1];
    assert.ok(
      splitBatch.turns.some((t) => t.role === "tool" && /Finished release target/.test(t.content)),
      "straddling run_command result from the same PLANNER_RESPONSE as memory_write must be preserved",
    );
    const meta = readJsonSync(getProjectPaths(paths, project.key).metaFile, {});
    assert.equal(meta.lastExtractAt || 0, 0, "Stop recordSessionActivity after MCP writes must NOT stamp lastExtractAt");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy user.md is read seamlessly and migrated to canonical USER.md on write", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-user-md-migrate-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);

    writeFileSync(join(dataDir, "user.md"), "# User\n- Legacy lowercase preference.\n");

    const startOut = await handleHookEvent("session-start", { conversationId: "u1", cwd: repoDir }, { env });
    assert.match(startOut.injectSteps?.[0]?.systemMessage?.systemMessage || "", /Legacy lowercase preference/);

    await applyMemoryPatch(paths, project, { user_append: "- Migrated uppercase bullet." });
    const entries = readdirSync(dataDir);
    assert.ok(entries.includes("USER.md"), `expected canonical USER.md in ${entries}`);
    assert.ok(!entries.includes("user.md"), `legacy user.md should be migrated, got ${entries}`);
    const body = readFileSync(paths.userFile, "utf8");
    assert.match(body, /Legacy lowercase preference/);
    assert.match(body, /Migrated uppercase bullet/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("v0.4.1 desktop-inline mode: zero-interruption Stop, atomic inline-sync PreInvocation with retry cooldown & prune protection, in-turn nudge, and non-intrusive SessionStart", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-inline-mode-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    const proj = getProjectPaths(paths, project.key);

    await applyMemoryPatch(paths, project, {
      memory_md: "# Project\n- Base convention.",
      topics: [
        { file: "t1.md", action: "write", description: "Topic 1", content: "# T1\n- one" },
        { file: "t2.md", action: "write", description: "Topic 2", content: "# T2\n- two" },
      ],
    });
    // Mark Auto Dream due (6 sessions, 2 topics)
    writeFileSync(
      proj.metaFile,
      JSON.stringify({ key: project.key, name: project.name, sessionsSinceDream: 6, lastDreamAt: 0 }),
    );

    // 1. SessionStart in default desktop-inline mode (no pending yet): shows non-intrusive Auto Dream Ready note (NO subagent prompt!)
    const ssNoPending = await handleHookEvent(
      "session-start",
      { conversationId: "s-inline-1", cwd: repoDir },
      { env, detectBackend: () => null },
    );
    const ssNoPendingMsg = ssNoPending.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(ssNoPendingMsg, /## Maintenance Note: Auto Dream Ready/);
    assert.match(ssNoPendingMsg, /Do \*\*NOT\*\* launch a background subagent automatically/);
    assert.doesNotMatch(ssNoPendingMsg, /invoke_subagent/);

    // 1b. When a headless backend (e.g. agy-cli) is active, SessionStart suppresses Auto Dream subagent hints completely
    //     and hands the due Dream to a background worker (stubbed here: a test must never launch the real one).
    const ssHeadlessSpawned = [];
    const ssHeadless = await handleHookEvent(
      "session-start",
      { conversationId: "s-headless-1", cwd: repoDir },
      { env, detectBackend: () => "agy-cli", spawnWorker: (_paths, payload) => ssHeadlessSpawned.push(payload) },
    );
    const ssHeadlessMsg = ssHeadless.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.doesNotMatch(ssHeadlessMsg, /Auto Dream/);
    assert.doesNotMatch(ssHeadlessMsg, /invoke_subagent/);
    assert.deepEqual(ssHeadlessSpawned.map((p) => p.mode), ["dream"]);

    // 2. Stop hook queues a deep-work turn with secret & closing-tag payload silently (returns {}, zero interruption)
    const turn1Transcript = join(root, "conv_inline.jsonl");
    const turn1Content =
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nDeploy release to harbor and test </antigravity-mem> with token sk-proj-1234567890abcdefghijklmnop.\n</USER_REQUEST>",
      }) +
      step(1, {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "./scripts/release.sh publish" } }],
      }) +
      step(2, { source: "MODEL", type: "GENERIC", content: "Command exited with code 0.\n\nCommand output:\nPublished v0.4.1" }) +
      step(3, { source: "MODEL", type: "GENERIC", content: "step 3" }) +
      step(4, { source: "MODEL", type: "GENERIC", content: "step 4" }) +
      step(5, { source: "MODEL", type: "GENERIC", content: "step 5" }) +
      step(6, { source: "MODEL", type: "GENERIC", content: "step 6" }) +
      step(7, { source: "MODEL", type: "GENERIC", content: "step 7" }) +
      step(8, { source: "MODEL", type: "GENERIC", content: "step 8" }) +
      step(9, { source: "MODEL", type: "GENERIC", content: "step 9" }) +
      step(10, {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Published v0.4.1 to harbor successfully after running release script.",
      });
    writeFileSync(turn1Transcript, turn1Content);

    const stopOut = await handleHookEvent(
      "stop",
      { conversationId: "conv-inline", cwd: repoDir, transcriptPath: turn1Transcript, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    assert.deepEqual(stopOut, {}, "default desktop-inline Stop must never force continuation");
    const queuedAfterStop = listPendingBatchesSync(paths, project.key);
    assert.equal(queuedAfterStop.length, 1);
    const b1Id = queuedAfterStop[0].batchId;

    // 3. SessionStart while pending exists suppresses both subagent Pending Sync hint AND Auto Dream Ready (serialization)
    const ssWithPending = await handleHookEvent(
      "session-start",
      { conversationId: "s-inline-2", cwd: repoDir },
      { env, detectBackend: () => null },
    );
    const ssWithPendingMsg = ssWithPending.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.doesNotMatch(ssWithPendingMsg, /Pending Memory Sync/);
    assert.doesNotMatch(ssWithPendingMsg, /Auto Dream/);

    // 4. Concurrent PreInvocation on next user turn: EXACTLY ONE conversation claims b1, with redaction & tag escaping!
    const turn2TranscriptA = join(root, "conv_inline_2a.jsonl");
    const turn2TranscriptB = join(root, "conv_inline_2b.jsonl");
    writeFileSync(
      turn2TranscriptA,
      turn1Content + step(11, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nNow check tests\n</USER_REQUEST>" }),
    );
    writeFileSync(
      turn2TranscriptB,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nAnother chat checking status\n</USER_REQUEST>" }),
    );

    const [preA, preB] = await Promise.all([
      handleHookEvent(
        "pre-invocation",
        { conversationId: "conv-inline", cwd: repoDir, invocationNum: 0, transcriptPath: turn2TranscriptA },
        { env, detectBackend: () => null },
      ),
      handleHookEvent(
        "pre-invocation",
        { conversationId: "conv-inline-other", cwd: repoDir, invocationNum: 0, transcriptPath: turn2TranscriptB },
        { env, detectBackend: () => null },
      ),
    ]);
    const preMsgs = [
      preA.injectSteps?.[0]?.systemMessage?.systemMessage || "",
      preB.injectSteps?.[0]?.systemMessage?.systemMessage || "",
    ];
    const inlineClaimers = preMsgs.filter((m) => m.includes('<antigravity-mem kind="inline-sync"'));
    assert.equal(inlineClaimers.length, 1, "only ONE concurrent PreInvocation may claim the pending batch");
    assert.ok(inlineClaimers[0].includes(`batchId="${b1Id}"`), "inline-sync must include exact batchId");
    assert.doesNotMatch(inlineClaimers[0], /sk-proj-1234567890/, "secrets must stay redacted");
    // Only the final closing </antigravity-mem> tag should exist (embedded one must be escaped)
    assert.equal(inlineClaimers[0].match(/<\/antigravity-mem>/g)?.length, 1, "embedded closing tag must be escaped");
    assert.match(inlineClaimers[0], /Do \*\*NOT\*\* launch a subagent/);

    // 5. Freshly claimed batch respects retryCooldownMinutes (not re-injected immediately) and is protected from prune
    const turn3TranscriptB = join(root, "conv_inline_3b.jsonl");
    writeFileSync(
      turn3TranscriptB,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nAnother chat checking status\n</USER_REQUEST>" }) +
        step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "ok" }) +
        step(2, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nFollow up right away\n</USER_REQUEST>" }),
    );
    const retryImmediate = await handleHookEvent(
      "pre-invocation",
      { conversationId: "conv-inline-other", cwd: repoDir, invocationNum: 0, transcriptPath: turn3TranscriptB },
      { env, detectBackend: () => null },
    );
    assert.doesNotMatch(
      retryImmediate.injectSteps?.[0]?.systemMessage?.systemMessage || "",
      /kind="inline-sync"/,
      "un-cleared batch must respect retryCooldownMinutes instead of spamming back-to-back turns",
    );

    await savePendingExtract(
      paths,
      project,
      { conversationId: "conv-extra", trigger: "deep_work_turn", turns: [{ role: "user", stepIndex: 0, content: "extra batch" }] },
      { pendingMaxBatches: 1, pendingMaxAgeDays: 14 },
    );
    const idsAfterPrune = listPendingBatchesSync(paths, project.key).map((b) => b.batchId);
    assert.ok(idsAfterPrune.includes(b1Id), "freshly inline-claimed batch must be protected from pendingMaxBatches pruning");

    // 6. In-turn anti-forget nudge fires ONCE at invocationNum >= 8 even if a clearPending drain happened at invocation 0,
    //    and skips when a direct (non-clearPending) memory_write occurred in the turn.
    const deepTurnWithDrainOnly = join(root, "deep_drain.jsonl");
    writeFileSync(
      deepTurnWithDrainOnly,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nInvestigate build failure\n</USER_REQUEST>" }) +
        step(1, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"antigravity-mem_memory"',
                ToolName: '"memory_write"',
                Arguments: JSON.stringify({ scope: "topic", topic: "old.md", content: "old", batchId: b1Id, clearPending: true }),
              },
            },
          ],
        }) +
        step(2, { source: "MODEL", type: "GENERIC", content: '{"ok": true, "scope": "topic", "clearedPending": true}' }),
    );
    const nudge7 = await handleHookEvent(
      "pre-invocation",
      { conversationId: "conv-nudge-1", cwd: repoDir, invocationNum: 7, transcriptPath: deepTurnWithDrainOnly },
      { env, detectBackend: () => null },
    );
    assert.doesNotMatch(nudge7.injectSteps?.[0]?.systemMessage?.systemMessage || "", /kind="nudge"/);

    const nudge8 = await handleHookEvent(
      "pre-invocation",
      { conversationId: "conv-nudge-1", cwd: repoDir, invocationNum: 8, transcriptPath: deepTurnWithDrainOnly },
      { env, detectBackend: () => null },
    );
    assert.match(nudge8.injectSteps?.[0]?.systemMessage?.systemMessage || "", /<antigravity-mem kind="nudge"/);

    // Repeating at invocationNum=9 in the SAME user turn must NOT nudge again
    const nudge9 = await handleHookEvent(
      "pre-invocation",
      { conversationId: "conv-nudge-1", cwd: repoDir, invocationNum: 9, transcriptPath: deepTurnWithDrainOnly },
      { env, detectBackend: () => null },
    );
    assert.doesNotMatch(nudge9.injectSteps?.[0]?.systemMessage?.systemMessage || "", /kind="nudge"/);

    // If a direct memory_write (clearPending not true) already happened in the turn, nudge is skipped
    const deepTurnWithDirectWrite = join(root, "deep_direct.jsonl");
    writeFileSync(
      deepTurnWithDirectWrite,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nFix and remember deploy\n</USER_REQUEST>" }) +
        step(1, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"antigravity-mem_memory"',
                ToolName: '"memory_write"',
                Arguments: JSON.stringify({ scope: "topic", topic: "deploy.md", content: "verified deploy" }),
              },
            },
          ],
        }) +
        step(2, { source: "MODEL", type: "GENERIC", content: '{"ok": true, "scope": "topic", "clearedPending": false}' }),
    );
    const skippedNudge = await handleHookEvent(
      "pre-invocation",
      { conversationId: "conv-nudge-2", cwd: repoDir, invocationNum: 8, transcriptPath: deepTurnWithDirectWrite },
      { env, detectBackend: () => null },
    );
    assert.doesNotMatch(skippedNudge.injectSteps?.[0]?.systemMessage?.systemMessage || "", /kind="nudge"/);

    // 7. A deep turn that was already nudged in-turn is not queued again just for being deep (the main model has
    //    answered that question with full context); the same turn without a nudge, or with an explicit "remember"
    //    request, still queues.
    const deepTurn = (ask) => {
      let text = step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${ask}\n</USER_REQUEST>` });
      for (let i = 1; i <= 11; i += 2) {
        text +=
          step(i, { source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: `make stage-${i}` } }] }) +
          step(i + 1, { source: "MODEL", type: "GENERIC", content: "Command exited with code 0.\n\nCommand output:\nok" });
      }
      const midTurn = text;
      const finished = text + step(13, { source: "MODEL", type: "PLANNER_RESPONSE", content: "All six build stages passed and the artefact was uploaded to the staging bucket." });
      return { midTurn, finished };
    };
    const runDeepTurn = async (conversationId, ask, { nudge }) => {
      const file = join(root, `${conversationId}.jsonl`);
      const turn = deepTurn(ask);
      if (nudge) {
        writeFileSync(file, turn.midTurn);
        const pre = await handleHookEvent(
          "pre-invocation",
          { conversationId, cwd: repoDir, invocationNum: 8, transcriptPath: file },
          { env, detectBackend: () => null },
        );
        assert.match(pre.injectSteps?.[0]?.systemMessage?.systemMessage || "", /kind="nudge"/);
      }
      writeFileSync(file, turn.finished);
      const before = listPendingBatchesSync(paths, project.key).length;
      const out = await handleHookEvent(
        "stop",
        { conversationId, cwd: repoDir, transcriptPath: file, terminationReason: "NO_TOOL_CALL" },
        { env, detectBackend: () => null },
      );
      assert.deepEqual(out, {});
      return listPendingBatchesSync(paths, project.key).length - before;
    };
    const plainAsk = "Run the full staged build for the release branch and upload the artefact.";
    assert.equal(await runDeepTurn("conv-nudged", plainAsk, { nudge: true }), 0, "nudged deep turn must not be queued again");
    const nudgedCursor = readJsonSync(cursorPathFor(paths, "conv-nudged"), {});
    assert.equal(nudgedCursor.lastStep, 13);
    assert.deepEqual(nudgedCursor.pendingTurns, []);
    assert.equal(await runDeepTurn("conv-not-nudged", plainAsk, { nudge: false }), 1, "un-nudged deep turn still queues");
    assert.equal(
      await runDeepTurn("conv-nudged-remember", `记住：${plainAsk}`, { nudge: true }),
      1,
      "an explicit remember request queues even when the turn was nudged",
    );

    // 8. With a headless backend the queue is left for the background worker: nothing is injected into the user's
    //    turn, although the very same request without a backend does get the inline-sync block.
    const freshAsk = join(root, "conv_fresh_ask.jsonl");
    writeFileSync(
      freshAsk,
      step(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nRename the helper\n</USER_REQUEST>" }),
    );
    const claimedBefore = listPendingBatchesSync(paths, project.key).filter((b) => b.inlineClaimedAt).length;
    const preHeadless = await handleHookEvent(
      "pre-invocation",
      { conversationId: "conv-fresh-headless", cwd: repoDir, invocationNum: 0, transcriptPath: freshAsk },
      { env, detectBackend: () => "agy-cli" },
    );
    assert.doesNotMatch(preHeadless.injectSteps?.[0]?.systemMessage?.systemMessage || "", /kind="inline-sync"/);
    assert.equal(listPendingBatchesSync(paths, project.key).filter((b) => b.inlineClaimedAt).length, claimedBefore);
    const preInline = await handleHookEvent(
      "pre-invocation",
      { conversationId: "conv-fresh-inline", cwd: repoDir, invocationNum: 0, transcriptPath: freshAsk },
      { env, detectBackend: () => null },
    );
    assert.match(preInline.injectSteps?.[0]?.systemMessage?.systemMessage || "", /kind="inline-sync"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("v0.4.3 review regressions: clearPending drain does not hide current turn, single-turn truncation & maxChars budget, locked claim/delete, headless Auto Dream dispatch, and v0.4.0 manual-only migration", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-v043-regressions-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    const proj = getProjectPaths(paths, project.key);

    // 1. [P1] Historical `memory_write(clearPending=true)` in Turn 2 must NOT suppress Stop extraction of Turn 2's own remember request!
    const drainThenWork = join(root, "drain_then_work.jsonl");
    writeFileSync(
      drainThenWork,
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n记住：当前回合的新规范是生产发布必须先跑 smoke-test.sh。\n</USER_REQUEST>",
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
        step(2, {
          source: "MODEL",
          type: "GENERIC",
          content: '{"ok": true, "scope": "topic", "clearedPending": true, "batchId": "1796000000000-old11111"}',
        }) +
        step(3, {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "好的，已记下 smoke-test.sh 规范。",
        }),
    );
    await handleHookEvent(
      "stop",
      { conversationId: "conv-drain-t2", cwd: repoDir, transcriptPath: drainThenWork, terminationReason: "NO_TOOL_CALL" },
      { env, detectBackend: () => null },
    );
    const queuedAfterDrain = listPendingBatchesSync(paths, project.key);
    assert.equal(queuedAfterDrain.length, 1, "clearPending drain of old batch must NOT skip queueing current turn");
    assert.ok(queuedAfterDrain[0].turns.some((t) => /smoke-test\.sh/.test(t.content)));
    await clearPendingExtract(paths, project.key);

    // 2. [P2 & P3] Single-turn clipping triggers Truncated + memory_read requirement, and small maxChars scales claimed count & respects budget
    const longToolContent = `$ ./scripts/deploy.sh --region cn-hangzhou ${"--flag-val=1234567890 ".repeat(40)} → exit 0`;
    const bLong = await savePendingExtract(paths, project, {
      conversationId: "c-long",
      trigger: "deep_work_turn",
      turns: [{ role: "tool", stepIndex: 1, content: longToolContent }],
    });
    const b2 = await savePendingExtract(paths, project, {
      conversationId: "c-2",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 2, content: "x".repeat(350) }],
    });
    const b3 = await savePendingExtract(paths, project, {
      conversationId: "c-3",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 3, content: "y".repeat(350) }],
    });

    // Small maxChars=600 claims at most 1 batch (not 3!)
    const smallClaim = await claimInlinePendingBatches(paths, project, {
      inlineSync: { enabled: true, maxBatchesPerTurn: 3, maxChars: 600, retryCooldownMinutes: 10 },
    });
    assert.equal(smallClaim.claimed.length, 1, "maxChars=600 must reduce claimed batches instead of overflowing");
    assert.equal(smallClaim.remainingCount, 2);

    // Even when 3 batches are passed directly to buildInlineSyncBlock with maxChars=600, the excerpt body strictly obeys maxChars!
    const all3 = listPendingBatchesSync(paths, project.key);
    const blockSingleClip = buildInlineSyncBlock(project, [all3[0]], { maxChars: 3600 });
    assert.match(blockSingleClip, /Truncated — inspect full batch before clearing/);
    assert.match(blockSingleClip, /call `memory_read\(scope="pending"/);

    const blockSmallAll3 = buildInlineSyncBlock(project, all3, { maxChars: 600 });
    const excerptBody = blockSmallAll3.split("\n\n").slice(1, -1).join("\n\n");
    assert.ok(excerptBody.length <= 600, `batch excerpt body must strictly respect maxChars=600 (got ${excerptBody.length})`);
    assert.equal(blockSmallAll3.match(/Truncated — inspect full batch before clearing/g)?.length, 3);

    // 3. [P2] Concurrent claim + clearPendingExtract must NEVER resurrect deleted batch
    await clearPendingExtract(paths, project.key);
    const bRace = await savePendingExtract(paths, project, {
      conversationId: "c-race",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "race test batch" }],
    });
    await Promise.all([
      claimInlinePendingBatches(paths, project, { inlineSync: { enabled: true, maxBatchesPerTurn: 3, maxChars: 3600 } }),
      clearPendingExtract(paths, project.key, bRace.batchId),
    ]);
    // After a delete completes under the same lock, wait and verify whether delete won cleanly (if claim ran first, delete removed it; if delete ran first, claim saw empty list)
    assert.equal(
      listPendingBatchesSync(paths, project.key).some((b) => b.batchId === bRace.batchId),
      false,
      "deleted pending batch must never be resurrected by concurrent claimInlinePendingBatches",
    );

    // 4. [P2] Headless mode dispatches standalone Auto Dream in SessionStart AND stop_already_saved_via_mcp
    await applyMemoryPatch(paths, project, {
      memory_md: "# Project\n- Base rule.",
      topics: [
        { file: "a.md", action: "write", description: "A", content: "# A\n- one" },
        { file: "b.md", action: "write", description: "B", content: "# B\n- two" },
      ],
    });
    writeFileSync(
      proj.metaFile,
      JSON.stringify({ key: project.key, name: project.name, sessionsSinceDream: 6, lastDreamAt: 0 }),
    );
    const spawned = [];
    const fakeSpawn = (_p, payload) => spawned.push(payload);
    await handleHookEvent(
      "session-start",
      { conversationId: "s-dream-1", cwd: repoDir },
      { env, detectBackend: () => "agy-cli", spawnWorker: fakeSpawn },
    );
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].mode, "dream", "SessionStart in headless mode must dispatch standalone dream when due");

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
      { env, detectBackend: () => "agy-cli", spawnWorker: fakeSpawn },
    );
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].mode, "dream", "stop_already_saved_via_mcp in headless mode must dispatch standalone dream when due");

    // 5. [P2] Legacy v0.4.0 explicit manual-only config migrates cleanly (keeps inlineSync.enabled = false)
    writeFileSync(
      paths.configFile,
      JSON.stringify({ stopFallback: "off", pendingHintOnSessionStart: false }),
    );
    assert.equal(loadConfig(env).config.inlineSync.enabled, false, "v0.4.0 explicit manual-only config must stay manual");

    // Explicit inlineSync.enabled: true still overrides it
    writeFileSync(
      paths.configFile,
      JSON.stringify({ stopFallback: "off", pendingHintOnSessionStart: false, inlineSync: { enabled: true } }),
    );
    assert.equal(loadConfig(env).config.inlineSync.enabled, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
