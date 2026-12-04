import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { DEFAULT_RECALL_CONFIG } from "./recall.mjs";

export const DEFAULT_CONFIG = {
  enabled: true,
  // "auto" prefers conversation-api (when LS env is present, e.g. inside the Sidecar) -> sidecar (the
  // built-in Antigravity Desktop App Sidecar worker). When neither is available (e.g. CLI/IDE or while
  // the circuit breaker is open), Stop quietly queues redacted turns into `.state/pending/` with zero
  // chat interruption; they are digested automatically when the Sidecar runs next, or via `/memory-sync`.
  backend: "auto",
  // AGY model alias for ConversationService extraction ("flash" | "flash_lite" | "pro")
  extractModel: "flash",
  // AGY model alias for Auto Dream consolidation
  dreamModel: "flash",
  // Allow SessionStart hook to attach a non-intrusive Auto Dream Ready note when no headless backend is active
  dreamHintOnSessionStart: true,
  // Automatic pending-queue hygiene (prune batches older than N days or exceeding max count)
  pendingMaxAgeDays: 14,
  pendingMaxBatches: 30,
  // Trigger background extraction every N accumulated user turns (explicit remember keywords bypass this)
  batchTurns: 4,
  // Also trigger extraction on a single turn when >= N transcript steps ran (deep debugging / infra work)
  deepWorkSteps: 10,
  // Sweep leftover pending turns from idle same-project conversations older than N minutes
  staleCursorMinutes: 15,
  // Include a condensed digest of the assistant's tool activity (commands, exit codes, short output, file paths)
  // in extraction input, so infra/commands/pitfalls that only appear in tool calls can be remembered
  extractToolActivity: true,
  // Minimum combined turn chars before batch/deep-work extraction triggers
  minChars: 120,
  // Flush leftover pending turns older than this many minutes on next Stop
  idleFlushMinutes: 30,
  // Auto Dream consolidation gates (mirrors Claude Code Auto Dream)
  dreamEnabled: true,
  dreamMinHours: 24,
  dreamMinSessions: 5,
  dreamMinLinesOrTopics: { lines: 80, topics: 2 },
  // Optional one-time notice on the next user turn when silent background extraction / Auto Dream saves
  // memory files (disabled by default for 100% silent background runs; set true to opt in).
  notifyBackgroundSaves: false,
  // Per-turn relevant topic recall injected at PreInvocation (mirrors Claude Code's relevant_memories)
  recall: { ...DEFAULT_RECALL_CONFIG },
  // Injection budgets (mirrors Claude Code's 200-line / ~20KB MEMORY.md cap)
  inject: {
    memoryMaxLines: 200,
    memoryMaxChars: 20000,
    userMaxLines: 120,
    userMaxChars: 12000,
  },
  // Runner timeouts (ms)
  runnerTimeoutMs: 90_000,
  pollIntervalMs: 600,
  // Set true to keep internal ConversationService worker conversations archived instead of deleting
  keepInternalConversations: false,
  // Optional debug logging
  debug: false,
  // Workspace path prefixes to ignore completely
  excludePaths: [],
};

export function resolveDataDir(env = process.env) {
  const override = String(env.ANTIGRAVITY_MEM_DATA_DIR || "").trim();
  if (override) return resolve(override.replace(/^~(?=[/\\]|$)/, homedir()));
  return join(homedir(), ".antigravity-mem");
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepMerge(base, override) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (value === undefined) continue;
    if (isPlainObject(base[key]) && isPlainObject(value)) {
      result[key] = deepMerge(base[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

export function getPaths(dataDir = resolveDataDir()) {
  const stateDir = join(dataDir, ".state");
  return {
    dataDir,
    configFile: join(dataDir, "config.json"),
    userFile: join(dataDir, "USER.md"),
    legacyUserFile: join(dataDir, "user.md"),
    projectsDir: join(dataDir, "projects"),
    stateDir,
    cursorsDir: join(stateDir, "cursors"),
    pendingDir: join(stateDir, "pending"),
    jobsDir: join(stateDir, "jobs"),
    detachedJobsDir: join(stateDir, "detached-jobs"),
    locksDir: join(stateDir, "locks"),
    snapshotsDir: join(stateDir, "snapshots"),
    noticesDir: join(stateDir, "notices"),
    logsDir: join(stateDir, "logs"),
    logFile: join(stateDir, "logs", "antigravity-mem.jsonl"),
    internalSessionsFile: join(stateDir, "internal-sessions.json"),
    runnerHealthFile: join(stateDir, "runner-health.json"),
    sidecarStateFile: join(stateDir, "sidecar.json"),
  };
}

export function loadConfig(env = process.env) {
  const dataDir = resolveDataDir(env);
  const paths = getPaths(dataDir);
  let userConfig = {};
  if (existsSync(paths.configFile)) {
    try {
      const parsed = JSON.parse(readFileSync(paths.configFile, "utf8"));
      if (isPlainObject(parsed)) userConfig = parsed;
    } catch {
      // Malformed config must never crash hooks; fall back to defaults.
    }
  }
  const merged = deepMerge(DEFAULT_CONFIG, userConfig);
  if (env.ANTIGRAVITY_MEM_BACKEND) merged.backend = env.ANTIGRAVITY_MEM_BACKEND;
  if (env.ANTIGRAVITY_MEM_MODEL) merged.extractModel = env.ANTIGRAVITY_MEM_MODEL;
  if (env.ANTIGRAVITY_MEM_DEBUG === "1") merged.debug = true;
  return { config: merged, paths };
}
