import { existsSync, readFileSync } from "node:fs";

import { withLock } from "../lock.mjs";
import { isSidecarAvailable, readSidecarStateSync } from "../sidecar-state.mjs";
import { atomicWriteJson, readJsonSync } from "../store.mjs";
import {
  classifyConversationApiError,
  isConversationApiAvailable,
  runViaConversationApi,
} from "./conversation-api.mjs";

const AUTH_OR_MODEL_COOLDOWN_MS = 30 * 60_000;
const TRANSIENT_FAILURE_COOLDOWN_MS = 15 * 60_000;
const TRANSIENT_FAILURE_THRESHOLD = 2;
export const SELF_HEAL_COOLDOWN_MS = 30 * 60_000;
const REMOVED_BACKENDS = new Set(["agy-cli", "openai-compat"]);

export function readRunnerHealthSync(paths) {
  if (!paths?.runnerHealthFile || !existsSync(paths.runnerHealthFile)) return {};
  const data = readJsonSync(paths.runnerHealthFile, {});
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

export function getBackendCircuitState(paths, backend = "conversation-api", now = Date.now()) {
  const key = backend === "sidecar" ? "conversation-api" : backend;
  const health = readRunnerHealthSync(paths);
  const entry = health?.[key];
  if (!entry || typeof entry !== "object") {
    return { open: false, reason: "", openUntil: 0, consecutiveFailures: 0 };
  }
  const openUntil = Number(entry.openUntil || 0);
  const open = openUntil > now;
  return {
    open,
    reason: String(entry.lastError || ""),
    authFailure: Boolean(entry.authFailure),
    modelFailure: Boolean(entry.modelFailure),
    openUntil,
    consecutiveFailures: Number(entry.consecutiveFailures || 0),
    remainingMs: open ? Math.max(0, openUntil - now) : 0,
  };
}

/**
 * Record headless runner success or failure so `backend: "auto"` automatically pauses
 * background calls during a ConversationService outage (queueing turns quietly into `.state/pending/`),
 * then self-heals once the cooldown expires or a run succeeds.
 */
export async function recordRunnerOutcome(paths, backend, { ok = true, error = "", now = Date.now() } = {}) {
  const key = backend === "sidecar" ? "conversation-api" : backend;
  if (!paths?.runnerHealthFile || !key) return { circuitOpened: false };
  try {
    const locked = await withLock(
      paths.locksDir,
      "runner-health",
      async () => {
        const health = readRunnerHealthSync(paths);
        if (ok) {
          if (!health[key] && !(key === "conversation-api" && health["sidecar-self-heal"])) {
            return { circuitOpened: false };
          }
          const next = { ...health };
          delete next[key];
          if (key === "conversation-api") {
            delete next["sidecar-self-heal"];
          }
          await atomicWriteJson(paths.runnerHealthFile, next, { dataDir: paths.dataDir });
          return { circuitOpened: false };
        }

        const prev = health[key] && typeof health[key] === "object" ? health[key] : {};
        const consecutiveFailures = Number(prev.consecutiveFailures || 0) + 1;
        const classified =
          key === "conversation-api"
            ? classifyConversationApiError(error)
            : { authFailure: false, modelFailure: false, connectionFailure: false };
        let openUntil = Number(prev.openUntil || 0);
        if (classified.authFailure || classified.modelFailure) {
          openUntil = now + AUTH_OR_MODEL_COOLDOWN_MS;
        } else if (consecutiveFailures >= TRANSIENT_FAILURE_THRESHOLD) {
          openUntil = now + TRANSIENT_FAILURE_COOLDOWN_MS;
        }

        const next = {
          ...health,
          [key]: {
            consecutiveFailures,
            lastFailedAt: now,
            lastError: String(error || "").slice(0, 240),
            authFailure: classified.authFailure,
            modelFailure: classified.modelFailure,
            connectionFailure: classified.connectionFailure,
            openUntil,
          },
        };
        await atomicWriteJson(paths.runnerHealthFile, next, { dataDir: paths.dataDir });
        return {
          circuitOpened: openUntil > now,
          authFailure: classified.authFailure,
          modelFailure: classified.modelFailure,
          connectionFailure: classified.connectionFailure,
        };
      },
      { waitMs: 3000 },
    );
    return locked.acquired ? locked.value : { circuitOpened: false };
  } catch {
    return { circuitOpened: false };
  }
}

/**
 * Consume the persisted cross-restart Sidecar self-heal budget (at most once per `cooldownMs` until
 * a real ConversationService call succeeds). When allowed, clears the open `conversation-api` circuit
 * so the respawned Sidecar gets one clean probe with fresh LS credentials; when already spent, leaves
 * the open circuit untouched so persistent non-recoverable errors (e.g. HTTP 403 permission denied)
 * surface cleanly in `status` instead of restarting on every turn.
 */
export async function consumeSelfHealBudget(
  paths,
  { reason = "", cooldownMs = SELF_HEAL_COOLDOWN_MS, now = Date.now() } = {},
) {
  if (!paths?.runnerHealthFile) return { allowed: false, remainingMs: cooldownMs };
  try {
    const locked = await withLock(
      paths.locksDir,
      "runner-health",
      async () => {
        const health = readRunnerHealthSync(paths);
        const prev = health["sidecar-self-heal"] && typeof health["sidecar-self-heal"] === "object"
          ? health["sidecar-self-heal"]
          : {};
        const lastAttemptAt = Number(prev.lastAttemptAt || 0);
        if (lastAttemptAt > 0 && now - lastAttemptAt < cooldownMs) {
          return {
            allowed: false,
            remainingMs: Math.max(0, cooldownMs - (now - lastAttemptAt)),
            attempts: Number(prev.attempts || 0),
          };
        }
        const attempts = Number(prev.attempts || 0) + 1;
        const next = { ...health };
        delete next["conversation-api"];
        next["sidecar-self-heal"] = {
          lastAttemptAt: now,
          attempts,
          reason: String(reason || ""),
        };
        await atomicWriteJson(paths.runnerHealthFile, next, { dataDir: paths.dataDir });
        return { allowed: true, attempts, remainingMs: 0 };
      },
      { waitMs: 3000 },
    );
    return locked.acquired ? locked.value : { allowed: false, remainingMs: cooldownMs };
  } catch {
    return { allowed: false, remainingMs: cooldownMs };
  }
}

export function detectRunners(_config, env = process.env, paths = null, now = Date.now()) {
  return {
    sidecar: paths ? isSidecarAvailable(paths, now) : false,
    "conversation-api": isConversationApiAvailable(env),
  };
}

export function selectBackend(config, env = process.env, paths = null, now = Date.now()) {
  const rawRequested = String(config?.backend || "auto").trim();
  const requested = REMOVED_BACKENDS.has(rawRequested) ? "auto" : rawRequested;
  const available = detectRunners(config, env, paths, now);

  if (requested !== "auto") {
    if (requested === "sidecar" || requested === "conversation-api") {
      if (available["conversation-api"]) return "conversation-api";
      if (available.sidecar) return "sidecar";
    }
    return null;
  }

  for (const name of ["conversation-api", "sidecar"]) {
    if (!available[name]) continue;
    if (paths && getBackendCircuitState(paths, name, now).open) continue;
    return name;
  }
  return null;
}

/** Read the most recently logged hook `envCaps` entry from `antigravity-mem.jsonl`, or null. */
export function readLastObservedHookEnvCapsSync(logFile) {
  if (!logFile || !existsSync(logFile)) return null;
  try {
    const lines = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const entry = JSON.parse(lines[i]);
        if (entry?.event === "internal_skipped") continue;
        if (entry?.details?.envCaps) {
          return { ts: entry.ts, component: entry.component, ...entry.details.envCaps };
        }
      } catch {
        // ignore malformed log line
      }
    }
  } catch {
    // ignore unreadable log
  }
  return null;
}

/**
 * Determine the effective hook-time extraction mode by combining configured backend, Sidecar
 * liveness, runner circuit-breaker health, and observed hook `envCaps`.
 */
export function resolveExtractionDiagnostics(config, paths, env = process.env, now = Date.now()) {
  const lastHookEnvCaps = readLastObservedHookEnvCapsSync(paths?.logFile);
  const sidecarState = paths ? readSidecarStateSync(paths, now) : { alive: false, ready: false, pid: 0 };
  const shellRunners = detectRunners(config, env, paths, now);
  const shellBackend = selectBackend(config, env, paths, now);
  const runnerCircuit = paths ? getBackendCircuitState(paths, "conversation-api", now) : { open: false };

  const hookEnv = { ...env };
  if (lastHookEnvCaps) {
    if (lastHookEnvCaps.hasLsAddress && lastHookEnvCaps.hasCsrfToken) {
      hookEnv.ANTIGRAVITY_LS_ADDRESS = hookEnv.ANTIGRAVITY_LS_ADDRESS || "hook-observed";
      hookEnv.ANTIGRAVITY_CSRF_TOKEN = hookEnv.ANTIGRAVITY_CSRF_TOKEN || "hook-observed";
    } else {
      delete hookEnv.ANTIGRAVITY_LS_ADDRESS;
      delete hookEnv.ANTIGRAVITY_CSRF_TOKEN;
    }
  }
  const hookHeadlessBackend = selectBackend(config, hookEnv, paths, now);

  const extractionMode = hookHeadlessBackend ? `headless:${hookHeadlessBackend}` : "pending-queue";

  const requestedBackend = String(config?.backend || "auto").trim();
  const legacyRemovedBackend = REMOVED_BACKENDS.has(requestedBackend) ? requestedBackend : "";
  const effectiveBackend = legacyRemovedBackend ? "auto" : requestedBackend;
  const sidecarBypassed = Boolean(
    runnerCircuit?.open &&
      effectiveBackend === "auto" &&
      (sidecarState.alive || Boolean(lastHookEnvCaps?.hasLsAddress && lastHookEnvCaps?.hasCsrfToken)) &&
      !hookHeadlessBackend,
  );

  return {
    extractionMode,
    hookHeadlessBackend,
    shellBackend,
    shellRunners,
    sidecarState,
    runnerCircuit,
    sidecarBypassed,
    legacyRemovedBackend,
    lastHookEnvCaps,
  };
}

export function isAbortError(_err, signal = null) {
  return Boolean(signal?.aborted);
}

export async function runExtractionModel({
  prompt,
  model,
  config,
  paths,
  sourceTranscriptPath = "",
  env = process.env,
  logger = null,
  signal = null,
}) {
  const backend = selectBackend(config, env, paths);
  if (!backend) {
    throw new Error(
      "No extraction backend available (requires built-in Sidecar or ConversationService env). Run `cli.mjs doctor`.",
    );
  }
  if (backend === "sidecar") {
    throw new Error(
      "Sidecar backend executes asynchronously via the job queue (ANTIGRAVITY_LS_ADDRESS/CSRF_TOKEN are only present inside the Sidecar process).",
    );
  }

  logger?.debug?.("runner_selected", { backend, model });

  try {
    const output = await runViaConversationApi({
      prompt,
      model,
      config,
      paths,
      sourceTranscriptPath,
      env,
      logger,
      signal,
    });
    // Caller records `ok: true` ONLY after validating the returned patch JSON so schema-invalid outputs
    // cannot reset the circuit breaker.
    return { backend, output };
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    const outcome = await recordRunnerOutcome(paths, backend, { ok: false, error: err?.message || String(err) });
    if (err && typeof err === "object") {
      err.backend = backend;
      err.circuitOpened = Boolean(outcome.circuitOpened);
      err.authFailure = Boolean(outcome.authFailure);
      err.modelFailure = Boolean(outcome.modelFailure);
      err.connectionFailure = Boolean(outcome.connectionFailure);
    }
    throw err;
  }
}
