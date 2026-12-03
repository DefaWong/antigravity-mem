import { existsSync, readFileSync } from "node:fs";

import { withLock } from "../lock.mjs";
import { atomicWriteJson, readJsonSync } from "../store.mjs";
import { classifyAgyError, isAgyCliAvailable, runViaAgyCli } from "./agy-cli.mjs";
import { isConversationApiAvailable, runViaConversationApi } from "./conversation-api.mjs";
import { isOpenAiCompatAvailable, runViaOpenAiCompat } from "./openai-compat.mjs";

const AUTH_OR_MODEL_COOLDOWN_MS = 30 * 60_000;
const TRANSIENT_FAILURE_COOLDOWN_MS = 15 * 60_000;
const TRANSIENT_FAILURE_THRESHOLD = 2;

export function readRunnerHealthSync(paths) {
  if (!paths?.runnerHealthFile || !existsSync(paths.runnerHealthFile)) return {};
  const data = readJsonSync(paths.runnerHealthFile, {});
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

export function getBackendCircuitState(paths, backend, now = Date.now()) {
  const health = readRunnerHealthSync(paths);
  const entry = health?.[backend];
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
 * Record headless runner success or failure so `backend: "auto"` automatically bypasses an
 * unauthenticated or repeatedly failing CLI and hands off cleanly to `desktop-inline`, then
 * self-heals once the cooldown expires or a run succeeds.
 */
export async function recordRunnerOutcome(paths, backend, { ok = true, error = "", now = Date.now() } = {}) {
  if (!paths?.runnerHealthFile || !backend) return { circuitOpened: false };
  try {
    const locked = await withLock(
      paths.locksDir,
      "runner-health",
      async () => {
        const health = readRunnerHealthSync(paths);
        if (ok) {
          if (!health[backend]) return { circuitOpened: false };
          const next = { ...health };
          delete next[backend];
          await atomicWriteJson(paths.runnerHealthFile, next, { dataDir: paths.dataDir });
          return { circuitOpened: false };
        }

        const prev = health[backend] && typeof health[backend] === "object" ? health[backend] : {};
        const consecutiveFailures = Number(prev.consecutiveFailures || 0) + 1;
        const classified = backend === "agy-cli" ? classifyAgyError(error) : { authFailure: false, modelFailure: false };
        let openUntil = Number(prev.openUntil || 0);
        if (classified.authFailure || classified.modelFailure) {
          openUntil = now + AUTH_OR_MODEL_COOLDOWN_MS;
        } else if (consecutiveFailures >= TRANSIENT_FAILURE_THRESHOLD) {
          openUntil = now + TRANSIENT_FAILURE_COOLDOWN_MS;
        }

        const next = {
          ...health,
          [backend]: {
            consecutiveFailures,
            lastFailedAt: now,
            lastError: String(error || "").slice(0, 240),
            authFailure: classified.authFailure,
            modelFailure: classified.modelFailure,
            openUntil,
          },
        };
        await atomicWriteJson(paths.runnerHealthFile, next, { dataDir: paths.dataDir });
        return {
          circuitOpened: openUntil > now,
          authFailure: classified.authFailure,
          modelFailure: classified.modelFailure,
        };
      },
      { waitMs: 3000 },
    );
    return locked.acquired ? locked.value : { circuitOpened: false };
  } catch {
    return { circuitOpened: false };
  }
}

export function detectRunners(config, env = process.env) {
  return {
    "conversation-api": isConversationApiAvailable(env),
    "agy-cli": isAgyCliAvailable(),
    "openai-compat": isOpenAiCompatAvailable(config),
  };
}

export function selectBackend(config, env = process.env, paths = null, now = Date.now()) {
  const requested = String(config?.backend || "auto").trim();
  const available = detectRunners(config, env);

  if (requested !== "auto") {
    return available[requested] ? requested : null;
  }

  for (const name of ["agy-cli", "conversation-api", "openai-compat"]) {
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
        // Skip internal_skipped events (which may come from headless `agy -p` subprocesses with CLI env)
        // so they never overwrite the host Desktop app's observed hook envCaps.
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
 * Determine the effective hook-time extraction mode by combining configured backends, runner
 * circuit-breaker health, and observed hook `envCaps` (both positive and negative LS evidence).
 */
export function resolveExtractionDiagnostics(config, paths, env = process.env, now = Date.now()) {
  const lastHookEnvCaps = readLastObservedHookEnvCapsSync(paths?.logFile);
  const shellRunners = detectRunners(config, env);
  const shellBackend = selectBackend(config, env, paths, now);
  const agyCircuit = paths ? getBackendCircuitState(paths, "agy-cli", now) : { open: false };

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

  let extractionMode = "manual-only";
  if (hookHeadlessBackend) {
    extractionMode = `headless:${hookHeadlessBackend}`;
  } else if (config?.stopFallback && config.stopFallback !== "off") {
    extractionMode = `desktop-subagent:${config.stopFallback}`;
  } else if (config?.inlineSync?.enabled !== false) {
    extractionMode = "desktop-inline";
  } else if (config?.pendingHintOnSessionStart !== false) {
    extractionMode = "session-start-hint";
  }

  const requestedBackend = String(config?.backend || "auto").trim();
  const agyBypassed = Boolean(agyCircuit?.open && requestedBackend === "auto" && hookHeadlessBackend !== "agy-cli");

  return {
    extractionMode,
    hookHeadlessBackend,
    shellBackend,
    shellRunners,
    agyCircuit,
    agyBypassed,
    lastHookEnvCaps,
  };
}

export async function runExtractionModel({
  prompt,
  model,
  config,
  paths,
  sourceTranscriptPath = "",
  env = process.env,
  logger = null,
}) {
  const backend = selectBackend(config, env, paths);
  if (!backend) {
    throw new Error(
      "No extraction backend available (checked agy-cli, conversation-api, openai-compat). Run `cli.mjs doctor`.",
    );
  }

  logger?.debug?.("runner_selected", { backend, model });

  try {
    let output;
    if (backend === "conversation-api") {
      output = await runViaConversationApi({ prompt, model, config, paths, sourceTranscriptPath, env, logger });
    } else if (backend === "agy-cli") {
      output = await runViaAgyCli({ prompt, model, config, env, logger });
    } else if (backend === "openai-compat") {
      output = await runViaOpenAiCompat({ prompt, config });
    } else {
      throw new Error(`Unsupported backend: ${backend}`);
    }
    // Caller records `ok: true` ONLY after validating the returned patch JSON so schema-invalid outputs
    // cannot reset the circuit breaker.
    return { backend, output };
  } catch (err) {
    const outcome = await recordRunnerOutcome(paths, backend, { ok: false, error: err?.message || String(err) });
    if (err && typeof err === "object") {
      err.backend = backend;
      err.circuitOpened = Boolean(outcome.circuitOpened);
    }
    throw err;
  }
}
