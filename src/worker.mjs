#!/usr/bin/env node
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, normalizeStopFallback } from "./config.mjs";
import { isInternalInvocation } from "./internal-guard.mjs";
import { withLock } from "./lock.mjs";
import { createLogger } from "./logger.mjs";
import { isExcludedWorkspace, resolveProject } from "./project.mjs";
import { MAX_TRANSCRIPT_CHARS, buildDreamPrompt, buildExtractPromptWithMeta, parseJsonResponse } from "./prompts.mjs";
import { redactSecrets } from "./redact.mjs";
import { recordRunnerOutcome, runExtractionModel, selectBackend } from "./runner/index.mjs";
import {
  applyMemoryPatch,
  atomicWriteJson,
  clearPendingExtract,
  createDreamSnapshot,
  markDreamCompleted,
  readJsonSync,
  readMemorySnapshot,
  recordBackgroundSaveNotice,
  recordSessionActivity,
  savePendingExtract,
  selectPendingBatchesForBackground,
} from "./store.mjs";
import { extractIncrementalTurns, readOpeningUserPromptSync, resolveFullTranscriptPath } from "./transcript.mjs";

// Explicit "persist this" cues only. A bare "always use" / "never use" inside ordinary technical discussion
// ("never use var here") is not a remember request; it must open a sentence as an instruction, or come with a
// standing-scope phrase such as "from now on".
const REMEMBER_INTENT_RE =
  /记住|记一下|记下来|以后都|以后不要|别忘了|我的偏好|remember\s+(?:this|that)|don'?t\s+forget|save\s+(?:this\s+)?to\s+memory|keep\s+in\s+mind|from\s+now\s+on|going\s+forward|(?:^|[.!?。！？\n]\s*)(?:please\s+)?(?:always|never)\s+use\b/i;

export function safeId(value) {
  return String(value || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
}

export function cursorPathFor(paths, conversationId) {
  return join(paths.cursorsDir, `${safeId(conversationId)}.json`);
}

// The PreInvocation/Stop hooks own these cursor fields and may update them while a worker's model call is in flight.
const HOOK_OWNED_CURSOR_FIELDS = [
  "lastCheckpoint",
  "lastRecallStep",
  "lastNudgeUserStep",
  "nudgedUserStep",
  "recalledIds",
  "lastFallbackAt",
];

const turnKey = (t) => `${t?.role}\u0000${t?.stepIndex}\u0000${t?.content}`;

/**
 * Write a worker's view of the cursor without rolling back what a Stop hook did while the model call was in flight.
 * `known` holds the key of every pending turn this worker has seen or written; any other turn found on disk was
 * appended by a later Stop (its own turns, or ones swept from other conversations) and is kept, together with the
 * later `lastStep`.
 */
async function writeCursor(paths, cursorFile, data, known = null) {
  const onDisk = readJsonSync(cursorFile, null) || {};
  const merged = { ...data };
  for (const field of HOOK_OWNED_CURSOR_FIELDS) {
    if (onDisk[field] !== undefined) merged[field] = onDisk[field];
  }
  if (known) {
    const later = (Array.isArray(onDisk.pendingTurns) ? onDisk.pendingTurns : []).filter((t) => !known.has(turnKey(t)));
    if (later.length > 0) {
      merged.pendingTurns = [...(Array.isArray(data.pendingTurns) ? data.pendingTurns : []), ...later];
      merged.pendingStepDelta = Math.max(Number(data.pendingStepDelta || 0), Number(onDisk.pendingStepDelta || 0));
    }
    merged.lastStep = Math.max(Number(data.lastStep ?? -1), Number(onDisk.lastStep ?? -1));
    for (const t of merged.pendingTurns || []) known.add(turnKey(t));
  }
  await atomicWriteJson(cursorFile, merged, { dataDir: paths.dataDir });
}

export function hasExplicitRememberIntent(turns) {
  return (turns || []).some((t) => t.role === "user" && REMEMBER_INTENT_RE.test(String(t.content || "")));
}

export function shouldTriggerExtraction({
  newTurns,
  pendingTurns,
  config,
  stepDelta = 0,
  force = false,
  now = Date.now(),
}) {
  if (pendingTurns.length === 0) return { run: false, reason: "no_pending_turns" };
  if (force) return { run: true, reason: "forced" };
  // Check both newTurns and already-queued pendingTurns so explicit remember intent survives retries/sweeps.
  if (hasExplicitRememberIntent(newTurns) || hasExplicitRememberIntent(pendingTurns)) {
    return { run: true, reason: "explicit_remember_intent" };
  }

  const userTurns = pendingTurns.filter((t) => t.role === "user").length;
  if (userTurns === 0) {
    return { run: false, reason: "no_user_turns" };
  }
  const totalChars = pendingTurns.reduce((sum, t) => sum + String(t.content || "").length, 0);
  const oldestAt = pendingTurns.reduce((min, t) => Math.min(min, Number(t.capturedAt || now)), now);
  const idleMs = Math.max(1, Number(config.idleFlushMinutes || 30)) * 60_000;
  const deepWorkSteps = Math.max(1, Number(config.deepWorkSteps || 10));

  if (totalChars < Number(config.minChars || 120)) {
    return { run: false, reason: "below_min_chars" };
  }
  if (Number(stepDelta || 0) >= deepWorkSteps && pendingTurns.length > 0) {
    return { run: true, reason: "deep_work_turn" };
  }
  if (userTurns >= Number(config.batchTurns || 4)) {
    return { run: true, reason: "batch_turns_reached" };
  }
  if (now - oldestAt >= idleMs) {
    return { run: true, reason: "idle_flush" };
  }
  return { run: false, reason: "accumulating" };
}

const MILESTONE_CMD_RE =
  /\b(?:ssh|scp|rsync|docker(?:\s+compose)?|kubectl|helm|terraform|release\.sh|publish|deploy|build_dmg|pkgbuild|productbuild|cargo\s+build\s+--release)\b/i;

const TRIVIAL_READONLY_CMDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "grep",
  "rg",
  "find",
  "ps",
  "pwd",
  "echo",
  "which",
  "true",
  "wc",
  "stat",
  "git:status",
  "git:diff",
  "git:log",
  "git:branch",
]);

function commandSignature(commandLine) {
  let cmd = String(commandLine || "").trim();
  // Walk to the last chained segment after `&&` / `;` when prefixed with `cd ...`, `export ...`, or `set ...`.
  const parts = cmd.split(/\s*(?:&&|;)\s*/).filter(Boolean);
  let chosen = parts[0] || cmd;
  for (const part of parts) {
    if (/^(?:cd|export|set|unset|source|\.)\b/.test(part)) continue;
    chosen = part;
    break;
  }
  const tokens = chosen
    .replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+|sudo|env|npx|bunx)\s+)+/, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return "";
  const bin = tokens[0].replace(/^.*\//, "").toLowerCase();
  if (bin === "git" && tokens[1]) return `git:${tokens[1].toLowerCase()}`;
  return bin;
}

/**
 * Detect high-value operational tool activity:
 * - A verified infra/release/deploy/packaging command (`→ exit 0`), OR
 * - A chronological failure -> fix sequence for the same non-trivial tool/command.
 */
export function hasMilestoneToolSignal(turns) {
  const failedCmds = new Set();
  for (const t of turns || []) {
    if (t.role !== "tool") continue;
    for (const line of String(t.content || "").split("\n")) {
      if (!line.startsWith("$ ")) continue;
      const body = line.slice(2);
      const exitMatch = body.match(/\s+→ exit (-?\d+)$/);
      if (!exitMatch) continue;
      const code = Number(exitMatch[1]);
      const cmdPart = body.slice(0, exitMatch.index);
      const sig = commandSignature(cmdPart);
      if (code !== 0) {
        if (sig && !TRIVIAL_READONLY_CMDS.has(sig)) failedCmds.add(sig);
      } else {
        if (MILESTONE_CMD_RE.test(cmdPart)) return true;
        if (sig && failedCmds.has(sig)) return true;
      }
    }
  }
  return false;
}

/**
 * Decide whether Desktop `Stop` hook should request a non-blocking continuation Flash subagent
 * according to the graded `stopFallback` policy ("off" | "explicit" | "smart" | "always").
 */
export function shouldTriggerStopFallback({
  triggerReason,
  pendingTurns,
  deferredUserTurns = 0,
  stepDelta = 0,
  config,
  lastFallbackAt = 0,
  now = Date.now(),
}) {
  const mode = normalizeStopFallback(config?.stopFallback);
  if (mode === "off") return { run: false, reason: "fallback_off" };
  if (triggerReason === "explicit_remember_intent") {
    return { run: true, reason: "explicit_remember_intent" };
  }
  if (mode === "explicit") return { run: false, reason: "fallback_explicit_only" };
  if (mode === "always") return { run: true, reason: triggerReason || "fallback_always" };

  const cooldownMs = Math.max(0, Number(config?.stopFallbackCooldownMinutes ?? 20)) * 60_000;
  if (lastFallbackAt > 0 && cooldownMs > 0 && now - Number(lastFallbackAt) < cooldownMs) {
    return { run: false, reason: "fallback_cooldown" };
  }

  const userTurns =
    (pendingTurns || []).filter((t) => t.role === "user").length + Math.max(0, Number(deferredUserTurns || 0));
  const smartBatchTurns = Math.max(1, Number(config?.smartBatchTurns ?? 6));
  const smartDeepWorkSteps = Math.max(1, Number(config?.smartDeepWorkSteps ?? 18));
  const deepWorkSteps = Math.max(1, Number(config?.deepWorkSteps ?? 10));

  if (userTurns >= smartBatchTurns) return { run: true, reason: "smart_batch_turns" };
  if (Number(stepDelta || 0) >= smartDeepWorkSteps) return { run: true, reason: "smart_deep_work" };
  if (Number(stepDelta || 0) >= deepWorkSteps && hasMilestoneToolSignal(pendingTurns)) {
    return { run: true, reason: "smart_milestone_tool" };
  }
  return { run: false, reason: "smart_below_milestone" };
}

/**
 * Collect unextracted pending turns from older idle conversations of the same project,
 * preventing 1-2 turn sessions from being stranded when the user opens a new chat.
 */
export async function sweepStaleProjectCursors(paths, projectKey, currentConversationId, config, now = Date.now()) {
  if (!existsSync(paths.cursorsDir)) return [];
  const staleMs = Math.max(1, Number(config.staleCursorMinutes || 15)) * 60_000;
  const swept = [];
  const currentSafe = safeId(currentConversationId);

  let files = [];
  try {
    files = readdirSync(paths.cursorsDir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }

  for (const file of files) {
    if (file === `${currentSafe}.json`) continue;
    const filePath = join(paths.cursorsDir, file);
    const cur = readJsonSync(filePath, null);
    if (!cur || cur.projectKey !== projectKey) continue;
    if (!Array.isArray(cur.pendingTurns) || cur.pendingTurns.length === 0) continue;
    const updatedAt = Number(cur.updatedAt || cur.lastStopAt || 0);
    if (updatedAt > 0 && now - updatedAt < staleMs) continue;

    for (const t of cur.pendingTurns) {
      swept.push({ ...t, content: redactSecrets(String(t.content || "")) });
    }
    await atomicWriteJson(
      filePath,
      { ...cur, pendingStepDelta: 0, pendingTurns: [], updatedAt: now },
      { dataDir: paths.dataDir },
    );
  }

  return swept;
}

export function shouldTriggerDream({ snapshot, config, force = false, now = Date.now() }) {
  if (force) return { run: true, reason: "forced" };
  if (!config.dreamEnabled) return { run: false, reason: "disabled" };

  const meta = snapshot.meta || {};
  const sessionsSinceDream = Number(meta.sessionsSinceDream || 0);
  const lastDreamAt = Number(meta.lastDreamAt || 0);
  const minHoursMs = Math.max(0, Number(config.dreamMinHours ?? 24)) * 3600_000;
  const minSessions = Math.max(1, Number(config.dreamMinSessions ?? 5));

  if (sessionsSinceDream < minSessions) {
    return { run: false, reason: "insufficient_sessions" };
  }
  if (lastDreamAt > 0 && now - lastDreamAt < minHoursMs) {
    return { run: false, reason: "cooldown_active" };
  }

  const memoryLines = snapshot.memoryMd ? snapshot.memoryMd.split("\n").length : 0;
  const topicCount = Object.keys(snapshot.topics || {}).length;
  const minLines = Number(config.dreamMinLinesOrTopics?.lines ?? 80);
  const minTopics = Number(config.dreamMinLinesOrTopics?.topics ?? 2);
  if (memoryLines < minLines && topicCount < minTopics) {
    return { run: false, reason: "memory_still_compact" };
  }

  return { run: true, reason: "threshold_met" };
}

export async function runAutoDreamForProject(
  project,
  { config, paths, env = process.env, sourceTranscriptPath = "", force = false, runModel = runExtractionModel } = {},
) {
  const logger = createLogger(paths.logFile, "worker:dream", { debug: config.debug });

  if (isExcludedWorkspace(project, config.excludePaths)) {
    return { status: "skipped", reason: "excluded_workspace" };
  }

  const locked = await withLock(paths.locksDir, `worker-${project.key}`, async () => {
    const snapshot = await readMemorySnapshot(paths, project);
    const gate = shouldTriggerDream({ snapshot, config, force });
    if (!gate.run) {
      await logger.debug("dream_skipped", { projectKey: project.key, reason: gate.reason });
      return { status: "skipped", reason: gate.reason };
    }

    if (!snapshot.memoryMd.trim() && !snapshot.userMd.trim() && Object.keys(snapshot.topics).length === 0) {
      return { status: "skipped", reason: "empty_memory" };
    }

    const snapshotDir = await createDreamSnapshot(paths, project);
    const prompt = buildDreamPrompt({ project, snapshot });
    const { backend, output } = await runModel({
      prompt,
      model: config.dreamModel || config.extractModel || "flash",
      config,
      paths,
      sourceTranscriptPath,
      env,
      logger,
    });

    let patch;
    try {
      patch = parseJsonResponse(output);
    } catch (err) {
      await recordRunnerOutcome(paths, backend, { ok: false, error: `dream parse failed: ${err?.message || String(err)}` });
      throw err;
    }
    await recordRunnerOutcome(paths, backend, { ok: true });
    let applied = null;
    if (!patch.noop) {
      applied = await applyMemoryPatch(paths, project, patch, { expectedMtimes: snapshot.fileMtimes });
      if (applied.conflicts.length > 0) {
        await logger.warn("dream_conflict_retry_later", {
          projectKey: project.key,
          conflicts: applied.conflicts,
          snapshotDir,
        });
        return { status: "conflict", backend, conflicts: applied.conflicts, snapshotDir };
      }
    }

    await markDreamCompleted(paths, project);
    if (config.notifyBackgroundSaves !== false && applied) {
      await recordBackgroundSaveNotice(paths, project, { kind: "dream", reason: patch.reason, applied, snapshotDir });
    }

    await logger.info("dream_completed", {
      projectKey: project.key,
      backend,
      noop: patch.noop,
      reason: patch.reason,
      snapshotDir,
      applied,
    });
    return { status: "completed", backend, noop: patch.noop, reason: patch.reason, snapshotDir, applied };
  });

  if (!locked.acquired) {
    await logger.warn("dream_lock_busy", { projectKey: project.key });
    return { status: "lock_busy" };
  }
  return locked.value;
}

export async function processStopJob(
  payload,
  {
    config,
    paths,
    env = process.env,
    force = false,
    runModel = runExtractionModel,
    detectBackend = selectBackend,
    // A worker queued behind another one waits for it to finish (one model call) instead of giving up after 3s,
    // so a turn that ended while the previous extraction was still running is extracted right afterwards.
    lockWaitMs = Number(config?.runnerTimeoutMs || 90_000) + 15_000,
  } = {},
) {
  const logger = createLogger(paths.logFile, "worker:extract", { debug: config.debug });
  const transcriptPath = resolveFullTranscriptPath(payload?.transcriptPath || "");
  const conversationId = String(payload?.conversationId || "").trim();

  if (!conversationId || !transcriptPath || !existsSync(transcriptPath)) {
    await logger.debug("extract_skipped_missing_input", { hasConv: Boolean(conversationId), hasPath: Boolean(transcriptPath) });
    return { status: "skipped", reason: "missing_input" };
  }

  const openingPrompt = readOpeningUserPromptSync(transcriptPath);
  if (isInternalInvocation(payload, paths, openingPrompt)) {
    await logger.debug("extract_skipped_internal", { conversationId });
    return { status: "skipped", reason: "internal_session" };
  }

  const project = resolveProject(payload.cwd, payload.workspacePaths);
  if (isExcludedWorkspace(project, config.excludePaths)) {
    return { status: "skipped", reason: "excluded_workspace" };
  }

  const runLocked = async () => {
    const cursorFile = cursorPathFor(paths, conversationId);
    const cursor = readJsonSync(cursorFile, {
      conversationId,
      projectKey: project.key,
      lastStep: -1,
      lastCheckpoint: null,
      pendingStepDelta: 0,
      pendingTurns: [],
    });

    const jsonl = await readFile(transcriptPath, "utf8").catch(() => "");
    const prevLastStep = Number(cursor.lastStep ?? -1);
    const { turns: newTurns, lastStep } = extractIncrementalTurns(jsonl, prevLastStep, {
      includeTools: config.extractToolActivity !== false,
    });
    const stepDelta = Math.max(0, lastStep - prevLastStep);
    const effectiveStepDelta = Math.max(Number(cursor.pendingStepDelta || 0), stepDelta);

    const now = Date.now();
    // Redact turns immediately before writing them to the cursor file on disk.
    const stampedNew = newTurns.map((t) => ({
      ...t,
      content: redactSecrets(String(t.content || "")),
      capturedAt: now,
    }));
    let pendingTurns = [...(Array.isArray(cursor.pendingTurns) ? cursor.pendingTurns : []), ...stampedNew];
    // Every pending turn this run knows about; anything else that shows up on disk came from a later Stop hook.
    const known = new Set(pendingTurns.map(turnKey));
    const saveCursor = (data) => writeCursor(paths, cursorFile, data, known);

    let updatedCursor = {
      ...cursor,
      conversationId,
      projectKey: project.key,
      lastStep,
      pendingStepDelta: effectiveStepDelta,
      pendingTurns,
      updatedAt: now,
    };

    const gate = shouldTriggerExtraction({
      newTurns: stampedNew,
      pendingTurns,
      config,
      stepDelta: effectiveStepDelta,
      force,
      now,
    });
    if (!gate.run) {
      await saveCursor(updatedCursor);
      await logger.debug("extract_deferred", {
        projectKey: project.key,
        conversationId,
        newTurns: stampedNew.length,
        pendingCount: pendingTurns.length,
        reason: gate.reason,
      });
      return { status: "deferred", reason: gate.reason, pendingCount: pendingTurns.length };
    }

    // Queued pending batches (left over from before a headless backend existed, or handed off while its circuit
    // was open) ride along with this background run instead of being injected into the user's next turns.
    // The turns are persisted in the cursor before their batch files are removed, so a failed run retries them.
    const usedChars = pendingTurns.reduce((sum, t) => sum + Math.min(4000, String(t.content || "").length) + 20, 0);
    const backlog = selectPendingBatchesForBackground(paths, project.key, config, {
      maxChars: MAX_TRANSCRIPT_CHARS - usedChars,
      now,
    });
    if (backlog.turns.length > 0) {
      const adopted = backlog.turns.map((t) => ({
        role: t.role,
        stepIndex: t.stepIndex,
        content: redactSecrets(String(t.content || "")),
        capturedAt: now,
      }));
      pendingTurns = [...pendingTurns, ...adopted];
      updatedCursor = { ...updatedCursor, pendingTurns };
      await saveCursor(updatedCursor);
      await clearPendingExtract(paths, project.key, backlog.batchIds).catch(() => {});
      await logger.info("extract_adopted_pending", {
        projectKey: project.key,
        conversationId,
        batchIds: backlog.batchIds,
        turns: adopted.length,
      });
    }

    const snapshot = await readMemorySnapshot(paths, project);
    const { prompt, includedCount } = buildExtractPromptWithMeta({
      project,
      snapshot,
      turns: pendingTurns,
    });

    const maybeHandoffToInline = async (backend, errMessage) => {
      const remainingHeadless = detectBackend(config, env, paths);
      if (remainingHeadless || config.inlineSync?.enabled === false) return null;
      const { batchId } = await savePendingExtract(
        paths,
        project,
        { conversationId, turns: pendingTurns, trigger: "headless_fallback" },
        config,
      );
      await saveCursor({ ...updatedCursor, pendingTurns: [], pendingStepDelta: 0 });
      await logger.warn("extract_handed_off_to_inline", {
        projectKey: project.key,
        conversationId,
        backend: backend || "",
        batchId,
        pendingCount: pendingTurns.length,
        error: errMessage,
      });
      return {
        status: "handed_off_to_inline",
        backend: backend || "",
        batchId,
        error: errMessage,
      };
    };

    let result;
    try {
      result = await runModel({
        prompt,
        model: config.extractModel || "flash",
        config,
        paths,
        sourceTranscriptPath: transcriptPath,
        env,
        logger,
      });
    } catch (err) {
      const errMessage = err?.message || String(err);
      const handedOff = await maybeHandoffToInline(err?.backend || "", errMessage);
      if (handedOff) return handedOff;
      // Preserve redacted pendingTurns and cursor progress so a later Stop retries cleanly.
      await saveCursor(updatedCursor);
      await logger.error("extract_runner_failed", err, {
        projectKey: project.key,
        conversationId,
        pendingCount: pendingTurns.length,
      });
      return { status: "failed", error: errMessage };
    }

    let patch;
    try {
      patch = parseJsonResponse(result.output, { additiveOnly: true });
    } catch (err) {
      const errMessage = err?.message || String(err);
      await recordRunnerOutcome(paths, result.backend, { ok: false, error: `parse failed: ${errMessage}` });
      const handedOff = await maybeHandoffToInline(result.backend, errMessage);
      if (handedOff) return handedOff;
      await saveCursor(updatedCursor);
      await logger.error("extract_parse_failed", err, { projectKey: project.key, conversationId });
      return { status: "parse_failed", error: errMessage };
    }

    await recordRunnerOutcome(paths, result.backend, { ok: true });

    let applied = null;
    if (!patch.noop) {
      applied = await applyMemoryPatch(paths, project, patch, { expectedMtimes: snapshot.fileMtimes });
      if (applied.conflicts.length > 0) {
        // An intervening edit modified a target memory file while the model ran; keep pendingTurns for retry.
        await saveCursor(updatedCursor);
        await logger.warn("extract_conflict_retry_later", {
          projectKey: project.key,
          conversationId,
          conflicts: applied.conflicts,
        });
        return {
          status: "conflict",
          backend: result.backend,
          conflicts: applied.conflicts,
          pendingCount: pendingTurns.length,
        };
      }
    }

    // Clear only the turns that were actually included in the extraction prompt; retain any truncated tail.
    const remainingTurns = pendingTurns.slice(includedCount);
    await saveCursor({
      ...updatedCursor,
      pendingTurns: remainingTurns,
      pendingStepDelta: remainingTurns.length > 0 ? effectiveStepDelta : 0,
      lastExtractedAt: now,
    });

    await recordSessionActivity(paths, project, conversationId, { extracted: true });
    if (config.notifyBackgroundSaves !== false && applied) {
      await recordBackgroundSaveNotice(paths, project, { kind: "extract", reason: patch.reason, applied });
    }

    await logger.info("extract_completed", {
      projectKey: project.key,
      conversationId,
      backend: result.backend,
      trigger: gate.reason,
      turnsProcessed: includedCount,
      turnsRemaining: remainingTurns.length,
      noop: patch.noop,
      reason: patch.reason,
      ...(patch.ignoredRewrite ? { ignoredRewrite: true } : {}),
      applied,
    });

    return {
      status: "completed",
      backend: result.backend,
      trigger: gate.reason,
      noop: patch.noop,
      reason: patch.reason,
      turnsProcessed: includedCount,
      turnsRemaining: remainingTurns.length,
      applied,
      shouldCheckDream: true,
    };
  };
  const locked = await withLock(paths.locksDir, `worker-${project.key}`, runLocked, { waitMs: lockWaitMs });

  if (!locked.acquired) {
    await logger.warn("extract_lock_busy", { projectKey: project.key, conversationId });
    return { status: "lock_busy" };
  }

  // Chain into Auto Dream check outside the extract lock (Dream acquires its own worker lock).
  if (locked.value?.shouldCheckDream) {
    await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      sourceTranscriptPath: transcriptPath,
      force: false,
      runModel,
    }).catch((err) => logger.error("dream_chain_failed", err, { projectKey: project.key }));
  }

  return locked.value;
}

export async function processWorkerPayload(
  payload,
  { config, paths, env = process.env, force = false, runModel = runExtractionModel, ...stopJobOptions } = {},
) {
  if (payload?.mode === "dream") {
    const project = resolveProject(payload.cwd, payload.workspacePaths);
    return runAutoDreamForProject(project, {
      config,
      paths,
      env,
      sourceTranscriptPath: payload.transcriptPath || "",
      force,
      runModel,
    });
  }
  return processStopJob(payload, { config, paths, env, force, runModel, ...stopJobOptions });
}

async function main() {
  const { config, paths } = loadConfig();
  const logger = createLogger(paths.logFile, "worker", { debug: config.debug });

  const args = process.argv.slice(2);
  const payloadIdx = args.indexOf("--payload-file");
  const payloadFile = payloadIdx >= 0 ? args[payloadIdx + 1] : "";
  const force = args.includes("--force");

  if (!payloadFile || !existsSync(payloadFile)) {
    process.exit(0);
  }

  let payload = {};
  try {
    payload = JSON.parse(await readFile(payloadFile, "utf8"));
  } catch (err) {
    await logger.error("worker_payload_read_failed", err);
    return;
  } finally {
    await rm(payloadFile, { force: true }).catch(() => {});
  }

  await mkdir(paths.cursorsDir, { recursive: true, mode: 0o700 });
  await processWorkerPayload(payload, { config, paths, force });
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(metaUrl);
  }
}

if (isEntrypoint(import.meta.url)) {
  main().catch(() => process.exit(0));
}
