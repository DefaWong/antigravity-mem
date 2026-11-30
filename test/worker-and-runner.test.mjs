import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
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
import { INTERNAL_SENTINEL } from "../src/internal-guard.mjs";
import { withLock } from "../src/lock.mjs";
import { executeTool } from "../src/mcp-server.mjs";
import { resolveProject } from "../src/project.mjs";
import { runViaAgyCli } from "../src/runner/agy-cli.mjs";
import { runViaConversationApi } from "../src/runner/conversation-api.mjs";
import { getProjectPaths, readJsonSync } from "../src/store.mjs";
import { cursorPathFor, processStopJob, runAutoDreamForProject } from "../src/worker.mjs";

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

test("runViaAgyCli decodes chunked multi-byte UTF-8 and streams oversized prompts over stdin", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-auto-mem-agycli-"));
  try {
    const fakeBin = join(root, "fake-agy.mjs");
    writeFileSync(
      fakeBin,
      `#!${process.execPath}
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const pIdx = args.indexOf("-p");
const nextAfterP = pIdx >= 0 ? args[pIdx + 1] : "";
const hasArgPrompt = Boolean(nextAfterP && !nextAfterP.startsWith("-"));
const stdinData = hasArgPrompt ? "" : readFileSync(0, "utf8");
const payload = JSON.stringify({
  response: JSON.stringify({
    noop: false,
    reason: "你好🚀世界",
    memory_md: "len=" + (hasArgPrompt ? nextAfterP.length : stdinData.length) + " via=" + (hasArgPrompt ? "argv" : "stdin"),
  }),
});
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

    const hugePrompt = "a".repeat(100_000);
    const bigOut = await runViaAgyCli({
      prompt: hugePrompt,
      model: "flash",
      config: { runnerTimeoutMs: 5000 },
      binOverride: fakeBin,
    });
    const bigParsed = JSON.parse(bigOut);
    assert.equal(bigParsed.reason, "你好🚀世界");
    assert.match(bigParsed.memory_md, /len=100000 via=stdin/);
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
