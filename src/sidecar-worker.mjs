import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch } from "node:fs";
import { join } from "node:path";

import { loadConfig } from "./config.mjs";
import { createLogger } from "./logger.mjs";
import { isConversationApiAvailable } from "./runner/conversation-api.mjs";
import { SELF_HEAL_COOLDOWN_MS, consumeSelfHealBudget, isAbortError } from "./runner/index.mjs";
import {
  SIDECAR_HEARTBEAT_INTERVAL_MS,
  SIDECAR_JOB_MAX_AGE_MS,
  SIDECAR_POLL_INTERVAL_MS,
  isPidAlive,
} from "./sidecar-state.mjs";
import { atomicWriteJson, readJsonSync } from "./store.mjs";
import { processWorkerPayload } from "./worker.mjs";

const PROCESSING_RE = /^(job-[^/]+\.json)\.processing\.(\d+)$/;
const JOB_FILE_RE = /^job-[^/]+\.json$/;
const TMP_FILE_RE = /^\.tmp-[^/]+\.json$/;
const STALE_TMP_MS = 5 * 60_000;

function safeRemoveOwnedHeartbeat(paths, pid = process.pid) {
  const file = paths?.sidecarStateFile;
  if (!file || !existsSync(file)) return;
  try {
    const current = readJsonSync(file, null);
    if (!current || Number(current.pid) === Number(pid)) {
      rmSync(file, { force: true });
    }
  } catch {
    // ignore cleanup errors
  }
}

/**
 * Drain queued jobs from `~/.antigravity-mem/.state/jobs/` sequentially (FIFO).
 * Recovers orphaned `.processing.<deadPid>` files from prior crashes and prunes expired jobs.
 */
export async function drainSidecarJobsOnce({
  paths,
  env = process.env,
  loadCfg = loadConfig,
  processPayload = processWorkerPayload,
  logger = null,
  now = () => Date.now(),
  shouldContinue = () => true,
  signal = null,
  onJobOutcome = null,
} = {}) {
  const jobsDir = paths?.jobsDir || join(paths.stateDir, "jobs");
  let entries = [];
  try {
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
    entries = readdirSync(jobsDir).sort();
  } catch {
    return { processed: 0, failed: 0, recovered: 0, expired: 0 };
  }

  let processed = 0;
  let failed = 0;
  let recovered = 0;
  let expired = 0;
  const currentTime = now();

  // Pass 1: recover dead-PID orphaned `.processing.<pid>` files and prune stale `.tmp-*` files.
  for (const name of entries) {
    const full = join(jobsDir, name);
    if (TMP_FILE_RE.test(name)) {
      try {
        const st = statSync(full);
        if (currentTime - st.mtimeMs > STALE_TMP_MS) {
          rmSync(full, { force: true });
        }
      } catch {
        // ignore
      }
      continue;
    }
    const procMatch = PROCESSING_RE.exec(name);
    if (!procMatch) continue;
    const ownerPid = Number(procMatch[2]);
    try {
      const st = statSync(full);
      // Always expire ancient processing files even if the old PID was later recycled by another process.
      if (currentTime - st.mtimeMs > SIDECAR_JOB_MAX_AGE_MS) {
        rmSync(full, { force: true });
        expired += 1;
        continue;
      }
      if (isPidAlive(ownerPid)) continue;
      renameSync(full, join(jobsDir, procMatch[1]));
      recovered += 1;
    } catch {
      // ignore races
    }
  }

  if (recovered > 0) {
    try {
      entries = readdirSync(jobsDir).sort();
    } catch {
      return { processed, failed, recovered, expired };
    }
  }

  // Pass 2: atomically claim and execute each queued `job-*.json` file in FIFO order.
  for (const name of entries) {
    if (!shouldContinue()) break;
    if (!JOB_FILE_RE.test(name)) continue;

    const { config, paths: freshPaths } = loadCfg(env);
    if (!config.enabled) break;

    const jobPath = join(jobsDir, name);
    const claimedPath = `${jobPath}.processing.${process.pid}`;
    try {
      renameSync(jobPath, claimedPath);
    } catch {
      // Already claimed or removed by another pass/process.
      continue;
    }

    let requeueOnAbort = false;
    let jobEvent = null;
    try {
      const st = statSync(claimedPath);
      if (now() - st.mtimeMs > SIDECAR_JOB_MAX_AGE_MS) {
        expired += 1;
        await logger?.warn?.("sidecar_job_expired", { file: name });
        continue;
      }

      const payload = JSON.parse(readFileSync(claimedPath, "utf8"));
      mkdirSync(freshPaths.cursorsDir, { recursive: true, mode: 0o700 });
      const outcome = await processPayload(payload, { config, paths: freshPaths, env, signal });
      processed += 1;
      jobEvent = { ok: true, outcome, payload };
    } catch (err) {
      if (isAbortError(err, signal)) {
        requeueOnAbort = true;
        await logger?.info?.("sidecar_job_requeued_on_shutdown", { file: name });
        break;
      }
      failed += 1;
      await logger?.error?.("sidecar_job_failed", err, { file: name });
      jobEvent = { ok: false, error: err };
    } finally {
      if (requeueOnAbort) {
        try {
          renameSync(claimedPath, jobPath);
        } catch {
          rmSync(claimedPath, { force: true });
        }
      } else {
        rmSync(claimedPath, { force: true });
      }
    }
    if (jobEvent) {
      await onJobOutcome?.(jobEvent);
    }
  }

  return { processed, failed, recovered, expired };
}

/**
 * Start the long-lived Antigravity Sidecar worker daemon.
 * Holds `ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN` strictly in memory, publishes a secret-free
 * heartbeat to `.state/sidecar.json`, and drains `.state/jobs/` via `fs.watch` + fallback polling.
 */
export async function startSidecarWorker({
  env = process.env,
  version = "",
  loadCfg = loadConfig,
  processPayload = processWorkerPayload,
  heartbeatIntervalMs = SIDECAR_HEARTBEAT_INTERVAL_MS,
  pollIntervalMs = SIDECAR_POLL_INTERVAL_MS,
  shutdownGraceMs = null,
  minSelfHealUptimeMs = 30_000,
  selfHealCooldownMs = SELF_HEAL_COOLDOWN_MS,
  consecutiveConnFailureThreshold = 2,
  onFatalExit = (code) => process.exit(code),
  installSignalHandlers = true,
  now = () => Date.now(),
} = {}) {
  const { config: initialConfig, paths } = loadCfg(env);
  const effectiveShutdownGraceMs =
    Number.isFinite(Number(shutdownGraceMs)) && Number(shutdownGraceMs) > 0
      ? Number(shutdownGraceMs)
      : Math.min(15_000, Number(initialConfig.runnerTimeoutMs || 90_000));
  const logger = createLogger(paths.logFile, "sidecar", { debug: initialConfig.debug });
  const startedAt = now();
  const shutdownController = new AbortController();
  let stopped = false;
  let selfHealTriggered = false;
  let consecutiveConnFailures = 0;
  let draining = false;
  let drainRequested = false;
  let activeDrain = null;
  let watcher = null;
  let heartbeatTimer = null;
  let pollTimer = null;
  let idleTimer = null;

  const lsReady = isConversationApiAvailable(env);

  const cleanupRuntimeResources = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
      watcher = null;
    }
    if (installSignalHandlers) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  };

  const triggerSelfHeal = async (reason) => {
    if (stopped || selfHealTriggered) return;
    const uptimeMs = Math.max(0, now() - startedAt);
    if (uptimeMs < minSelfHealUptimeMs) {
      await logger.warn("sidecar_self_heal_suppressed_early", {
        pid: process.pid,
        reason,
        uptimeMs,
        minSelfHealUptimeMs,
      });
      return;
    }
    const budget = await consumeSelfHealBudget(paths, {
      reason,
      cooldownMs: selfHealCooldownMs,
      now: now(),
    });
    if (!budget.allowed) {
      await logger.warn("sidecar_self_heal_cooldown_active", {
        pid: process.pid,
        reason,
        remainingMs: budget.remainingMs,
        attempts: budget.attempts || 0,
      });
      return;
    }
    selfHealTriggered = true;
    stopped = true;
    cleanupRuntimeResources();
    safeRemoveOwnedHeartbeat(paths, process.pid);
    await logger.warn("sidecar_self_heal_restart", {
      pid: process.pid,
      reason,
      uptimeMs,
      attempts: budget.attempts,
      consecutiveConnFailures,
    });
    onFatalExit(1);
  };

  const handleJobOutcome = async ({ ok, outcome, error }) => {
    const authFailure = Boolean(outcome?.authFailure || error?.authFailure);
    const connectionFailure = Boolean(outcome?.connectionFailure || error?.connectionFailure);
    if (ok && outcome?.status === "completed") {
      consecutiveConnFailures = 0;
      return;
    }
    if (authFailure) {
      await triggerSelfHeal("auth_failure");
      return;
    }
    if (connectionFailure) {
      consecutiveConnFailures += 1;
      if (consecutiveConnFailures >= consecutiveConnFailureThreshold) {
        await triggerSelfHeal("consecutive_connection_failures");
      }
    }
  };

  const writeHeartbeat = async () => {
    if (stopped) return;
    const { config: curConfig, paths: curPaths } = loadCfg(env);
    if (!lsReady || !curConfig.enabled) {
      safeRemoveOwnedHeartbeat(curPaths, process.pid);
      return;
    }
    await atomicWriteJson(
      curPaths.sidecarStateFile,
      {
        pid: process.pid,
        startedAt,
        updatedAt: now(),
        ready: true,
        version: String(version || ""),
      },
      { dataDir: curPaths.dataDir },
    );
  };

  const triggerDrain = () => {
    if (stopped || !lsReady) return Promise.resolve({ processed: 0, failed: 0, recovered: 0, expired: 0 });
    if (draining) {
      drainRequested = true;
      return activeDrain;
    }
    draining = true;
    activeDrain = (async () => {
      const totals = { processed: 0, failed: 0, recovered: 0, expired: 0 };
      try {
        do {
          drainRequested = false;
          const res = await drainSidecarJobsOnce({
            paths,
            env,
            loadCfg,
            processPayload,
            logger,
            now,
            shouldContinue: () => !stopped,
            signal: shutdownController.signal,
            onJobOutcome: handleJobOutcome,
          });
          totals.processed += res.processed;
          totals.failed += res.failed;
          totals.recovered += res.recovered;
          totals.expired += res.expired;
        } while (drainRequested && !stopped);
      } finally {
        draining = false;
        activeDrain = null;
      }
      return totals;
    })();
    return activeDrain;
  };

  const onSignal = () => {
    void stop().finally(() => process.exit(0));
  };

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    // Abort any in-flight ConversationService poll immediately so its finally block executes DeleteConversation
    // cleanly within the host's SIGTERM grace window and the interrupted job is requeued without leaking state.
    shutdownController.abort(new Error("sidecar_shutdown"));
    cleanupRuntimeResources();
    if (activeDrain) {
      let graceTimer = null;
      try {
        await Promise.race([
          activeDrain,
          new Promise((r) => {
            graceTimer = setTimeout(r, effectiveShutdownGraceMs);
          }),
        ]).catch(() => {});
      } finally {
        if (graceTimer) clearTimeout(graceTimer);
      }
    }
    safeRemoveOwnedHeartbeat(paths, process.pid);
    await logger.info("sidecar_stopped", { pid: process.pid }).catch(() => {});
  };

  if (installSignalHandlers) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  if (!lsReady) {
    safeRemoveOwnedHeartbeat(paths, process.pid);
    await logger.warn("sidecar_missing_ls_env", {
      pid: process.pid,
      hasLsAddress: Boolean(String(env.ANTIGRAVITY_LS_ADDRESS || "").trim()),
      hasCsrfToken: Boolean(String(env.ANTIGRAVITY_CSRF_TOKEN || "").trim()),
    });
    // Stay alive idly so Antigravity's `restart_policy: "always"` does not spin-loop.
    idleTimer = setInterval(() => {}, 60_000);
    return { stop, triggerDrain, ready: false, isDraining: () => draining };
  }

  mkdirSync(paths.jobsDir, { recursive: true, mode: 0o700 });
  await writeHeartbeat();
  await logger.info("sidecar_started", {
    pid: process.pid,
    version: String(version || ""),
    hasAppDataDir: Boolean(String(env.ANTIGRAVITY_APP_DATA_DIR || "").trim()),
  });

  const scheduleDrain = () => {
    void triggerDrain().catch((err) => {
      void logger.error("sidecar_drain_failed", err).catch(() => {});
    });
  };

  try {
    watcher = watch(paths.jobsDir, (_eventType, filename) => {
      if (stopped) return;
      if (!filename || JOB_FILE_RE.test(String(filename))) {
        scheduleDrain();
      }
    });
    watcher.on("error", () => {
      // Fallback polling timer continues handling jobs if fs.watch errors.
    });
  } catch {
    watcher = null;
  }

  if (heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      void writeHeartbeat().catch(() => {});
    }, heartbeatIntervalMs);
  }
  if (pollIntervalMs > 0) {
    pollTimer = setInterval(scheduleDrain, pollIntervalMs);
  }

  scheduleDrain();

  return { stop, triggerDrain, ready: true, isDraining: () => draining };
}
