#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.mjs";
import { INTERNAL_SENTINEL, isInternalInvocation } from "./internal-guard.mjs";
import { createLogger } from "./logger.mjs";
import { isExcludedWorkspace, resolveProject } from "./project.mjs";
import { buildRecallBlock, loadRecallCandidates, selectRelevantSections } from "./recall.mjs";
import { redactSecrets } from "./redact.mjs";
import { selectBackend } from "./runner/index.mjs";
import {
  atomicWriteJson,
  buildBackgroundSaveNoticeBlock,
  buildInTurnNudgeBlock,
  buildInjectionBlock,
  buildInlineSyncBlock,
  claimInlinePendingBatches,
  claimPendingHint,
  clearPendingExtract,
  consumeBackgroundSaveNotices,
  getProjectPaths,
  isDreamDueSync,
  listPendingBatchesSync,
  prunePendingBatches,
  readJsonSync,
  recordSessionActivity,
  savePendingExtract,
} from "./store.mjs";
import {
  analyzeMemoryWritesSince,
  extractIncrementalTurns,
  latestCheckpointStep,
  latestUserInputStep,
  parseJsonlSteps,
  readOpeningUserPromptSync,
  readTranscriptSync,
  readTranscriptTailSync,
} from "./transcript.mjs";
import {
  cursorPathFor,
  shouldTriggerExtraction,
  shouldTriggerStopFallback,
  sweepStaleProjectCursors,
} from "./worker.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = join(__dirname, "worker.mjs");

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function injectEnvelope(block) {
  if (!block) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: block,
        },
      },
    ],
  };
}

function envCapabilities(env = process.env) {
  return {
    hasLsAddress: Boolean(String(env.ANTIGRAVITY_LS_ADDRESS || "").trim()),
    hasCsrfToken: Boolean(String(env.ANTIGRAVITY_CSRF_TOKEN || "").trim()),
    hasPluginRoot: Boolean(String(env.PLUGIN_ROOT || "").trim()),
    hasPluginData: Boolean(String(env.PLUGIN_DATA || "").trim()),
    hasAppDataDir: Boolean(String(env.ANTIGRAVITY_APP_DATA_DIR || "").trim()),
  };
}

function spawnDetachedWorker(paths, payload, env = process.env) {
  const jobsDir = join(paths.stateDir, "jobs");
  mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  const payloadFile = join(jobsDir, `job-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`);
  writeFileSync(payloadFile, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });

  const child = spawn(process.execPath, [WORKER_PATH, "--payload-file", payloadFile], {
    detached: true,
    stdio: "ignore",
    env,
  });
  child.unref();
}

function buildAppSubagentFallbackReason({ project, trigger, model, batchId }) {
  const cwd = project.cwd;
  return [
    `[antigravity-mem] Background memory checkpoint (${trigger}).`,
    `Launch ONE non-blocking background subagent via \`invoke_subagent\` (TypeName="self", Model="${model}", Role="Memory Extractor") with the exact prompt below, then end your turn briefly without waiting for it:`,
    "",
    INTERNAL_SENTINEL,
    `Extract durable, reusable memories for project \`${project.name}\` (cwd="${cwd}", batchId="${batchId}").`,
    `1. Call the \`antigravity-mem_memory\` MCP server tools: \`memory_read(scope="pending", batchId="${batchId}", cwd="${cwd}")\`, \`memory_read(scope="project", cwd="${cwd}")\`, and \`memory_read(scope="user")\`. (If the \`antigravity-mem_memory\` MCP server is not yet attached in this conversation, reply briefly that a new conversation is needed to load the MCP server and stop.)`,
    `2. Decide whether any durable, reusable knowledge deserves retention: test-box/staging/SSH access patterns & env setup (\`topics/infra.md\`, aliases/env-var names only, NEVER secrets), verified build/test/release/deploy commands, hard-won debugging pitfalls (\`topics/debugging.md\`), settled architecture or user-confirmed product/UX decisions, or standing user preferences/corrections. Do NOT overgeneralize a single-task request into a standing preference, and never store secrets or transient status.`,
    `3. If worth keeping, save via \`memory_write(..., cwd="${cwd}", batchId="${batchId}", clearPending=true)\` on your final write (one focused subject per topic file; write \`description\` and headings in the user's primary language while keeping key English commands/identifiers so bilingual recall works; update existing topics when prior decisions change; keep MEMORY.md <= 180 lines). If nothing merits retention, call \`memory_delete(scope="pending", batchId="${batchId}", cwd="${cwd}")\`.`,
    `4. Reply with a 1-line summary.`,
  ].join("\n");
}

export async function handleHookEvent(
  event,
  input,
  { env = process.env, spawnWorker = spawnDetachedWorker, detectBackend = selectBackend } = {},
) {
  const { config, paths } = loadConfig(env);
  if (!config.enabled) return {};

  const logger = createLogger(paths.logFile, `hook:${event}`, { debug: config.debug });

  // Fast multi-layer recursion guard using only the opening explicit user prompt (never injected system messages).
  const openingPrompt = input?.transcriptPath ? readOpeningUserPromptSync(input.transcriptPath) : "";
  if (isInternalInvocation(input, paths, openingPrompt)) {
    await logger.info("internal_skipped", {
      conversationId: input?.conversationId || "",
      envCaps: envCapabilities(env),
    });
    return {};
  }

  const project = resolveProject(input?.cwd, input?.workspacePaths);
  if (isExcludedWorkspace(project, config.excludePaths)) {
    return {};
  }

  if (event === "session-start") {
    await prunePendingBatches(paths, project.key, config);
    const headlessBackend = detectBackend(config, env, paths);
    const inlineEnabled = config.inlineSync?.enabled !== false;
    const inlineActive = !headlessBackend && inlineEnabled;

    let pendingHint;
    if (inlineEnabled) {
      // Whenever inlineSync is enabled, pending batches never need a SessionStart subagent: in desktop-inline mode
      // PreInvocation folds them into the next user turn, and in headless mode the background worker picks them up
      // alongside its next extraction.
      const batches = listPendingBatchesSync(paths, project.key);
      const turnsCount = batches.reduce((sum, b) => sum + (Array.isArray(b.turns) ? b.turns.length : 0), 0);
      pendingHint = {
        due: false,
        batchCount: batches.length,
        turnsCount,
        reason: headlessBackend ? "headless_mode" : "inline_mode",
      };
    } else {
      // Atomically check & claim the Pending Sync cooldown window under the project lock.
      // Serialize maintenance hints: never inject Pending Memory Sync and Auto Dream concurrently,
      // or Auto Dream could overwrite newly synced memories before seeing them.
      pendingHint = await claimPendingHint(paths, project, config);
    }

    // When a headless backend is active and Auto Dream is due (with no unextracted pending batches
    // blocking it), dispatch a silent standalone background dream job so projects that proactively
    // save via MCP never starve Auto Dream.
    const dreamThresholdMet = Boolean(isDreamDueSync(paths, project, config));
    const headlessDreamDispatched = Boolean(
      headlessBackend && config.dreamEnabled !== false && dreamThresholdMet && pendingHint.batchCount === 0,
    );
    if (headlessDreamDispatched) {
      spawnWorker(
        paths,
        {
          mode: "dream",
          conversationId: input?.conversationId || "",
          transcriptPath: input?.transcriptPath || "",
          cwd: input?.cwd || project.cwd,
          workspacePaths: input?.workspacePaths,
        },
        env,
      );
    }

    const rawDreamDue = Boolean(!headlessBackend && config.dreamHintOnSessionStart && dreamThresholdMet);
    const hasPendingBlocker = inlineActive ? pendingHint.batchCount > 0 : pendingHint.due;
    const dreamDue = hasPendingBlocker ? false : rawDreamDue;
    const block = buildInjectionBlock(paths, project, config.inject, {
      dreamDue,
      dreamModel: config.dreamModel || config.extractModel || "flash",
      pendingHint,
      extractModel: config.extractModel || "flash",
      inlineMode: inlineActive,
    });
    await logger.info("session_start", {
      projectKey: project.key,
      injected: Boolean(block),
      headlessBackend: headlessBackend || null,
      ...(headlessDreamDispatched ? { dreamDispatchedHeadless: true } : {}),
      inlineMode: inlineActive,
      dreamDue,
      ...(rawDreamDue && hasPendingBlocker ? { dreamDeferredByPending: true } : {}),
      pendingHintDue: Boolean(pendingHint.due),
      pendingBatches: pendingHint.batchCount,
      chars: block.length,
      envCaps: envCapabilities(env),
    });
    return injectEnvelope(block);
  }

  if (event === "pre-invocation") {
    if (!input?.transcriptPath || !input?.conversationId) return {};

    const cursorFile = cursorPathFor(paths, input.conversationId);
    let cursor = readJsonSync(cursorFile, {
      conversationId: input.conversationId,
      projectKey: project.key,
      lastStep: -1,
      lastCheckpoint: null,
      lastStopAt: 0,
      pendingStepDelta: 0,
      pendingTurns: [],
    });
    let cursorChanged = false;
    const blocks = [];
    const invocationNum = Number(input?.invocationNum || 0);
    const headlessBackend = detectBackend(config, env, paths);
    const inlineCfg = config.inlineSync || {};
    const inlineEnabled = inlineCfg.enabled !== false;
    const inlineActive = !headlessBackend && inlineEnabled;

    // 1. Re-inject the memory index once after AGY compacts the session (a new CHECKPOINT step appeared).
    if (invocationNum === 0) {
      const checkpoint = latestCheckpointStep(readTranscriptSync(input.transcriptPath));
      if (checkpoint !== null && cursor.lastCheckpoint !== checkpoint) {
        // Compaction drops previously injected recall blocks from context, so they become eligible again.
        cursor = { ...cursor, lastCheckpoint: checkpoint, recalledIds: [] };
        cursorChanged = true;
        const block = buildInjectionBlock(paths, project, config.inject, { inlineMode: inlineActive });
        if (block) blocks.push(block);
        await logger.info("compaction_reinject", {
          projectKey: project.key,
          checkpoint,
          injected: Boolean(block),
        });
      }
    }

    // 2. Once per explicit user request: background-save notices + relevant topic recall + silent inline pending sync.
    //    Checked on every invocation and de-duplicated by USER_INPUT step index, so it fires on whichever model call
    //    first sees the new request.
    const recallCfg = config.recall || {};
    const wantsRecall = recallCfg.enabled !== false;
    const wantsNotices = config.notifyBackgroundSaves !== false;
    const nudgeMinInvocations = Math.max(1, Number(inlineCfg.nudgeMinInvocations ?? 8));
    const wantsNudgeCheck = inlineActive && invocationNum >= nudgeMinInvocations;

    let latestUser = null;
    if (wantsRecall || wantsNotices || inlineActive) {
      latestUser = latestUserInputStep(
        readTranscriptTailSync(input.transcriptPath, Number(recallCfg.transcriptTailBytes) || undefined),
      );
      const lastRecallStep = Number.isInteger(cursor.lastRecallStep) ? cursor.lastRecallStep : -1;
      if (latestUser && latestUser.stepIndex > lastRecallStep) {
        cursor = { ...cursor, lastRecallStep: latestUser.stepIndex };
        cursorChanged = true;

        if (wantsNotices) {
          const notices = await consumeBackgroundSaveNotices(paths, project.key);
          const noticeBlock = buildBackgroundSaveNoticeBlock(project, notices);
          if (noticeBlock) {
            blocks.push(noticeBlock);
            await logger.info("background_save_notice", {
              projectKey: project.key,
              conversationId: input.conversationId,
              notices: notices.length,
            });
          }
        }

        if (wantsRecall) {
          const startedAt = performance.now();
          const already = new Set(Array.isArray(cursor.recalledIds) ? cursor.recalledIds : []);
          const candidates = loadRecallCandidates(getProjectPaths(paths, project.key).topicsDir);
          const result = selectRelevantSections(latestUser.content, candidates, recallCfg, already);
          const block = buildRecallBlock(project, result.selected, recallCfg);
          if (block) blocks.push(block);
          const selectedIds = result.selected.map((c) => c.id);
          cursor = { ...cursor, recalledIds: [...already, ...selectedIds].slice(-200) };
          if (candidates.length > 0) {
            await logger.info("recall", {
              projectKey: project.key,
              conversationId: input.conversationId,
              userStep: latestUser.stepIndex,
              invocationNum,
              candidates: candidates.length,
              queryTerms: result.queryTermCount,
              hits: result.hitCount,
              topScore: Math.round(result.topScore * 100) / 100,
              selected: result.selected.map((c) => ({ id: c.id, score: Math.round(c.score * 100) / 100 })),
              tookMs: Math.round((performance.now() - startedAt) * 10) / 10,
              inputKeys: Object.keys(input || {}).sort(),
            });
          }
        }

        // Only when no headless backend is available: with one, the background worker digests queued batches
        // itself, so they are never pushed into the user's turn for the main model to deal with.
        if (inlineActive) {
          const inlineClaim = await claimInlinePendingBatches(paths, project, config);
          if (inlineClaim.claimed.length > 0) {
            const syncBlock = buildInlineSyncBlock(project, inlineClaim.claimed, {
              remainingCount: inlineClaim.remainingCount,
              maxChars: inlineCfg.maxChars,
            });
            if (syncBlock) {
              blocks.push(syncBlock);
              await logger.info("inline_sync_injected", {
                projectKey: project.key,
                conversationId: input.conversationId,
                userStep: latestUser.stepIndex,
                batchIds: inlineClaim.claimed.map((b) => b.batchId),
                remainingCount: inlineClaim.remainingCount,
                chars: syncBlock.length,
              });
            }
          }
        }
      }
    }

    // 3. In-turn anti-forget nudge: once per deep turn (`invocationNum >= nudgeMinInvocations`),
    //    if no direct (non-pending-drain) `memory_write` happened yet in this turn, inject a tiny
    //    silent reminder before the agent wraps up.
    if (wantsNudgeCheck) {
      let fullJsonl = null;
      let activeUserStep = latestUser ? latestUser.stepIndex : null;
      if (activeUserStep === null) {
        // Tail may omit the opening USER_INPUT after huge tool outputs or bare artifact approvals.
        fullJsonl = readTranscriptSync(input.transcriptPath);
        for (const s of parseJsonlSteps(fullJsonl)) {
          if (s.type === "USER_INPUT" && s.source === "USER_EXPLICIT" && Number.isInteger(Number(s.step_index))) {
            activeUserStep = Number(s.step_index);
          }
        }
        if (activeUserStep === null && Number.isInteger(cursor.lastRecallStep) && cursor.lastRecallStep >= 0) {
          activeUserStep = cursor.lastRecallStep;
        }
      }

      if (activeUserStep !== null && cursor.lastNudgeUserStep !== activeUserStep) {
        cursor = { ...cursor, lastNudgeUserStep: activeUserStep };
        cursorChanged = true;
        const jsonl = fullJsonl !== null ? fullJsonl : readTranscriptSync(input.transcriptPath);
        const writes = analyzeMemoryWritesSince(jsonl, activeUserStep);
        if (!writes.wroteDirectAny) {
          const nudgeBlock = buildInTurnNudgeBlock(project);
          if (nudgeBlock) {
            cursor = { ...cursor, nudgedUserStep: activeUserStep };
            blocks.push(nudgeBlock);
            await logger.info("in_turn_nudge", {
              projectKey: project.key,
              conversationId: input.conversationId,
              userStep: activeUserStep,
              invocationNum,
            });
          }
        }
      }
    }

    if (cursorChanged) {
      await atomicWriteJson(cursorFile, { ...cursor, updatedAt: Date.now() }, { dataDir: paths.dataDir });
    }
    return injectEnvelope(blocks.join("\n\n"));
  }

  if (event === "stop") {
    if (!input?.conversationId || !input?.transcriptPath) return {};

    const now = Date.now();
    const cursorFile = cursorPathFor(paths, input.conversationId);
    const cursor = readJsonSync(cursorFile, {
      conversationId: input.conversationId,
      projectKey: project.key,
      lastStep: -1,
      lastCheckpoint: null,
      lastStopAt: 0,
      pendingStepDelta: 0,
      pendingTurns: [],
    });

    // On Stop-hook continuations, advance cursor.lastStep past the continuation's own
    // `invoke_subagent` / acknowledgement steps so they never leak into the next turn's
    // stepDelta or pendingTurns and cause an echo loop.
    if (input?.continuationActive) {
      const jsonl = readTranscriptSync(input.transcriptPath);
      const prevLastStep = Number(cursor.lastStep ?? -1);
      const { lastStep } = extractIncrementalTurns(jsonl, prevLastStep, { includeTools: false });
      if (lastStep > prevLastStep) {
        await atomicWriteJson(
          cursorFile,
          {
            ...cursor,
            projectKey: project.key,
            lastStep,
            lastStopAt: now,
            updatedAt: now,
          },
          { dataDir: paths.dataDir },
        );
      }
      return {};
    }

    // Never trigger on non-idle turns (queued user msg / running subagent) or aborted turns.
    if (input?.fullyIdle === false) return {};
    if (input?.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return {};

    const jsonl = readTranscriptSync(input.transcriptPath);
    const prevLastStep = Number(cursor.lastStep ?? -1);
    const includeTools = config.extractToolActivity !== false;
    let {
      turns: newTurns,
      lastStep,
      matchedPriorBgTask,
      matchedPriorBgUser,
    } = extractIncrementalTurns(jsonl, prevLastStep, { includeTools });
    let stepDelta = Math.max(0, lastStep - prevLastStep);

    // Inspect MCP `memory_write` activity since `prevLastStep`:
    // - A historical pending-batch drain (`clearPending=true`, e.g. from `inline-sync`) archives PRIOR turns
    //   and must NEVER mark the current turn's own project work as already saved.
    // - A direct user-only write (`scope="user"`) must not suppress project extraction or wipe project pendingTurns.
    // - A direct project/topic write uses `lastDirectProjectWriteStep` as its boundary and skips redundant
    //   extraction only when no substantial work happened after it and no earlier unsaved `cursor.pendingTurns` remain.
    const writes = analyzeMemoryWritesSince(jsonl, prevLastStep);
    const deepWorkSteps = Math.max(1, Number(config.deepWorkSteps || 10));
    const existingPending = Array.isArray(cursor.pendingTurns) ? cursor.pendingTurns : [];
    const headlessBackend = detectBackend(config, env, paths);

    if (writes.wroteDirectProjectOrTopic) {
      await recordSessionActivity(paths, project, input.conversationId, { extracted: false });
      const writeBoundary =
        writes.lastDirectProjectWriteStep >= 0 ? writes.lastDirectProjectWriteStep : writes.lastDirectWriteStep;
      const postWrite = extractIncrementalTurns(jsonl, writeBoundary, { includeTools });
      const postStepDelta = Math.max(0, lastStep - writeBoundary);
      const hasPostWork =
        postStepDelta >= deepWorkSteps ||
        postWrite.turns.some((t) => t.role === "user") ||
        postWrite.matchedPriorBgTask;

      if (!hasPostWork && existingPending.length === 0) {
        await atomicWriteJson(
          cursorFile,
          {
            ...cursor,
            projectKey: project.key,
            lastStep,
            lastStopAt: now,
            pendingStepDelta: 0,
            pendingTurns: [],
            updatedAt: now,
          },
          { dataDir: paths.dataDir },
        );
        const dreamDispatched = Boolean(
          headlessBackend &&
            config.dreamEnabled !== false &&
            isDreamDueSync(paths, project, config) &&
            listPendingBatchesSync(paths, project.key).length === 0,
        );
        if (dreamDispatched) {
          spawnWorker(
            paths,
            {
              mode: "dream",
              conversationId: input.conversationId,
              transcriptPath: input.transcriptPath,
              cwd: input.cwd,
              workspacePaths: input.workspacePaths,
            },
            env,
          );
        }
        await logger.info("stop_already_saved_via_mcp", {
          projectKey: project.key,
          conversationId: input.conversationId,
          scopes: writes.scopes,
          ...(dreamDispatched ? { dreamDispatchedHeadless: true } : {}),
        });
        return {};
      }

      if (hasPostWork) {
        const lastUserInTurn = [...newTurns].reverse().find((t) => t.role === "user");
        newTurns =
          lastUserInTurn && !postWrite.turns.some((t) => t.role === "user")
            ? [lastUserInTurn, ...postWrite.turns]
            : postWrite.turns;
        matchedPriorBgTask = postWrite.matchedPriorBgTask;
        matchedPriorBgUser = postWrite.matchedPriorBgUser || matchedPriorBgUser;
        stepDelta = postStepDelta;
      } else {
        newTurns = [];
        matchedPriorBgTask = false;
        stepDelta = 0;
      }
    } else if (writes.wroteDirectUserOnly) {
      await recordSessionActivity(paths, project, input.conversationId, { extracted: false });
    }

    // If a background run_command completed AFTER its originating user turn was already dequeued by an earlier
    // Stop hook, re-attach the originating user request so `shouldTriggerExtraction` does not discard it as `no_user_turns`.
    if (
      matchedPriorBgTask &&
      matchedPriorBgUser &&
      !newTurns.some((t) => t.role === "user") &&
      !existingPending.some((t) => t.role === "user")
    ) {
      newTurns = [{ stepIndex: prevLastStep, role: "user", content: matchedPriorBgUser }, ...newTurns];
    }

    const effectiveStepDelta = Math.max(Number(cursor.pendingStepDelta || 0), stepDelta);

    // Redact secrets immediately before storing turns in cursor or dispatching workers.
    const stampedNew = newTurns.map((t) => ({
      ...t,
      content: redactSecrets(String(t.content || "")),
      capturedAt: now,
    }));
    const pendingTurns = [...existingPending, ...stampedNew];
    let gate = shouldTriggerExtraction({
      newTurns: stampedNew,
      pendingTurns,
      config,
      stepDelta: effectiveStepDelta,
      force: false,
      now,
    });

    let convDeferredBatches = [];
    let deferredUserTurns = 0;
    if (!headlessBackend && config.stopFallback === "smart") {
      convDeferredBatches = listPendingBatchesSync(paths, project.key).filter(
        (b) => b.conversationId === input.conversationId && !Number(b.dispatchedAt || 0),
      );
      deferredUserTurns = convDeferredBatches.reduce(
        (sum, b) => sum + (b.turns || []).filter((t) => t.role === "user").length,
        0,
      );
      if (!gate.run && (gate.reason === "accumulating" || gate.reason === "below_min_chars") && deferredUserTurns > 0) {
        const currentUserTurns = pendingTurns.filter((t) => t.role === "user").length;
        const smartBatchTurns = Math.max(1, Number(config.smartBatchTurns ?? 6));
        const combinedChars =
          pendingTurns.reduce((s, t) => s + String(t.content || "").length, 0) +
          convDeferredBatches.reduce(
            (s, b) => s + (b.turns || []).reduce((inner, t) => inner + String(t.content || "").length, 0),
            0,
          );
        if (
          currentUserTurns > 0 &&
          currentUserTurns + deferredUserTurns >= smartBatchTurns &&
          combinedChars >= Number(config.minChars || 120)
        ) {
          gate = { run: true, reason: "smart_batch_turns" };
        }
      }
    }

    // The in-turn nudge already asked the main model, with the whole turn in context, whether this deep turn held
    // anything durable. Queueing the same turn only repeats that question on the next user turn with a truncated
    // excerpt, so a turn whose sole trigger is its depth is dropped here (explicit "remember" requests, batch and
    // idle triggers still queue as usual; earlier accumulated turns stay pending).
    const nudgedThisTurn =
      !headlessBackend && Number.isInteger(cursor.nudgedUserStep) && cursor.nudgedUserStep > prevLastStep;
    if (gate.run && gate.reason === "deep_work_turn" && nudgedThisTurn) {
      await atomicWriteJson(
        cursorFile,
        {
          ...cursor,
          projectKey: project.key,
          lastStep,
          lastStopAt: now,
          pendingStepDelta: existingPending.length > 0 ? Number(cursor.pendingStepDelta || 0) : 0,
          pendingTurns: existingPending,
          updatedAt: now,
        },
        { dataDir: paths.dataDir },
      );
      await logger.info("stop_skipped_after_nudge", {
        projectKey: project.key,
        conversationId: input.conversationId,
        userStep: cursor.nudgedUserStep,
        stepDelta: effectiveStepDelta,
        droppedTurns: stampedNew.length,
        pendingCount: existingPending.length,
      });
      return {};
    }

    if (!gate.run) {
      const hasAnyUserTurn = pendingTurns.some((t) => t.role === "user");
      await atomicWriteJson(
        cursorFile,
        {
          ...cursor,
          projectKey: project.key,
          lastStep,
          lastStopAt: now,
          pendingStepDelta: hasAnyUserTurn ? effectiveStepDelta : 0,
          pendingTurns: hasAnyUserTurn ? pendingTurns : [],
          updatedAt: now,
        },
        { dataDir: paths.dataDir },
      );
      await logger.debug("stop_accumulating", {
        projectKey: project.key,
        conversationId: input.conversationId,
        pendingCount: pendingTurns.length,
        stepDelta: effectiveStepDelta,
        reason: gate.reason,
      });
      return {};
    }

    // Sweep any stale unextracted turns from older idle conversations of the same project.
    const sweptTurns = await sweepStaleProjectCursors(paths, project.key, input.conversationId, config, now);
    const allPendingTurns = [...sweptTurns, ...pendingTurns];

    // Route 1: Headless runner available (agy CLI, ConversationService env, or configured OpenAI-compat) -> silent detached worker
    if (headlessBackend) {
      // Persist lastStep + redacted allPendingTurns + effectiveStepDelta BEFORE spawning so a lock_busy worker never drops turns.
      await atomicWriteJson(
        cursorFile,
        {
          ...cursor,
          projectKey: project.key,
          lastStep,
          lastStopAt: now,
          pendingStepDelta: effectiveStepDelta,
          pendingTurns: allPendingTurns,
          updatedAt: now,
        },
        { dataDir: paths.dataDir },
      );
      // Never write raw `lastUserInput` into unredacted job payload files.
      spawnWorker(
        paths,
        {
          conversationId: input.conversationId,
          transcriptPath: input.transcriptPath,
          cwd: input.cwd,
          workspacePaths: input.workspacePaths,
          terminationReason: input.terminationReason,
        },
        env,
      );
      await logger.info("stop_dispatched_worker", {
        projectKey: project.key,
        conversationId: input.conversationId,
        backend: headlessBackend,
        trigger: gate.reason,
        sweptCount: sweptTurns.length,
        envCaps: envCapabilities(env),
      });
      return {};
    }

    // Route 2: AGY Desktop App native Agent Loop (zero external API keys) -> graded Stop fallback policy
    const fallbackGate = shouldTriggerStopFallback({
      triggerReason: gate.reason,
      pendingTurns: allPendingTurns,
      deferredUserTurns,
      stepDelta: effectiveStepDelta,
      config,
      lastFallbackAt: Number(cursor.lastFallbackAt || 0),
      now,
    });
    if (fallbackGate.run) {
      const mergedTurns =
        convDeferredBatches.length > 0
          ? [...convDeferredBatches.flatMap((b) => b.turns || []), ...allPendingTurns]
          : allPendingTurns;
      const { batchId } = await savePendingExtract(
        paths,
        project,
        {
          conversationId: input.conversationId,
          turns: mergedTurns,
          trigger: fallbackGate.reason,
          dispatchedAt: now,
        },
        config,
      );
      for (const absorbed of convDeferredBatches) {
        await clearPendingExtract(paths, project.key, absorbed.batchId).catch(() => {});
      }
      await atomicWriteJson(
        cursorFile,
        {
          ...cursor,
          projectKey: project.key,
          lastStep,
          lastStopAt: now,
          lastFallbackAt: now,
          pendingStepDelta: 0,
          pendingTurns: [],
          updatedAt: now,
        },
        { dataDir: paths.dataDir },
      );
      await logger.info("stop_requested_subagent_fallback", {
        projectKey: project.key,
        conversationId: input.conversationId,
        batchId,
        trigger: fallbackGate.reason,
        fallbackMode: config.stopFallback,
        turnsQueued: mergedTurns.length,
        absorbedDeferredBatches: convDeferredBatches.length,
        sweptCount: sweptTurns.length,
        model: config.extractModel || "flash",
      });
      return {
        decision: "continue",
        reason: buildAppSubagentFallbackReason({
          project,
          trigger: fallbackGate.reason,
          model: config.extractModel || "flash",
          batchId,
        }),
      };
    }

    // Fallback deferred/disabled: persist pending turns for SessionStart Pending Sync hint or manual /memory-sync
    const { batchId } = await savePendingExtract(
      paths,
      project,
      {
        conversationId: input.conversationId,
        turns: allPendingTurns,
        trigger: gate.reason,
      },
      config,
    );
    await atomicWriteJson(
      cursorFile,
      {
        ...cursor,
        projectKey: project.key,
        lastStep,
        lastStopAt: now,
        pendingStepDelta: 0,
        pendingTurns: [],
        updatedAt: now,
      },
      { dataDir: paths.dataDir },
    );
    await logger.info("stop_queued_pending_only", {
      projectKey: project.key,
      conversationId: input.conversationId,
      batchId,
      fallbackMode: config.stopFallback,
      fallbackSkipped: fallbackGate.reason,
      turnsQueued: allPendingTurns.length,
    });
    return {};
  }

  return {};
}

async function main() {
  const event = String(process.argv[2] || "").trim();
  const input = await readStdinJson();
  let output = {};
  try {
    output = await handleHookEvent(event, input);
  } catch {
    // Fail open: memory hook errors must never block the agent loop.
    output = {};
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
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
  main().catch(() => {
    process.stdout.write("{}\n");
    process.exit(0);
  });
}
