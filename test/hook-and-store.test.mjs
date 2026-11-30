import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, getPaths } from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { INTERNAL_SENTINEL, registerInternalSession } from "../src/internal-guard.mjs";
import { resolveProject } from "../src/project.mjs";
import {
  applyMemoryPatch,
  getProjectPaths,
  listPendingBatchesSync,
  readJsonSync,
  readPendingExtractSync,
  recordMcpWriteActivity,
  sanitizeTopicFilename,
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

    // 1. SessionStart injects user.md, MEMORY.md, and topic listing with explicit cwd parameter
    const startOut = await handleHookEvent(
      "session-start",
      { conversationId: "conv-1", cwd: repoDir },
      { env },
    );
    const injectedText = startOut.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(injectedText, /<antigravity-mem/);
    assert.match(injectedText, /Prefers concise Chinese replies/);
    assert.match(injectedText, /Use `node --test`/);
    assert.ok(
      injectedText.includes(`memory_read(scope="topic", topic="debugging.md", cwd="${project.cwd}")`),
      "topic injection must include explicit cwd",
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
    // Default stopFallback is false: returns {} (no continuation) while still queuing pending turns (not skipped as internal).
    assert.equal(DEFAULT_CONFIG.stopFallback, false);
    assert.deepEqual(notInternal, {});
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
