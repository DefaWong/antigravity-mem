#!/usr/bin/env node
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { loadConfig } from "./config.mjs";
import { isInternalInvocation } from "./internal-guard.mjs";
import { withLock } from "./lock.mjs";
import { createLogger } from "./logger.mjs";
import { USER_SCOPE_KEY, isExcludedWorkspace, resolveProject } from "./project.mjs";
import { MAX_TRANSCRIPT_CHARS, buildDreamPrompt, buildExtractPromptWithMeta, parseJsonResponse } from "./prompts.mjs";
import { redactSecrets } from "./redact.mjs";
import { isAbortError, recordRunnerOutcome, runExtractionModel, selectBackend } from "./runner/index.mjs";
import { isEntrypoint } from "./runtime.mjs";
import {
  appendToMemoryBody,
  applyMemoryPatch,
  atomicWriteJson,
  clearPendingExtract,
  composeTopicContent,
  consumePendingTurns,
  createDreamSnapshot,
  listPendingBatchesSync,
  markDreamCompleted,
  parseTopicFile,
  readJsonSync,
  readMemorySnapshot,
  recordBackgroundSaveNotice,
  recordSessionActivity,
  sanitizeTopicFilename,
  savePendingExtract,
  selectPendingBatchesForBackground,
} from "./store.mjs";
import {
  extractIncrementalTurns,
  extractPrecedingUserExchange,
  readOpeningUserPromptSync,
  resolveFullTranscriptPath,
} from "./transcript.mjs";

// Explicit "persist this" cues only. Distinguishes imperative/polite instructions to remember
// ("Remember: I prefer brief answers.", "记住：...") from ordinary questions about memorizing
// ("What is the best way to remember this formula?", "怎么记住这个公式？") and mid-sentence technical notes.
const CJK_EXPLICIT_CUE_RE =
  /记一下|记下来|以后都|以后不要|别忘了|我的偏好|保存到记忆|存到记忆|写入记忆|记到记忆|记进记忆/;
const CJK_JIZHU_RE = /记住/;
const CJK_NON_IMPERATIVE_JIZHU_RE =
  /(?:怎么|如何|怎样|哪[种个]方式|有什么办法|很难|不好|容易|无法|难以).{0,8}记住|你(?:还)?记住/;

const EN_EXPLICIT_REMEMBER_RE =
  /(?:^|[.!?\n;]\s*|(?:,\s*)?\b(?:and|so|also|btw)\s+)(?:(?:can|could|would|will)\s+you\s+|i\s+want\s+you\s+to\s+|make\s+sure\s+(?:you\s+|to\s+)?)?(?:please\s+)?(?:(?:(?:always|also)\s+)?remember(?:\s*[:,]|\s+(?:this|that|to|i\b|my\b|we\b|our\b|for\b|always\b|never\b))|(?:do\s+not|don'?t)\s+forget(?:\s*[:,]|\s+(?:this|that|to|i\b|my\b|about\b))|(?:save|store|add|write|put|record)\s+(?:this\s+|that\s+|it\s+)?(?:to|in|into)\s+(?:your\s+)?memory\b|keep\s+(?:this\s+|that\s+|it\s+)?in\s+mind\b|(?:always|never)\s+use\b)/i;

const EN_STANDING_SCOPE_RE =
  /(?:^|[.!?\n;,]\s*)(?:from\s+now\s+on|going\s+forward|in\s+future\s+(?:sessions|chats|conversations))\b/i;

const BACKREF_RE =
  /(?:刚才|刚刚|上面|上文|前面|之前|上一轮|上条|这条|那条|这点|这一点|这个|那个|上述|\b(?:this|that|it|above|earlier|previous|preceding|before|what\s+i\s+(?:just\s+)?(?:said|mentioned|told)|my\s+(?:preference|habit|style|rule)s?)\b)/i;
const INLINE_PAYLOAD_AFTER_COLON_RE =
  /(?:记住|记一下|记下来|remember(?:\s+(?:this|that))?|don'?t\s+forget|save(?:\s+(?:this|that))?\s+to\s+memory)\s*[:：—–-]\s*\S.{8,}/i;
const STRIP_REMEMBER_CUE_RE =
  /(?:请|帮我|帮忙)?(?:记住|记一下|记下来|以后都|以后不要|别忘了|保存到记忆|存到记忆|写入记忆|remember(?:\s+(?:this|that|it|for\s+next\s+time))?|(?:do\s+not|don'?t)\s+forget(?:\s+(?:this|that|it))?|(?:save|store|add|write|put|record)(?:\s+(?:this|that|it))?\s+(?:to|in|into)\s+(?:your\s+)?memory|keep(?:\s+(?:this|that|it))?\s+in\s+mind|for\s+next\s+time|(?:can|could|would|will)\s+you|please|thanks?|thank\s+you)/gi;

export function safeId(value) {
  return String(value || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
}

export function cursorPathFor(paths, conversationId) {
  return join(paths.cursorsDir, `${safeId(conversationId)}.json`);
}

// The PreInvocation/Stop hooks own these cursor fields and may update them while a worker's model call is in flight.
const HOOK_OWNED_CURSOR_FIELDS = ["lastCheckpoint", "lastRecallStep", "recalledIds", "touchedTopics"];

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

export function isExplicitRememberText(rawText) {
  const cleaned = String(rawText || "").replace(/```[\s\S]*?```/g, " ").trim();
  if (!cleaned) return false;
  if (CJK_EXPLICIT_CUE_RE.test(cleaned)) return true;
  if (EN_STANDING_SCOPE_RE.test(cleaned)) return true;

  const segments = cleaned.split(/(?<=[.!?。！？\n])\s*/);
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    if (CJK_JIZHU_RE.test(seg) && !CJK_NON_IMPERATIVE_JIZHU_RE.test(seg)) return true;
    if (EN_EXPLICIT_REMEMBER_RE.test(seg)) return true;
  }
  return false;
}

export function hasExplicitRememberIntent(turns) {
  return (turns || []).some((t) => t.role === "user" && isExplicitRememberText(t.content));
}

export function needsPrecedingTurnContext(turns) {
  const userTexts = (turns || []).filter((t) => t.role === "user").map((t) => String(t.content || "").trim());
  if (userTexts.length === 0) return false;
  return userTexts.some((text) => {
    if (INLINE_PAYLOAD_AFTER_COLON_RE.test(text)) return false;
    if (BACKREF_RE.test(text)) return true;
    const residual = text.replace(STRIP_REMEMBER_CUE_RE, "").replace(/[\s,.!?;:，。！？；："'`~()（）]+/g, "");
    return residual.length < 12;
  });
}

export function backfillPrecedingContextIfNeeded(newTurns, existingPending, jsonl, prevLastStep, now = Date.now()) {
  if (!Array.isArray(newTurns) || newTurns.length === 0) return newTurns;
  const firstNewStep = Number(newTurns[0]?.stepIndex);
  const boundary = Number.isInteger(firstNewStep) ? firstNewStep - 1 : prevLastStep;
  if (!Number.isInteger(boundary) || boundary < 0) return newTurns;
  if (newTurns.filter((t) => t.role === "user").length > 1) return newTurns;
  if (!needsPrecedingTurnContext(newTurns)) return newTurns;

  const prior = extractPrecedingUserExchange(jsonl, boundary);
  if (prior.length === 0) return newTurns;

  const seen = new Set([...(existingPending || []), ...newTurns].map((t) => `${t?.role}\u0000${t?.stepIndex}`));
  const stampedPrior = prior
    .filter((t) => !seen.has(`${t.role}\u0000${t.stepIndex}`))
    .map((t) => ({
      ...t,
      content: redactSecrets(String(t.content || "")),
      capturedAt: now,
    }));
  return stampedPrior.length > 0 ? [...stampedPrior, ...newTurns] : newTurns;
}

export function shouldTriggerExtraction({
  newTurns,
  pendingTurns,
  config,
  stepDelta = 0,
  force = false,
  userOnly = false,
  now = Date.now(),
}) {
  if (pendingTurns.length === 0) return { run: false, reason: "no_pending_turns" };
  if (force) return { run: true, reason: "forced" };
  // Check both newTurns and already-queued pendingTurns so explicit remember intent survives retries/sweeps.
  if (hasExplicitRememberIntent(newTurns) || hasExplicitRememberIntent(pendingTurns)) {
    return { run: true, reason: "explicit_remember_intent" };
  }
  if (userOnly) {
    return { run: false, reason: "user_only_requires_explicit_remember" };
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

  const isUserScope = projectKey === USER_SCOPE_KEY;
  for (const file of files) {
    if (file === `${currentSafe}.json`) continue;
    const filePath = join(paths.cursorsDir, file);
    const cur = readJsonSync(filePath, null);
    if (!cur) continue;
    if (isUserScope) {
      if (!(cur.projectKey === null && cur.scope === "user")) continue;
    } else if (cur.projectKey !== projectKey) {
      continue;
    }
    if (!Array.isArray(cur.pendingTurns) || cur.pendingTurns.length === 0) continue;
    if (isUserScope && !hasExplicitRememberIntent(cur.pendingTurns)) continue;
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

const DREAM_MIN_GUARD_BYTES = 500;
const DREAM_MAX_TOTAL_SHRINK_RATIO = 0.5;

function stripGeneratedTopicIndex(memoryMd) {
  const lines = String(memoryMd || "").split("\n");
  const start = lines.findIndex((l) => /^##\s+Topic Index\s*$/i.test(l));
  if (start < 0) return String(memoryMd || "").trim();
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() && !/^\s*[-*]\s*\[[^\]]*\]\([^)]*\)/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n").trim();
}

/**
 * Pre-write anti-wipeout check for Auto Dream patches.
 * Simulates the post-Dream project memory state (excluding auto-regenerated `## Topic Index`)
 * and rejects destructive wipes or >50% total shrinkage on substantial memory before touching disk.
 */
export function validateDreamPatch(snapshot, patch, projectName = "") {
  if (!patch || patch.noop) return { ok: true };

  const beforeMemoryRaw = String(snapshot?.memoryMd || "");
  const beforeMemory = stripGeneratedTopicIndex(beforeMemoryRaw);
  const hasMemoryUpdate = typeof patch.memory_md === "string" && Boolean(patch.memory_md.trim());
  const memoryAppend = typeof patch.memory_append === "string" ? patch.memory_append.trim() : "";
  let afterMemoryRaw = beforeMemoryRaw;
  if (hasMemoryUpdate) {
    afterMemoryRaw = `${redactSecrets(patch.memory_md.trim())}\n`;
  }
  if (memoryAppend) {
    afterMemoryRaw = appendToMemoryBody(afterMemoryRaw, redactSecrets(memoryAppend), projectName);
  }
  const afterMemory = stripGeneratedTopicIndex(afterMemoryRaw);

  const beforeTopics = new Map();
  for (const [file, content] of Object.entries(snapshot?.topics || {})) {
    const safeFile = sanitizeTopicFilename(file);
    const text = String(content || "").trim();
    if (safeFile && text) beforeTopics.set(safeFile, text);
  }
  const afterTopics = new Map(beforeTopics);
  for (const item of patch.topics || []) {
    if (!item || typeof item !== "object") continue;
    const safeFile = sanitizeTopicFilename(item.file);
    if (!safeFile) continue;
    if (item.action === "delete") {
      afterTopics.delete(safeFile);
      continue;
    }
    const content = typeof item.content === "string" ? item.content.trim() : "";
    if (!content) continue;
    const existing = afterTopics.get(safeFile) || "";
    const composed = composeTopicContent({
      existing,
      content,
      mode: item.action === "append" ? "append" : "write",
      description: typeof item.description === "string" ? item.description : "",
    }).trim();
    if (!composed || !parseTopicFile(composed).body.trim()) {
      return {
        ok: false,
        reason: `anti-wipeout guard rejected consolidation: topic "${safeFile}" produced empty content after formatting`,
        stats: {
          beforeTopics: beforeTopics.size,
          afterTopics: afterTopics.size - (afterTopics.has(safeFile) ? 1 : 0),
        },
      };
    }
    afterTopics.set(safeFile, composed);
  }

  const byteLen = (s) => Buffer.byteLength(String(s || ""), "utf8");
  const beforeTopicBytes = [...beforeTopics.values()].reduce((sum, v) => sum + byteLen(v), 0);
  const afterTopicBytes = [...afterTopics.values()].reduce((sum, v) => sum + byteLen(v), 0);
  const beforeTotalBytes = byteLen(beforeMemory) + beforeTopicBytes;
  const afterTotalBytes = byteLen(afterMemory) + afterTopicBytes;
  const stats = {
    beforeTopics: beforeTopics.size,
    afterTopics: afterTopics.size,
    beforeTotalBytes,
    afterTotalBytes,
  };

  if (beforeTotalBytes > 0 && afterTotalBytes === 0) {
    return { ok: false, reason: "anti-wipeout guard rejected consolidation: would wipe all project memory", stats };
  }
  if (beforeTopics.size >= 2 && afterTopics.size === 0) {
    return {
      ok: false,
      reason: `anti-wipeout guard rejected consolidation: would delete all ${beforeTopics.size} topic files`,
      stats,
    };
  }
  if (beforeTotalBytes >= DREAM_MIN_GUARD_BYTES && afterTotalBytes < Math.floor(beforeTotalBytes * DREAM_MAX_TOTAL_SHRINK_RATIO)) {
    return {
      ok: false,
      reason: `anti-wipeout guard rejected consolidation: project memory shrank from ${beforeTotalBytes} to ${afterTotalBytes} bytes (>50% reduction)`,
      stats,
    };
  }
  return { ok: true, stats };
}

export async function runAutoDreamForProject(
  project,
  { config, paths, env = process.env, sourceTranscriptPath = "", force = false, runModel = runExtractionModel, signal = null } = {},
) {
  const logger = createLogger(paths.logFile, "worker:dream", { debug: config.debug });

  if (!project) {
    return { status: "skipped", reason: "no_project_workspace" };
  }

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
      signal,
    });

    let patch;
    try {
      patch = parseJsonResponse(output, { projectOnly: true });
    } catch (err) {
      await recordRunnerOutcome(paths, backend, { ok: false, error: `dream parse failed: ${err?.message || String(err)}` });
      throw err;
    }
    await recordRunnerOutcome(paths, backend, { ok: true });
    let applied = null;
    if (!patch.noop) {
      applied = await applyMemoryPatch(paths, project, patch, {
        expectedMtimes: snapshot.fileMtimes,
        checkFullProjectSnapshot: true,
        validateLocked: (liveSnapshot, candidatePatch) => validateDreamPatch(liveSnapshot, candidatePatch, project.name),
      });
      if (applied.conflicts.length > 0) {
        await logger.warn("dream_conflict_retry_later", {
          projectKey: project.key,
          conflicts: applied.conflicts,
          snapshotDir,
        });
        return { status: "conflict", backend, conflicts: applied.conflicts, snapshotDir };
      }
      if (applied.rejected) {
        await logger.warn("dream_rejected_anti_wipeout", {
          projectKey: project.key,
          backend,
          reason: applied.rejected.reason,
          ...applied.rejected.stats,
          snapshotDir,
        });
        return { status: "rejected", reason: applied.rejected.reason, backend, snapshotDir, stats: applied.rejected.stats };
      }
    }

    await markDreamCompleted(paths, project);
    if (config.notifyBackgroundSaves === true && applied) {
      await recordBackgroundSaveNotice(paths, project, { kind: "dream", reason: patch.reason, applied, snapshotDir });
    }

    await logger.info("dream_completed", {
      projectKey: project.key,
      backend,
      noop: patch.noop,
      reason: patch.reason,
      ...(patch.ignoredUserScope ? { ignoredUserScope: true } : {}),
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
    signal = null,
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

  const project = payload?.userOnly
    ? null
    : resolveProject(payload?.cwd, payload?.workspacePaths, { projectsDir: paths.projectsDir });
  const userOnly = !project;
  const scopeKey = project?.key || USER_SCOPE_KEY;
  const projectKeyForLog = project ? project.key : null;
  if (
    isExcludedWorkspace(project, config.excludePaths, {
      cwd: payload?.cwd,
      workspacePaths: payload?.workspacePaths,
    })
  ) {
    return { status: "skipped", reason: "excluded_workspace" };
  }

  const runLocked = async () => {
    const cursorFile = cursorPathFor(paths, conversationId);
    const cursor = readJsonSync(cursorFile, {
      conversationId,
      projectKey: projectKeyForLog,
      scope: userOnly ? "user" : "project",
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
    const existingPending = Array.isArray(cursor.pendingTurns) ? cursor.pendingTurns : [];
    let newTurnsToQueue =
      userOnly && !force && !hasExplicitRememberIntent(stampedNew) ? [] : stampedNew;
    if (userOnly && newTurnsToQueue.length > 0) {
      newTurnsToQueue = backfillPrecedingContextIfNeeded(newTurnsToQueue, existingPending, jsonl, prevLastStep, now);
    }
    let pendingTurns = [...existingPending, ...newTurnsToQueue];
    // Every pending turn this run knows about; anything else that shows up on disk came from a later Stop hook.
    const known = new Set(pendingTurns.map(turnKey));
    const saveCursor = (data) => writeCursor(paths, cursorFile, data, known);

    let updatedCursor = {
      ...cursor,
      conversationId,
      projectKey: projectKeyForLog,
      scope: userOnly ? "user" : "project",
      lastStep,
      pendingStepDelta: userOnly ? 0 : effectiveStepDelta,
      pendingTurns,
      updatedAt: now,
    };

    const gate = shouldTriggerExtraction({
      newTurns: stampedNew,
      pendingTurns: userOnly && !force ? [...existingPending, ...stampedNew] : pendingTurns,
      config,
      stepDelta: effectiveStepDelta,
      force,
      userOnly,
      now,
    });
    if (!gate.run) {
      await saveCursor(updatedCursor);
      await logger.debug("extract_deferred", {
        projectKey: projectKeyForLog,
        ...(userOnly ? { scope: "user" } : {}),
        conversationId,
        newTurns: newTurnsToQueue.length,
        pendingCount: pendingTurns.length,
        reason: gate.reason,
      });
      return { status: "deferred", reason: gate.reason, pendingCount: pendingTurns.length };
    }

    // Queued pending batches (accumulated while the Sidecar was offline or its circuit was open)
    // ride along with this background run and are persisted in the cursor before removal so retries are safe.
    const usedChars = pendingTurns.reduce((sum, t) => sum + Math.min(4000, String(t.content || "").length) + 20, 0);
    const backlog = selectPendingBatchesForBackground(paths, scopeKey, config, {
      maxChars: MAX_TRANSCRIPT_CHARS - usedChars,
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
      await clearPendingExtract(paths, scopeKey, backlog.batchIds).catch(() => {});
      await logger.info("extract_adopted_pending", {
        projectKey: projectKeyForLog,
        ...(userOnly ? { scope: "user" } : {}),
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

    const maybeQueuePendingFallback = async (backend, errMessage, errMeta = {}) => {
      const remainingHeadless = detectBackend(config, env, paths);
      if (remainingHeadless) return null;
      const { batchId } = await savePendingExtract(
        paths,
        project,
        { conversationId, turns: pendingTurns, trigger: "headless_fallback" },
        config,
      );
      await saveCursor({ ...updatedCursor, pendingTurns: [], pendingStepDelta: 0 });
      await logger.warn("extract_queued_pending_fallback", {
        projectKey: projectKeyForLog,
        ...(userOnly ? { scope: "user" } : {}),
        conversationId,
        backend: backend || "",
        batchId,
        pendingCount: pendingTurns.length,
        error: errMessage,
      });
      return {
        status: "queued_pending_fallback",
        backend: backend || "",
        batchId,
        error: errMessage,
        authFailure: Boolean(errMeta.authFailure),
        connectionFailure: Boolean(errMeta.connectionFailure),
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
        signal,
      });
    } catch (err) {
      if (isAbortError(err, signal)) {
        await saveCursor(updatedCursor);
        throw err;
      }
      const errMessage = err?.message || String(err);
      const errMeta = { authFailure: Boolean(err?.authFailure), connectionFailure: Boolean(err?.connectionFailure) };
      const queued = await maybeQueuePendingFallback(err?.backend || "", errMessage, errMeta);
      if (queued) return queued;
      // Preserve redacted pendingTurns and cursor progress so a later Stop retries cleanly.
      await saveCursor(updatedCursor);
      await logger.error("extract_runner_failed", err, {
        projectKey: projectKeyForLog,
        ...(userOnly ? { scope: "user" } : {}),
        conversationId,
        pendingCount: pendingTurns.length,
      });
      return { status: "failed", error: errMessage, ...errMeta };
    }

    let patch;
    try {
      patch = parseJsonResponse(result.output, { additiveOnly: true, userOnly });
    } catch (err) {
      const errMessage = err?.message || String(err);
      await recordRunnerOutcome(paths, result.backend, { ok: false, error: `parse failed: ${errMessage}` });
      const queued = await maybeQueuePendingFallback(result.backend, errMessage);
      if (queued) return queued;
      await saveCursor(updatedCursor);
      await logger.error("extract_parse_failed", err, {
        projectKey: projectKeyForLog,
        ...(userOnly ? { scope: "user" } : {}),
        conversationId,
      });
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
          projectKey: projectKeyForLog,
          ...(userOnly ? { scope: "user" } : {}),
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
      pendingStepDelta: !userOnly && remainingTurns.length > 0 ? effectiveStepDelta : 0,
      lastExtractedAt: now,
    });

    await recordSessionActivity(paths, project, conversationId, { extracted: true });
    if (config.notifyBackgroundSaves === true && applied) {
      await recordBackgroundSaveNotice(paths, project, { kind: "extract", reason: patch.reason, applied });
    }

    await logger.info("extract_completed", {
      projectKey: projectKeyForLog,
      ...(userOnly ? { scope: "user" } : {}),
      conversationId,
      backend: result.backend,
      trigger: gate.reason,
      turnsProcessed: includedCount,
      turnsRemaining: remainingTurns.length,
      noop: patch.noop,
      reason: patch.reason,
      ...(patch.ignoredRewrite ? { ignoredRewrite: true } : {}),
      ...(patch.ignoredProjectScope ? { ignoredProjectScope: true } : {}),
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
      shouldCheckDream: !userOnly,
    };
  };
  const locked = await withLock(paths.locksDir, `worker-${scopeKey}`, runLocked, { waitMs: lockWaitMs });

  if (!locked.acquired) {
    await logger.warn("extract_lock_busy", {
      projectKey: projectKeyForLog,
      ...(userOnly ? { scope: "user" } : {}),
      conversationId,
    });
    return { status: "lock_busy" };
  }

  // Chain into Auto Dream check outside the extract lock (Dream acquires its own worker lock).
  if (project && locked.value?.shouldCheckDream && !signal?.aborted) {
    await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      sourceTranscriptPath: transcriptPath,
      force: false,
      runModel,
      signal,
    }).catch((err) => {
      if (!isAbortError(err, signal)) {
        return logger.error("dream_chain_failed", err, { projectKey: project.key });
      }
      return undefined;
    });
  }

  return locked.value;
}

const MAX_PENDING_DRAIN_WAVES = 5;

/**
 * Actively drain queued `.state/pending/<projectKey>/` (or `_user/`) batches without requiring a Stop turn to pass the
 * extraction gate (e.g. triggered on SessionStart or after MCP writes so backlog never stalls Auto Dream).
 * Pending batch files stay on disk until the model call and patch application both succeed.
 */
export async function processPendingBacklogJob(
  payload,
  {
    config,
    paths,
    env = process.env,
    runModel = runExtractionModel,
    signal = null,
    lockWaitMs = Number(config?.runnerTimeoutMs || 90_000) + 15_000,
  } = {},
) {
  const logger = createLogger(paths.logFile, "worker:drain-pending", { debug: config.debug });
  const project = payload?.userOnly
    ? null
    : resolveProject(payload?.cwd, payload?.workspacePaths, { projectsDir: paths.projectsDir });
  const userOnly = !project;
  const scopeKey = project?.key || USER_SCOPE_KEY;
  const projectKeyForLog = project ? project.key : null;
  if (
    isExcludedWorkspace(project, config.excludePaths, {
      cwd: payload?.cwd,
      workspacePaths: payload?.workspacePaths,
    })
  ) {
    return { status: "skipped", reason: "excluded_workspace" };
  }

  const runLocked = async () => {
    let batchesDrained = 0;
    let turnsProcessed = 0;
    let lastBackend = "";

    for (let wave = 0; wave < MAX_PENDING_DRAIN_WAVES; wave += 1) {
      if (signal?.aborted) {
        const err = new Error("Pending backlog drain aborted");
        err.name = "AbortError";
        throw err;
      }

      const backlog = selectPendingBatchesForBackground(paths, scopeKey, config, {
        maxChars: MAX_TRANSCRIPT_CHARS,
      });
      if (backlog.batchIds.length === 0) break;

      const now = Date.now();
      const turns = backlog.turns.map((t) => ({
        role: t.role,
        stepIndex: t.stepIndex,
        content: redactSecrets(String(t.content || "")),
        capturedAt: now,
      }));
      const snapshot = await readMemorySnapshot(paths, project);
      const { prompt, includedCount } = buildExtractPromptWithMeta({
        project,
        snapshot,
        turns,
      });

      let result;
      try {
        result = await runModel({
          prompt,
          model: config.extractModel || "flash",
          config,
          paths,
          sourceTranscriptPath: payload?.transcriptPath || "",
          env,
          logger,
          signal,
        });
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        const errMessage = err?.message || String(err);
        await logger.error("pending_drain_runner_failed", err, {
          projectKey: projectKeyForLog,
          ...(userOnly ? { scope: "user" } : {}),
          batchIds: backlog.batchIds,
        });
        return {
          status: "failed",
          error: errMessage,
          authFailure: Boolean(err?.authFailure),
          connectionFailure: Boolean(err?.connectionFailure),
          batchesDrained,
          turnsProcessed,
        };
      }

      let patch;
      try {
        patch = parseJsonResponse(result.output, { additiveOnly: true, userOnly });
      } catch (err) {
        const errMessage = err?.message || String(err);
        await recordRunnerOutcome(paths, result.backend, { ok: false, error: `parse failed: ${errMessage}` });
        await logger.error("pending_drain_parse_failed", err, {
          projectKey: projectKeyForLog,
          ...(userOnly ? { scope: "user" } : {}),
          batchIds: backlog.batchIds,
        });
        return { status: "parse_failed", error: errMessage, batchesDrained, turnsProcessed };
      }

      await recordRunnerOutcome(paths, result.backend, { ok: true });

      let applied = null;
      if (!patch.noop) {
        applied = await applyMemoryPatch(paths, project, patch, { expectedMtimes: snapshot.fileMtimes });
        if (applied.conflicts.length > 0) {
          await logger.warn("pending_drain_conflict_retry_later", {
            projectKey: projectKeyForLog,
            ...(userOnly ? { scope: "user" } : {}),
            batchIds: backlog.batchIds,
            conflicts: applied.conflicts,
          });
          return {
            status: "conflict",
            backend: result.backend,
            conflicts: applied.conflicts,
            batchesDrained,
            turnsProcessed,
          };
        }
      }

      const consumed = await consumePendingTurns(paths, scopeKey, backlog.batches, includedCount);
      const convIds =
        consumed.conversationIds.length > 0
          ? consumed.conversationIds
          : backlog.conversationIds.length > 0
            ? backlog.conversationIds
            : [payload?.conversationId || "pending-drain"];
      for (const cid of convIds) {
        await recordSessionActivity(paths, project, cid, { extracted: true });
      }
      if (config.notifyBackgroundSaves === true && applied) {
        await recordBackgroundSaveNotice(paths, project, { kind: "extract", reason: patch.reason, applied });
      }

      batchesDrained += consumed.clearedBatchIds.length;
      turnsProcessed += includedCount;
      lastBackend = result.backend;
    }

    if (turnsProcessed === 0) {
      return { status: "skipped", reason: "no_pending_batches" };
    }

    const remainingBatches = listPendingBatchesSync(paths, scopeKey).length;
    await logger.info("pending_drain_completed", {
      projectKey: projectKeyForLog,
      ...(userOnly ? { scope: "user" } : {}),
      backend: lastBackend,
      batchesDrained,
      turnsProcessed,
      remainingBatches,
    });
    return {
      status: "completed",
      backend: lastBackend,
      batchesDrained,
      turnsProcessed,
      remainingBatches,
      shouldCheckDream: !userOnly && remainingBatches === 0,
    };
  };

  const locked = await withLock(paths.locksDir, `worker-${scopeKey}`, runLocked, { waitMs: lockWaitMs });
  if (!locked.acquired) {
    await logger.warn("pending_drain_lock_busy", {
      projectKey: projectKeyForLog,
      ...(userOnly ? { scope: "user" } : {}),
    });
    return { status: "lock_busy" };
  }

  if (project && locked.value?.shouldCheckDream && !signal?.aborted) {
    await runAutoDreamForProject(project, {
      config,
      paths,
      env,
      sourceTranscriptPath: payload?.transcriptPath || "",
      force: false,
      runModel,
      signal,
    }).catch((err) => {
      if (!isAbortError(err, signal)) {
        return logger.error("dream_chain_failed", err, { projectKey: project.key });
      }
      return undefined;
    });
  }

  return locked.value;
}

export async function processWorkerPayload(
  payload,
  { config, paths, env = process.env, force = false, runModel = runExtractionModel, signal = null, ...stopJobOptions } = {},
) {
  const effectiveForce = Boolean(force || payload?.force);
  if (payload?.mode === "dream") {
    const project = payload?.userOnly
      ? null
      : resolveProject(payload?.cwd, payload?.workspacePaths, { projectsDir: paths.projectsDir });
    return runAutoDreamForProject(project, {
      config,
      paths,
      env,
      sourceTranscriptPath: payload.transcriptPath || "",
      force: effectiveForce,
      runModel,
      signal,
    });
  }
  if (payload?.mode === "drain-pending") {
    return processPendingBacklogJob(payload, {
      config,
      paths,
      env,
      runModel,
      signal,
      ...stopJobOptions,
    });
  }
  return processStopJob(payload, { config, paths, env, force: effectiveForce, runModel, signal, ...stopJobOptions });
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

if (isEntrypoint(import.meta.url)) {
  main().catch(() => process.exit(0));
}
