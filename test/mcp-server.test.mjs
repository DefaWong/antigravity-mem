import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getPaths } from "../src/config.mjs";
import { handleRpcMessage } from "../src/mcp-server.mjs";
import { resolveProject } from "../src/project.mjs";
import { getProjectPaths, savePendingExtract } from "../src/store.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

test("MCP JSON-RPC protocol handles initialize, notifications, ping, tools/list, per-batch pending, and full CRUD lifecycle", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-mem-mcp-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "demo-app");
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);

    // 1. Handshake & protocol basics
    const init = await handleRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      { env },
    );
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "antigravity-mem");

    assert.equal(await handleRpcMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, { env }), null);
    assert.deepEqual((await handleRpcMessage({ jsonrpc: "2.0", id: 2, method: "ping" }, { env })).result, {});

    const listed = await handleRpcMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { env });
    assert.deepEqual(
      listed.result.tools.map((t) => t.name),
      ["memory_status", "memory_read", "memory_search", "memory_write", "memory_delete", "memory_dream_snapshot"],
    );

    const callToolRaw = async (name, args) =>
      handleRpcMessage({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name, arguments: args } }, { env });

    const callTool = async (name, args) => {
      const res = await callToolRaw(name, args);
      assert.ok(!res.result.isError, res.result.content?.[0]?.text);
      return JSON.parse(res.result.content[0].text);
    };

    // 2. Per-batch pending queue: clearing batch 1 preserves batch 2!
    const b1 = await savePendingExtract(paths, project, {
      conversationId: "conv-1",
      trigger: "explicit_remember_intent",
      turns: [{ role: "user", stepIndex: 0, content: "Remember: always run pnpm test" }],
    });
    const b2 = await savePendingExtract(paths, project, {
      conversationId: "conv-2",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "Staging server is box-staging-2" }],
    });

    const pendingAll = await callTool("memory_read", { scope: "pending", cwd: repoDir });
    assert.equal(pendingAll.batchCount, 2);
    assert.equal(pendingAll.pending.turns.length, 2);

    const pendingB1 = await callTool("memory_read", { scope: "pending", batchId: b1.batchId, cwd: repoDir });
    assert.equal(pendingB1.pending.turns.length, 1);
    assert.match(pendingB1.pending.turns[0].content, /pnpm test/);

    await callTool("memory_write", {
      scope: "user",
      content: "# User\n- Prefers TypeScript strict mode.",
      cwd: repoDir,
    });
    await callTool("memory_write", {
      scope: "project",
      content: "# Project\n- Run `pnpm test` (ignore sk-proj-1234567890abcdefghijklmnop).",
      cwd: repoDir,
      batchId: b1.batchId,
      clearPending: true,
    });

    // Batch 1 is cleared, batch 2 MUST still exist!
    const afterB1 = await callTool("memory_read", { scope: "pending", cwd: repoDir });
    assert.equal(afterB1.hasPending, true);
    assert.equal(afterB1.batchCount, 1);
    assert.deepEqual(afterB1.batchIds, [b2.batchId]);

    // Clear batch 2 explicitly via memory_delete
    await callTool("memory_delete", { scope: "pending", batchId: b2.batchId, cwd: repoDir });
    assert.equal((await callTool("memory_read", { scope: "pending", cwd: repoDir })).hasPending, false);

    // 3. Topic writes + strict mode validation
    await callTool("memory_write", {
      scope: "topic",
      topic: "debugging.md",
      content: "# Debugging\n- Port 5387 is default LS port.",
      cwd: repoDir,
    });
    await callTool("memory_write", {
      scope: "topic",
      topic: "debugging.md",
      mode: "append",
      content: "- Check antigravity-mem.jsonl for hook traces.",
      cwd: repoDir,
    });

    // Invalid mode (e.g. typo "apend") must fail with isError:true and NOT clobber the file!
    const badMode = await callToolRaw("memory_write", {
      scope: "topic",
      topic: "debugging.md",
      mode: "apend",
      content: "SHOULD NOT OVERWRITE",
      cwd: repoDir,
    });
    assert.equal(badMode.result.isError, true);
    assert.match(badMode.result.content[0].text, /Invalid mode/);

    const topicRead = await callTool("memory_read", { scope: "topic", topic: "debugging.md", cwd: repoDir });
    assert.match(topicRead.content, /Port 5387/);
    assert.match(topicRead.content, /antigravity-mem\.jsonl/);
    assert.doesNotMatch(topicRead.content, /SHOULD NOT OVERWRITE/);

    // 4. Read & verify redaction + Search
    const projRead = await callTool("memory_read", { scope: "project", cwd: repoDir });
    assert.match(projRead.content, /pnpm test/);
    assert.doesNotMatch(projRead.content, /sk-proj-/);
    assert.deepEqual(projRead.topics, ["debugging.md"]);

    const searchRes = await callTool("memory_search", { query: "5387", cwd: repoDir });
    assert.equal(searchRes.count, 1);
    assert.equal(searchRes.hits[0].topic, "debugging.md");

    // 5. Dream snapshot + completion
    const snap = await callTool("memory_dream_snapshot", { cwd: repoDir });
    assert.equal(existsSync(join(snap.snapshotDir, "MEMORY.md")), true);
    await callTool("memory_dream_snapshot", { cwd: repoDir, complete: true });

    const status = await callTool("memory_status", { cwd: repoDir });
    assert.equal(status.project.sessionsSinceDream, 0);
    assert.equal(status.project.pendingBatchesCount, 0);

    // 6. Delete matching line & delete topic file
    const delLine = await callTool("memory_delete", { scope: "topic", topic: "debugging.md", matchText: "5387", cwd: repoDir });
    assert.equal(delLine.removed, 1);
    const delTopic = await callTool("memory_delete", { scope: "topic", topic: "debugging.md", cwd: repoDir });
    assert.equal(delTopic.deletedFile, true);
    assert.equal((await callTool("memory_read", { scope: "topic", topic: "debugging.md", cwd: repoDir })).exists, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP enforces excludePaths and blocks symlink escapes outside dataDir", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-mem-sec-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "normal-repo");
    const excludedDir = join(root, "private-repo");
    const externalSecret = join(root, "outside-secret.txt");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(excludedDir, { recursive: true });
    writeFileSync(externalSecret, "TOP_SECRET_OUTSIDE\n");
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ excludePaths: [excludedDir] }));

    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    const projPaths = getProjectPaths(paths, project.key);
    mkdirSync(projPaths.topicsDir, { recursive: true });
    symlinkSync(externalSecret, join(projPaths.topicsDir, "escape.md"));

    const callToolRaw = async (name, args) =>
      handleRpcMessage({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name, arguments: args } }, { env });

    // 1. Symlink escape blocked on read, write, and delete; external file untouched
    const symRead = await callToolRaw("memory_read", { scope: "topic", topic: "escape.md", cwd: repoDir });
    assert.equal(symRead.result.isError, true);
    assert.match(symRead.result.content[0].text, /symlink/i);

    const symWrite = await callToolRaw("memory_write", {
      scope: "topic",
      topic: "escape.md",
      content: "overwrite attempt",
      cwd: repoDir,
    });
    assert.equal(symWrite.result.isError, true);

    const symDel = await callToolRaw("memory_delete", { scope: "topic", topic: "escape.md", cwd: repoDir });
    assert.equal(symDel.result.isError, true);
    assert.equal(readFileSync(externalSecret, "utf8"), "TOP_SECRET_OUTSIDE\n");

    // 2. Excluded workspace rejected for write and dream snapshot
    const exWrite = await callToolRaw("memory_write", {
      scope: "project",
      content: "should be blocked",
      cwd: excludedDir,
    });
    assert.equal(exWrite.result.isError, true);
    assert.match(exWrite.result.content[0].text, /excludePaths/);

    const exDream = await callToolRaw("memory_dream_snapshot", { cwd: excludedDir });
    assert.equal(exDream.result.isError, true);

    const exStatus = await callToolRaw("memory_status", { cwd: excludedDir });
    assert.equal(JSON.parse(exStatus.result.content[0].text).project.excluded, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP server stdio framing speaks clean newline-delimited JSON-RPC over child stdin/stdout (including via symlink)", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-mem-stdio-"));
  try {
    const symlinkPluginDir = join(root, "linked-plugin");
    symlinkSync(join(__dirname, ".."), symlinkPluginDir, "dir");
    const linkedEntry = join(symlinkPluginDir, "src", "mcp-server.mjs");

    const child = spawn(process.execPath, [linkedEntry], {
      env: { ...process.env, ANTIGRAVITY_MEM_DATA_DIR: join(root, "data") },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const lines = [];
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (buffer.includes("\n")) {
        const idx = buffer.indexOf("\n");
        lines.push(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    child.stdin.end();

    await new Promise((resolveExit) => child.on("close", resolveExit));

    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).id, 1);
    assert.equal(JSON.parse(lines[1]).id, 2);
    assert.equal(JSON.parse(lines[1]).result.tools.length, 6);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP memory_write avoids cross-conversation attribution, separates lastMcpWriteAt/lastExtractAt, returns governance hints, and surfaces backlog warnings", async () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-mem-gov-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    // Pin backend to unconfigured openai-compat so host `agy` CLI installation never affects this test.
    writeFileSync(
      join(dataDir, "config.json"),
      JSON.stringify({ backend: "openai-compat", stopFallback: "off", pendingHintOnSessionStart: true }),
    );

    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);

    const callTool = async (name, args) => {
      const res = await handleRpcMessage(
        { jsonrpc: "2.0", id: 30, method: "tools/call", params: { name, arguments: args } },
        { env },
      );
      assert.ok(!res.result.isError, res.result.content?.[0]?.text);
      return JSON.parse(res.result.content[0].text);
    };

    // Pending batch belongs to an unrelated concurrent conversation "other-conv"
    await savePendingExtract(paths, project, {
      conversationId: "other-conv",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "work in other conv" }],
    });

    // Proactive write WITHOUT batchId must NOT borrow "other-conv" or set lastExtractAt
    const firstWrite = await callTool("memory_write", {
      scope: "topic",
      topic: "deploy.md",
      description: "Harbor BFF deployment",
      content: "# Deploy\n- ssh harbor",
      cwd: repoDir,
    });
    assert.equal(firstWrite.hint, undefined);

    const meta = JSON.parse(readFileSync(getProjectPaths(paths, project.key).metaFile, "utf8"));
    assert.deepEqual(meta.countedSessions, [], "must not misattribute another conversation's pending conversationId");
    assert.ok(meta.lastMcpWriteAt > 0);
    assert.equal(meta.lastExtractAt, 0, "proactive write without clearPending must not overwrite lastExtractAt");

    // Appending a new ## heading without updating description returns a governance hint
    const appendNoDesc = await callTool("memory_write", {
      scope: "topic",
      topic: "deploy.md",
      mode: "append",
      content: "## Release & Signing\n- ./scripts/release.sh publish",
      cwd: repoDir,
    });
    assert.match(appendNoDesc.hint, /without updating `description`/);

    // Appending WITH concise updated description returns no hint
    const appendWithDesc = await callTool("memory_write", {
      scope: "topic",
      topic: "deploy.md",
      mode: "append",
      description: "Harbor 部署与发版签名 (deploy / release.sh)",
      content: "- Verified release workflow",
      cwd: repoDir,
    });
    assert.equal(appendWithDesc.hint, undefined);

    // Overly long description (>110 chars) and bloated topic (>100 lines) both return anti-bloat governance hints
    const bloatWrite = await callTool("memory_write", {
      scope: "topic",
      topic: "bloated.md",
      description: "Very long topic description ".repeat(6).trim(),
      content: Array.from({ length: 105 }, (_, i) => `- item ${i}`).join("\n"),
      cwd: repoDir,
    });
    assert.match(bloatWrite.hint, /Keep descriptions under 100 chars/);
    assert.match(bloatWrite.hint, /> 100/);

    // Default Desktop config (stopFallback="off", inlineSync.enabled=true) reports extractionMode "desktop-inline"
    const inlineStatus = await callTool("memory_status", { cwd: repoDir });
    assert.equal(inlineStatus.version, "0.4.4");
    assert.equal(inlineStatus.extractionMode, "desktop-inline");
    assert.equal(inlineStatus.settings.inlineSync.enabled, true);
    assert.equal(inlineStatus.warnings.length, 0);
    assert.equal(inlineStatus.project.lastExtractAt, null);
    assert.ok(inlineStatus.project.lastMcpWriteAt);

    // With inlineSync disabled, stopFallback="off", and pendingHintOnSessionStart=true, extractionMode is "session-start-hint"
    writeFileSync(
      join(dataDir, "config.json"),
      JSON.stringify({
        backend: "openai-compat",
        stopFallback: "off",
        inlineSync: { enabled: false },
        pendingHintOnSessionStart: true,
      }),
    );
    const hintStatus = await callTool("memory_status", { cwd: repoDir });
    assert.equal(hintStatus.extractionMode, "session-start-hint");
    assert.equal(hintStatus.warnings.length, 0);

    // Turning off pendingHintOnSessionStart as well enters true manual-only mode and surfaces backlog warning
    writeFileSync(
      join(dataDir, "config.json"),
      JSON.stringify({
        backend: "openai-compat",
        stopFallback: "off",
        inlineSync: { enabled: false },
        pendingHintOnSessionStart: false,
      }),
    );
    const manualStatus = await callTool("memory_status", { cwd: repoDir });
    assert.equal(manualStatus.extractionMode, "manual-only");
    assert.equal(manualStatus.warnings.length, 1);
    assert.match(manualStatus.warnings[0], /manual-only/);

    // Batch-scoped multi-ID clearing via batchIds (empty array is a safe no-op; named IDs leave others intact)
    const extra1 = await savePendingExtract(paths, project, {
      conversationId: "conv-b1",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "batch 1" }],
    });
    const extra2 = await savePendingExtract(paths, project, {
      conversationId: "conv-b2",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "batch 2" }],
    });
    const beforeEmptyClear = (await callTool("memory_read", { scope: "pending", cwd: repoDir })).batchCount;
    await callTool("memory_delete", { scope: "pending", batchIds: [], cwd: repoDir });
    assert.equal(
      (await callTool("memory_read", { scope: "pending", cwd: repoDir })).batchCount,
      beforeEmptyClear,
      "empty batchIds array must NOT wipe all pending batches",
    );

    // [P1] Malformed non-array batchIds must fail with isError:true and NEVER wipe the queue or write the file!
    const callToolRaw = async (name, args) =>
      handleRpcMessage(
        { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name, arguments: args } },
        { env },
      );
    const badDel = await callToolRaw("memory_delete", { scope: "pending", batchIds: extra1.batchId, cwd: repoDir });
    assert.equal(badDel.result.isError, true, "string batchIds must be rejected on memory_delete");
    assert.equal((await callTool("memory_read", { scope: "pending", cwd: repoDir })).batchCount, beforeEmptyClear);

    const badWrite = await callToolRaw("memory_write", {
      scope: "topic",
      topic: "deploy.md",
      mode: "append",
      content: "- SHOULD NOT BE WRITTEN",
      cwd: repoDir,
      batchIds: extra1.batchId,
      clearPending: true,
    });
    assert.equal(badWrite.result.isError, true, "string batchIds must be rejected before writing on memory_write");
    assert.equal((await callTool("memory_read", { scope: "pending", cwd: repoDir })).batchCount, beforeEmptyClear);
    assert.doesNotMatch(
      (await callTool("memory_read", { scope: "topic", topic: "deploy.md", cwd: repoDir })).content,
      /SHOULD NOT BE WRITTEN/,
    );

    // [P2] Clearing multiple batches from distinct source conversations counts ALL source conversationIds into sessionsSinceDream
    await callTool("memory_write", {
      scope: "topic",
      topic: "deploy.md",
      mode: "append",
      content: "- Cleared extra1+extra2 in one call",
      cwd: repoDir,
      batchIds: [extra1.batchId, extra2.batchId],
      clearPending: true,
    });
    const remainingIds = (await callTool("memory_read", { scope: "pending", cwd: repoDir })).batchIds;
    assert.ok(!remainingIds.includes(extra1.batchId) && !remainingIds.includes(extra2.batchId));
    assert.equal(remainingIds.length, 1, "original unrelated pending batch must remain intact");
    const metaAfterMulti = JSON.parse(readFileSync(getProjectPaths(paths, project.key).metaFile, "utf8"));
    assert.ok(metaAfterMulti.countedSessions.includes("conv-b1"), "multi-batch clear must count conv-b1");
    assert.ok(metaAfterMulti.countedSessions.includes("conv-b2"), "multi-batch clear must count conv-b2");
    assert.equal(metaAfterMulti.sessionsSinceDream, 2);

    // [P3] Explicit backend="agy-cli" with open circuit must NOT report "fell back to headless:agy-cli"
    writeFileSync(
      join(dataDir, "config.json"),
      JSON.stringify({ backend: "agy-cli", stopFallback: "off", inlineSync: { enabled: true } }),
    );
    mkdirSync(paths.stateDir, { recursive: true });
    writeFileSync(
      paths.runnerHealthFile,
      JSON.stringify({
        "agy-cli": {
          consecutiveFailures: 2,
          lastFailedAt: Date.now(),
          lastError: "transient err",
          authFailure: false,
          modelFailure: false,
          openUntil: Date.now() + 600_000,
        },
      }),
    );
    const explicitAgyStatus = await callTool("memory_status", { cwd: repoDir });
    assert.equal(explicitAgyStatus.agyBypassed, false);
    assert.ok(
      !explicitAgyStatus.warnings.some((w) => /fell back to/.test(w)),
      `explicit backend=agy-cli must not claim fallback: ${explicitAgyStatus.warnings}`,
    );

    // Positive hook envCaps evidence (hasLsAddress + hasCsrfToken) reports headless:conversation-api even when MCP env lacks them,
    // while `internal_skipped` events from CLI subprocesses must NOT overwrite host Desktop envCaps.
    writeFileSync(
      join(dataDir, "config.json"),
      JSON.stringify({ backend: "conversation-api", stopFallback: "off", pendingHintOnSessionStart: false }),
    );
    mkdirSync(paths.logsDir, { recursive: true });
    writeFileSync(
      paths.logFile,
      [
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "info",
          component: "hook:session-start",
          event: "session_start",
          details: { envCaps: { hasLsAddress: false, hasCsrfToken: false } },
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "info",
          component: "hook:session-start",
          event: "internal_skipped",
          details: { envCaps: { hasLsAddress: true, hasCsrfToken: true } },
        }),
      ].join("\n") + "\n",
    );
    const desktopStatus = await callTool("memory_status", { cwd: repoDir });
    assert.equal(desktopStatus.hookHeadlessBackend, null, "internal_skipped envCaps must not override Desktop envCaps");

    writeFileSync(
      paths.logFile,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        level: "info",
        component: "hook:session-start",
        event: "session_start",
        details: { envCaps: { hasLsAddress: true, hasCsrfToken: true } },
      })}\n`,
    );
    const lsStatus = await callTool("memory_status", { cwd: repoDir });
    assert.equal(lsStatus.extractionMode, "headless:conversation-api");
    assert.equal(lsStatus.hookHeadlessBackend, "conversation-api");

    // A bare clearPending=true / memory_delete(scope="pending") with no ids only clears batches that were already
    // handed to an agent; batches nobody has looked at survive unless the whole queue is discarded with all=true.
    const wiped = await callTool("memory_delete", { scope: "pending", all: true, cwd: repoDir });
    assert.equal(wiped.pendingRemaining, 0);
    const unseen = await savePendingExtract(paths, project, {
      conversationId: "conv-unseen",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "never shown to any agent" }],
    });
    const handed = await savePendingExtract(paths, project, {
      conversationId: "conv-handed",
      trigger: "deep_work_turn",
      turns: [{ role: "user", stepIndex: 0, content: "shown to the agent via inline sync" }],
    });
    writeFileSync(
      handed.path,
      JSON.stringify({ ...JSON.parse(readFileSync(handed.path, "utf8")), inlineClaimedAt: Date.now() }),
    );

    const bareClear = { scope: "topic", topic: "deploy.md", mode: "append", cwd: repoDir, clearPending: true };
    const bareWrite = await callTool("memory_write", { ...bareClear, content: "- bare clearPending" });
    assert.deepEqual(bareWrite.clearedBatchIds, [handed.batchId]);
    assert.equal(bareWrite.pendingRemaining, 1);
    assert.deepEqual(
      (await callTool("memory_read", { scope: "pending", cwd: repoDir })).batchIds,
      [unseen.batchId],
      "a bare clearPending=true must never drop a batch that was not handed to an agent",
    );

    const bareWriteAgain = await callTool("memory_write", { ...bareClear, content: "- bare clearPending again" });
    assert.deepEqual(bareWriteAgain.clearedBatchIds, []);
    assert.match(bareWriteAgain.hint, /cleared nothing/);

    const bareDelete = await callTool("memory_delete", { scope: "pending", cwd: repoDir });
    assert.deepEqual(bareDelete.clearedBatchIds, []);
    assert.match(bareDelete.hint, /all=true/);
    assert.equal((await callTool("memory_read", { scope: "pending", cwd: repoDir })).batchCount, 1);

    const discardAll = await callTool("memory_delete", { scope: "pending", all: true, cwd: repoDir });
    assert.deepEqual(discardAll.clearedBatchIds, [unseen.batchId]);
    assert.equal((await callTool("memory_read", { scope: "pending", cwd: repoDir })).hasPending, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
