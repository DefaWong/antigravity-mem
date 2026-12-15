#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.mjs";
import { isInternalInvocation } from "./internal-guard.mjs";
import { createLogger } from "./logger.mjs";
import { USER_SCOPE_KEY, isExcludedWorkspace, resolveProject } from "./project.mjs";
import { buildRecallBlock, loadRecallCandidates, selectRelevantSections } from "./recall.mjs";
import { redactSecrets } from "./redact.mjs";
import { selectBackend } from "./runner/index.mjs";
import { isEntrypoint } from "./runtime.mjs";
import { enqueueSidecarJob } from "./sidecar-state.mjs";
import {
  atomicWriteJson,
  buildBackgroundSaveNoticeBlock,
  buildInjectionBlock,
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
  extractTouchedTopicsInEpoch,
  latestCheckpointStep,
  latestUserInputStep,
  readOpeningUserPromptSync,
  readTranscriptSync,
  readTranscriptTailSync,
} from "./transcript.mjs";
import {
  backfillPrecedingContextIfNeeded,
  cursorPathFor,
  hasExplicitRememberIntent,
  shouldTriggerExtraction,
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

function dispatchWorker(paths, payload, env = process.env, backend = "") {
  if (backend === "sidecar") {
    enqueueSidecarJob(paths, payload);
    return;
  }
  const detachedDir = paths.detachedJobsDir || join(paths.stateDir, "detached-jobs");
  mkdirSync(detachedDir, { recursive: true, mode: 0o700 });
  const payloadFile = join(
    detachedDir,
    `job-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`,
  );
  writeFileSync(payloadFile, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });

  const child = spawn(process.execPath, [WORKER_PATH, "--payload-file", payloadFile], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  child.unref();
}

function mergeTouchedTopics(cursor, jsonl, project, paths) {
  if (!project) return Array.isArray(cursor.touchedTopics) ? cursor.touchedTopics : [];
  const proj = getProjectPaths(paths, project.key);
  const prevCheckpoint = Number.isInteger(cursor.lastCheckpoint) ? cursor.lastCheckpoint : -1;
  const latestCp = latestCheckpointStep(jsonl);
  const compacted = latestCp !== null && latestCp > prevCheckpoint;
  const epochStart = compacted ? latestCp : prevCheckpoint;
  const fresh = extractTouchedTopicsInEpoch(jsonl, epochStart, {
    projectKey: project.key,
    topicsDir: proj.topicsDir,
  });
  const base = compacted ? [] : Array.isArray(cursor.touchedTopics) ? cursor.touchedTopics : [];
  return [...new Set([...base, ...fresh])].slice(-100);
}

export async function handleHookEvent(
  event,
  input,
  { env = process.env, spawnWorker = dispatchWorker, detectBackend = selectBackend } = {},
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

  const project = resolveProject(input?.cwd, input?.workspacePaths, { projectsDir: paths.projectsDir });
  const userOnly = !project;
  const scopeKey = project?.key || USER_SCOPE_KEY;
  const projectKeyForLog = project ? project.key : null;
  if (isExcludedWorkspace(project, config.excludePaths, { cwd: input?.cwd, workspacePaths: input?.workspacePaths })) {
    return {};
  }

  if (event === "session-start") {
    const headlessBackend = detectBackend(config, env, paths);
    let pendingBatches = listPendingBatchesSync(paths, scopeKey);
    let pendingDrainDispatched = false;

    if (headlessBackend && pendingBatches.length > 0) {
      // Active backlog consumer: enqueue a drain-pending job instead of pruning so aged-out batches are rescued
      // when the Sidecar returns online; consumed batches are deleted on success and Auto Dream chains afterwards.
      spawnWorker(
        paths,
        {
          mode: "drain-pending",
          conversationId: input?.conversationId || "",
          transcriptPath: input?.transcriptPath || "",
          cwd: project ? input?.cwd || project.cwd : "",
          workspacePaths: project ? input?.workspacePaths : [],
          ...(userOnly ? { userOnly: true } : {}),
        },
        env,
        headlessBackend,
      );
      pendingDrainDispatched = true;
    } else {
      await prunePendingBatches(paths, scopeKey, config);
      if (pendingBatches.length > 0) {
        pendingBatches = listPendingBatchesSync(paths, scopeKey);
      }
    }

    // When a workspace session sees an active headless backend, also drain any offline global `_user` backlog
    // independently so preferences queued in earlier projectless sessions do not wait for another projectless chat.
    let userPendingDrainDispatched = false;
    if (!userOnly && headlessBackend) {
      const userPendingBatches = listPendingBatchesSync(paths, USER_SCOPE_KEY);
      if (userPendingBatches.length > 0) {
        spawnWorker(
          paths,
          {
            mode: "drain-pending",
            conversationId: input?.conversationId || "",
            transcriptPath: input?.transcriptPath || "",
            cwd: "",
            workspacePaths: [],
            userOnly: true,
          },
          env,
          headlessBackend,
        );
        userPendingDrainDispatched = true;
      }
    }

    const dreamThresholdMet = Boolean(!userOnly && isDreamDueSync(paths, project, config));

    // When a headless backend is active and Auto Dream is due (with no queued pending batches blocking it),
    // dispatch a silent standalone background dream job so projects saved proactively via MCP never starve Auto Dream.
    const headlessDreamDispatched = Boolean(
      !userOnly && headlessBackend && config.dreamEnabled !== false && dreamThresholdMet && pendingBatches.length === 0,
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
        headlessBackend,
      );
    }

    const showPendingHint = !headlessBackend && pendingBatches.length > 0;
    const pendingTurnsCount = showPendingHint
      ? pendingBatches.reduce((sum, b) => sum + (Array.isArray(b.turns) ? b.turns.length : 0), 0)
      : 0;
    const rawDreamDue = Boolean(!userOnly && !headlessBackend && config.dreamHintOnSessionStart && dreamThresholdMet);
    const dreamDue = pendingBatches.length > 0 ? false : rawDreamDue;
    const block = buildInjectionBlock(paths, project, config.inject, {
      dreamDue,
      pendingCount: showPendingHint ? pendingBatches.length : 0,
      pendingTurnsCount,
      pendingMaxAgeDays: config.pendingMaxAgeDays,
      pendingMaxBatches: config.pendingMaxBatches,
    });

    await logger.info("session_start", {
      projectKey: projectKeyForLog,
      ...(userOnly ? { scope: "user" } : {}),
      injected: Boolean(block),
      headlessBackend: headlessBackend || null,
      ...(pendingDrainDispatched ? { pendingDrainDispatched: true } : {}),
      ...(userPendingDrainDispatched ? { userPendingDrainDispatched: true } : {}),
      ...(headlessDreamDispatched ? { dreamDispatchedHeadless: true } : {}),
      dreamDue,
      ...(rawDreamDue && pendingBatches.length > 0 ? { dreamDeferredByPending: true } : {}),
      pendingBatches: pendingBatches.length,
      ...(showPendingHint ? { pendingHintInjected: true } : {}),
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
      projectKey: projectKeyForLog,
      scope: userOnly ? "user" : "project",
      lastStep: -1,
      lastCheckpoint: null,
      lastStopAt: 0,
      pendingStepDelta: 0,
      pendingTurns: [],
    });
    let cursorChanged = false;
    const blocks = [];
    const invocationNum = Number(input?.invocationNum || 0);

    // 1. Re-inject the memory index once after AGY compacts the session (a new CHECKPOINT step appeared).
    let fullJsonlForEpoch = "";
    if (invocationNum === 0) {
      fullJsonlForEpoch = readTranscriptSync(input.transcriptPath);
      const checkpoint = latestCheckpointStep(fullJsonlForEpoch);
      if (checkpoint !== null && cursor.lastCheckpoint !== checkpoint) {
        // Compaction drops previously injected recall blocks and earlier topic reads from context, so they become eligible again.
        cursor = { ...cursor, lastCheckpoint: checkpoint, recalledIds: [], touchedTopics: [] };
        cursorChanged = true;
        const block = buildInjectionBlock(paths, project, config.inject);
        if (block) blocks.push(block);
        await logger.info("compaction_reinject", {
          projectKey: projectKeyForLog,
          ...(userOnly ? { scope: "user" } : {}),
          checkpoint,
          injected: Boolean(block),
        });
      }
    }

    // 2. Once per explicit user request: background-save notices + zero-model relevant topic recall (project sessions only).
    const recallCfg = config.recall || {};
    const wantsRecall = !userOnly && recallCfg.enabled !== false;
    const wantsNotices = config.notifyBackgroundSaves === true;

    if (wantsRecall || wantsNotices) {
      const scanJsonl =
        fullJsonlForEpoch ||
        readTranscriptTailSync(input.transcriptPath, Number(recallCfg.transcriptTailBytes) || undefined);
      const latestUser = latestUserInputStep(scanJsonl);
      const lastRecallStep = Number.isInteger(cursor.lastRecallStep) ? cursor.lastRecallStep : -1;
      if (latestUser && latestUser.stepIndex > lastRecallStep) {
        cursor = { ...cursor, lastRecallStep: latestUser.stepIndex };
        cursorChanged = true;

        if (wantsNotices) {
          const notices = await consumeBackgroundSaveNotices(paths, scopeKey);
          const noticeBlock = buildBackgroundSaveNoticeBlock(project, notices);
          if (noticeBlock) {
            blocks.push(noticeBlock);
            await logger.info("background_save_notice", {
              projectKey: projectKeyForLog,
              ...(userOnly ? { scope: "user" } : {}),
              conversationId: input.conversationId,
              notices: notices.length,
            });
          }
        }

        if (wantsRecall && project) {
          const startedAt = performance.now();
          const already = new Set(Array.isArray(cursor.recalledIds) ? cursor.recalledIds : []);
          const mergedTouched = mergeTouchedTopics(cursor, scanJsonl, project, paths);
          const touchedTopics = new Set(mergedTouched);
          const candidates = loadRecallCandidates(getProjectPaths(paths, project.key).topicsDir);
          const result = selectRelevantSections(latestUser.content, candidates, recallCfg, already, touchedTopics);
          const block = buildRecallBlock(project, result.selected, recallCfg);
          if (block) blocks.push(block);
          const selectedIds = result.selected.map((c) => c.id);
          cursor = {
            ...cursor,
            recalledIds: [...already, ...selectedIds].slice(-200),
            touchedTopics: mergedTouched,
          };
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
              ...(touchedTopics.size > 0 ? { suppressedTopics: [...touchedTopics] } : {}),
              selected: result.selected.map((c) => ({ id: c.id, score: Math.round(c.score * 100) / 100 })),
              tookMs: Math.round((performance.now() - startedAt) * 10) / 10,
              inputKeys: Object.keys(input || {}).sort(),
            });
          }
        }
      }
    }

    if (cursorChanged) {
      await atomicWriteJson(
        cursorFile,
        { ...cursor, projectKey: projectKeyForLog, scope: userOnly ? "user" : "project", updatedAt: Date.now() },
        { dataDir: paths.dataDir },
      );
    }
    return injectEnvelope(blocks.join("\n\n"));
  }

  if (event === "stop") {
    if (!input?.conversationId || !input?.transcriptPath) return {};

    const now = Date.now();
    const cursorFile = cursorPathFor(paths, input.conversationId);
    const cursor = readJsonSync(cursorFile, {
      conversationId: input.conversationId,
      projectKey: projectKeyForLog,
      scope: userOnly ? "user" : "project",
      lastStep: -1,
      lastCheckpoint: null,
      lastStopAt: 0,
      pendingStepDelta: 0,
      pendingTurns: [],
    });

    if (input?.continuationActive) {
      const jsonl = readTranscriptSync(input.transcriptPath);
      const prevLastStep = Number(cursor.lastStep ?? -1);
      const { lastStep } = extractIncrementalTurns(jsonl, prevLastStep, { includeTools: false });
      if (lastStep > prevLastStep) {
        await atomicWriteJson(
          cursorFile,
          {
            ...cursor,
            projectKey: projectKeyForLog,
            scope: userOnly ? "user" : "project",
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
    const touchedTopicsPatch = project ? { touchedTopics: mergeTouchedTopics(cursor, jsonl, project, paths) } : {};
    const includeTools = config.extractToolActivity !== false;
    let {
      turns: newTurns,
      lastStep,
      matchedPriorBgTask,
      matchedPriorBgUser,
    } = extractIncrementalTurns(jsonl, prevLastStep, { includeTools });
    let stepDelta = Math.max(0, lastStep - prevLastStep);

    // Inspect MCP `memory_write` activity since `prevLastStep`:
    // - A pending-batch drain (`clearPending=true`, e.g. from `/memory-sync`) archives PRIOR turns and must NEVER
    //   mark the current turn's own work as already saved.
    // - In projectless (user-only) sessions, a direct `scope="user"` write already covers the turn unless another
    //   explicit remember request followed it or earlier unsaved `cursor.pendingTurns` remain.
    // - In project sessions, a direct user-only write (`scope="user"`) must not suppress project extraction; a
    //   direct project/topic write skips redundant extraction only when no substantial post-write work remains.
    const writes = analyzeMemoryWritesSince(jsonl, prevLastStep);
    const deepWorkSteps = Math.max(1, Number(config.deepWorkSteps || 10));
    const existingPending = Array.isArray(cursor.pendingTurns) ? cursor.pendingTurns : [];
    const headlessBackend = detectBackend(config, env, paths);

    if (userOnly) {
      if (writes.wroteDirectUser) {
        const writeBoundary =
          writes.lastDirectUserWriteStep >= 0 ? writes.lastDirectUserWriteStep : writes.lastDirectWriteStep;
        const postWrite = extractIncrementalTurns(jsonl, writeBoundary, { includeTools });
        const hasPostRemember =
          postWrite.turns.some((t) => t.role === "user") && hasExplicitRememberIntent(postWrite.turns);

        if (!hasPostRemember && existingPending.length === 0) {
          await atomicWriteJson(
            cursorFile,
            {
              ...cursor,
              projectKey: null,
              scope: "user",
              lastStep,
              lastStopAt: now,
              pendingStepDelta: 0,
              pendingTurns: [],
              updatedAt: now,
            },
            { dataDir: paths.dataDir },
          );
          const backlogCount = headlessBackend ? listPendingBatchesSync(paths, scopeKey).length : 0;
          let pendingDrainDispatched = false;
          if (headlessBackend && backlogCount > 0) {
            spawnWorker(
              paths,
              {
                mode: "drain-pending",
                conversationId: input.conversationId,
                transcriptPath: input.transcriptPath,
                cwd: "",
                workspacePaths: [],
                userOnly: true,
              },
              env,
              headlessBackend,
            );
            pendingDrainDispatched = true;
          }
          await logger.info("stop_already_saved_via_mcp", {
            projectKey: null,
            scope: "user",
            conversationId: input.conversationId,
            scopes: writes.scopes,
            ...(pendingDrainDispatched ? { pendingDrainDispatched: true } : {}),
          });
          return {};
        }

        if (hasPostRemember) {
          newTurns = postWrite.turns;
          matchedPriorBgTask = postWrite.matchedPriorBgTask;
          matchedPriorBgUser = postWrite.matchedPriorBgUser || matchedPriorBgUser;
          stepDelta = Math.max(0, lastStep - writeBoundary);
        } else {
          newTurns = [];
          matchedPriorBgTask = false;
          stepDelta = 0;
        }
      }
    } else if (writes.wroteDirectProjectOrTopic) {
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
            ...touchedTopicsPatch,
            projectKey: project.key,
            scope: "project",
            lastStep,
            lastStopAt: now,
            pendingStepDelta: 0,
            pendingTurns: [],
            updatedAt: now,
          },
          { dataDir: paths.dataDir },
        );
        const backlogCount = headlessBackend ? listPendingBatchesSync(paths, project.key).length : 0;
        let pendingDrainDispatched = false;
        let dreamDispatched = false;
        if (headlessBackend && backlogCount > 0) {
          spawnWorker(
            paths,
            {
              mode: "drain-pending",
              conversationId: input.conversationId,
              transcriptPath: input.transcriptPath,
              cwd: input.cwd || project.cwd,
              workspacePaths: input.workspacePaths,
            },
            env,
            headlessBackend,
          );
          pendingDrainDispatched = true;
        } else if (headlessBackend && config.dreamEnabled !== false && isDreamDueSync(paths, project, config)) {
          spawnWorker(
            paths,
            {
              mode: "dream",
              conversationId: input.conversationId,
              transcriptPath: input.transcriptPath,
              cwd: input.cwd || project.cwd,
              workspacePaths: input.workspacePaths,
            },
            env,
            headlessBackend,
          );
          dreamDispatched = true;
        }
        await logger.info("stop_already_saved_via_mcp", {
          projectKey: project.key,
          conversationId: input.conversationId,
          scopes: writes.scopes,
          ...(pendingDrainDispatched ? { pendingDrainDispatched: true } : {}),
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
    // In projectless sessions, ordinary turns without explicit remember intent are never accumulated;
    // when an explicit remember turn references earlier context ("Remember that for next time." / "记一下刚才说的"),
    // backfill the immediately preceding exchange on demand from the transcript without accumulating routine turns.
    let newTurnsToQueue =
      userOnly && !hasExplicitRememberIntent(stampedNew) ? [] : stampedNew;
    if (userOnly && newTurnsToQueue.length > 0) {
      newTurnsToQueue = backfillPrecedingContextIfNeeded(newTurnsToQueue, existingPending, jsonl, prevLastStep, now);
    }
    const pendingTurns = [...existingPending, ...newTurnsToQueue];
    const gate = shouldTriggerExtraction({
      newTurns: stampedNew,
      pendingTurns: userOnly ? [...existingPending, ...stampedNew] : pendingTurns,
      config,
      stepDelta: effectiveStepDelta,
      force: false,
      userOnly,
      now,
    });

    if (!gate.run) {
      const hasAnyUserTurn = !userOnly && pendingTurns.some((t) => t.role === "user");
      await atomicWriteJson(
        cursorFile,
        {
          ...cursor,
          ...touchedTopicsPatch,
          projectKey: projectKeyForLog,
          scope: userOnly ? "user" : "project",
          lastStep,
          lastStopAt: now,
          pendingStepDelta: hasAnyUserTurn ? effectiveStepDelta : 0,
          pendingTurns: hasAnyUserTurn ? pendingTurns : [],
          updatedAt: now,
        },
        { dataDir: paths.dataDir },
      );
      await logger.debug(userOnly ? "stop_skipped_projectless" : "stop_accumulating", {
        projectKey: projectKeyForLog,
        ...(userOnly ? { scope: "user" } : {}),
        conversationId: input.conversationId,
        pendingCount: hasAnyUserTurn ? pendingTurns.length : 0,
        stepDelta: userOnly ? 0 : effectiveStepDelta,
        reason: gate.reason,
      });
      return {};
    }

    // Sweep any stale unextracted turns from older idle conversations of the same project (or prior failed projectless remember turns).
    const sweptTurns = await sweepStaleProjectCursors(paths, scopeKey, input.conversationId, config, now);
    const allPendingTurns = [...sweptTurns, ...pendingTurns];

    // Route 1: Built-in Sidecar (or direct ConversationService env) -> silent background worker
    if (headlessBackend) {
      // Persist lastStep + redacted allPendingTurns + effectiveStepDelta BEFORE dispatching so a busy worker never drops turns.
      await atomicWriteJson(
        cursorFile,
        {
          ...cursor,
          ...touchedTopicsPatch,
          projectKey: projectKeyForLog,
          scope: userOnly ? "user" : "project",
          lastStep,
          lastStopAt: now,
          pendingStepDelta: userOnly ? 0 : effectiveStepDelta,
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
          cwd: project ? input.cwd || project.cwd : "",
          workspacePaths: project ? input.workspacePaths : [],
          ...(userOnly ? { userOnly: true } : {}),
          terminationReason: input.terminationReason,
        },
        env,
        headlessBackend,
      );
      await logger.info("stop_dispatched_worker", {
        projectKey: projectKeyForLog,
        ...(userOnly ? { scope: "user" } : {}),
        conversationId: input.conversationId,
        backend: headlessBackend,
        dispatchMode: headlessBackend === "sidecar" ? "sidecar_queue" : "detached_worker",
        trigger: gate.reason,
        sweptCount: sweptTurns.length,
        envCaps: envCapabilities(env),
      });
      return {};
    }

    // Route 2: No headless backend available (e.g. CLI/IDE or temporary circuit cooldown) -> quietly queue pending
    // batches with zero chat interruption; auto-digested on the next Sidecar run or manually via `/memory-sync`.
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
        ...touchedTopicsPatch,
        projectKey: projectKeyForLog,
        scope: userOnly ? "user" : "project",
        lastStep,
        lastStopAt: now,
        pendingStepDelta: 0,
        pendingTurns: [],
        updatedAt: now,
      },
      { dataDir: paths.dataDir },
    );
    await logger.info("stop_queued_pending_only", {
      projectKey: projectKeyForLog,
      ...(userOnly ? { scope: "user" } : {}),
      conversationId: input.conversationId,
      batchId,
      trigger: gate.reason,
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

if (isEntrypoint(import.meta.url)) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
