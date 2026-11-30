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
  buildInjectionBlock,
  consumeBackgroundSaveNotices,
  getProjectPaths,
  isDreamDueSync,
  readJsonSync,
  recordSessionActivity,
  savePendingExtract,
} from "./store.mjs";
import {
  extractIncrementalTurns,
  hasMemoryWriteToolCallSince,
  latestCheckpointStep,
  latestUserInputStep,
  readOpeningUserPromptSync,
  readTranscriptSync,
  readTranscriptTailSync,
} from "./transcript.mjs";
import { cursorPathFor, shouldTriggerExtraction, sweepStaleProjectCursors } from "./worker.mjs";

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
    `2. Decide whether any durable, reusable knowledge deserves retention: test-box/staging/SSH access patterns & env setup (\`topics/infra.md\`, aliases/env-var names only, NEVER secrets), verified build/test/deploy commands, hard-won debugging pitfalls (\`topics/debugging.md\`), architectural decisions/conventions, or standing user preferences/corrections. Do NOT overgeneralize a single-task request into a standing preference, and never store secrets or transient status.`,
    `3. If worth keeping, save via \`memory_write(..., cwd="${cwd}", batchId="${batchId}", clearPending=true)\` on your final write (keep MEMORY.md <= 180 lines; place bulky details in topics/<slug>.md and link them). If nothing merits retention, call \`memory_delete(scope="pending", batchId="${batchId}", cwd="${cwd}")\`.`,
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
    const dreamDue = Boolean(config.dreamHintOnSessionStart && isDreamDueSync(paths, project, config));
    const block = buildInjectionBlock(paths, project, config.inject, {
      dreamDue,
      dreamModel: config.dreamModel || config.extractModel || "flash",
    });
    await logger.info("session_start", {
      projectKey: project.key,
      injected: Boolean(block),
      dreamDue,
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

    // 1. Re-inject the memory index once after AGY compacts the session (a new CHECKPOINT step appeared).
    if (Number(input?.invocationNum || 0) === 0) {
      const checkpoint = latestCheckpointStep(readTranscriptSync(input.transcriptPath));
      if (checkpoint !== null && cursor.lastCheckpoint !== checkpoint) {
        // Compaction drops previously injected recall blocks from context, so they become eligible again.
        cursor = { ...cursor, lastCheckpoint: checkpoint, recalledIds: [] };
        cursorChanged = true;
        const block = buildInjectionBlock(paths, project, config.inject);
        if (block) blocks.push(block);
        await logger.info("compaction_reinject", {
          projectKey: project.key,
          checkpoint,
          injected: Boolean(block),
        });
      }
    }

    // 2. Once per explicit user request: background-save notices + relevant topic recall. Checked on every
    //    invocation and de-duplicated by USER_INPUT step index, so it fires on whichever model call first
    //    sees the new request.
    const recallCfg = config.recall || {};
    const wantsRecall = recallCfg.enabled !== false;
    const wantsNotices = config.notifyBackgroundSaves !== false;
    if (wantsRecall || wantsNotices) {
      const latestUser = latestUserInputStep(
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
              invocationNum: Number(input?.invocationNum || 0),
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
    const { turns: newTurns, lastStep } = extractIncrementalTurns(jsonl, prevLastStep, {
      includeTools: config.extractToolActivity !== false,
    });
    const stepDelta = Math.max(0, lastStep - prevLastStep);
    const effectiveStepDelta = Math.max(Number(cursor.pendingStepDelta || 0), stepDelta);

    // If THIS conversation already succeeded in calling MCP `memory_write` since `prevLastStep`,
    // count the session toward Auto Dream and skip redundant background extraction.
    const wroteViaToolThisTurn = hasMemoryWriteToolCallSince(jsonl, prevLastStep);
    if (wroteViaToolThisTurn) {
      await recordSessionActivity(paths, project, input.conversationId);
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
      await logger.info("stop_already_saved_via_mcp", {
        projectKey: project.key,
        conversationId: input.conversationId,
      });
      return {};
    }

    // Redact secrets immediately before storing turns in cursor or dispatching workers.
    const stampedNew = newTurns.map((t) => ({
      ...t,
      content: redactSecrets(String(t.content || "")),
      capturedAt: now,
    }));
    const pendingTurns = [...(Array.isArray(cursor.pendingTurns) ? cursor.pendingTurns : []), ...stampedNew];
    const gate = shouldTriggerExtraction({
      newTurns: stampedNew,
      pendingTurns,
      config,
      stepDelta: effectiveStepDelta,
      force: false,
      now,
    });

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
    const headlessBackend = detectBackend(config, env);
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

    // Route 2: AGY Desktop App native Agent Loop (zero external API keys) -> queue per-batch redacted turns & request Flash subagent
    if (config.stopFallback) {
      const { batchId } = await savePendingExtract(paths, project, {
        conversationId: input.conversationId,
        turns: allPendingTurns,
        trigger: gate.reason,
      });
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
      await logger.info("stop_requested_subagent_fallback", {
        projectKey: project.key,
        conversationId: input.conversationId,
        batchId,
        trigger: gate.reason,
        turnsQueued: allPendingTurns.length,
        sweptCount: sweptTurns.length,
        model: config.extractModel || "flash",
      });
      return {
        decision: "continue",
        reason: buildAppSubagentFallbackReason({
          project,
          trigger: gate.reason,
          model: config.extractModel || "flash",
          batchId,
        }),
      };
    }

    // Fallback disabled: simply persist pending turns for manual /memory extraction
    const { batchId } = await savePendingExtract(paths, project, {
      conversationId: input.conversationId,
      turns: allPendingTurns,
      trigger: gate.reason,
    });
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
