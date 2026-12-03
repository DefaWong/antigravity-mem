import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { DEFAULT_RECALL_CONFIG } from "./recall.mjs";

const VALID_STOP_FALLBACK = new Set(["off", "explicit", "smart", "always"]);

/** Normalize `stopFallback` setting, preserving backward compatibility with legacy boolean values. */
export function normalizeStopFallback(value) {
  if (value === true) return "always";
  if (value === false) return "off";
  const str = String(value || "").trim().toLowerCase();
  if (VALID_STOP_FALLBACK.has(str)) return str;
  return "off";
}

export const DEFAULT_CONFIG = {
  enabled: true,
  // "auto" prefers agy-cli (if installed) -> conversation-api (if LS env present) -> openai-compat (if configured).
  // In Antigravity Desktop App hooks (zero external API keys, no agy CLI), default mode is zero-interruption
  // `desktop-inline` (`stopFallback: "off"` + `inlineSync.enabled: true`): Stop never forces continuation turns
  // or spawns noisy subagents; instead PreInvocation nudges deep turns in-turn and silently folds missed pending
  // batches into the next user turn. Set `stopFallback` to "explicit" | "smart" | "always" to opt back into
  // post-turn Flash subagent extraction.
  backend: "auto",
  // AGY model alias for ConversationService & optional subagent fallback ("flash" | "flash_lite" | "pro")
  extractModel: "flash",
  // AGY model alias for Auto Dream consolidation
  dreamModel: "flash",
  // Optional explicit model ID for `agy` CLI (`agy models`). Empty uses the CLI's configured default model
  // because `agy --model` rejects Desktop tier aliases such as "flash" or "pro".
  agyModel: "",
  // Reasoning effort passed to `agy -p --effort` ("low" | "medium" | "high", or "" to omit)
  agyEffort: "low",
  // Graded Desktop Stop fallback:
  // - "off" (default, or false): queue pending silently, never force Stop continuation or spawn subagents
  // - "explicit": trigger Stop subagent only on explicit remember intent ("记住", "remember this", etc.)
  // - "smart": immediate on explicit remember; cooldown-gated on high-value milestones
  // - "always" (or true): trigger whenever extraction gate fires
  stopFallback: "off",
  // Zero-interruption native Desktop inline mode (active when no headless runner is available):
  inlineSync: {
    enabled: true,
    // Inject a one-time tiny reminder mid-turn when invocationNum >= N and no direct memory_write happened yet
    nudgeMinInvocations: 8,
    // Cap inline pending batches and total digest chars folded into a single user turn
    maxBatchesPerTurn: 3,
    maxChars: 3600,
    // Minimum minutes between inline pending digests across different batches (0 = immediate on next user turn)
    cooldownMinutes: 0,
    // Minimum minutes before re-injecting the exact same un-cleared batch (prevents back-to-back spam)
    retryCooldownMinutes: 10,
  },
  // Minimum minutes between two Stop continuation fallbacks in the same conversation ("smart" mode)
  stopFallbackCooldownMinutes: 20,
  // Higher step/turn thresholds used by "smart" Stop fallback to avoid interrupting routine turns
  smartDeepWorkSteps: 18,
  smartBatchTurns: 6,
  // Allow SessionStart hook to attach an Auto Dream reminder when thresholds are met
  dreamHintOnSessionStart: true,
  // Allow SessionStart hook to surface a non-blocking Pending Sync hint when unextracted batches accumulate
  pendingHintOnSessionStart: true,
  pendingHintMinBatches: 3,
  pendingHintMinTurns: 12,
  pendingHintMaxAgeHours: 24,
  pendingHintCooldownHours: 4,
  // Automatic pending-queue hygiene (prune batches older than N days or exceeding max count)
  pendingMaxAgeDays: 14,
  pendingMaxBatches: 30,
  // Trigger extraction fallback every N accumulated user turns (explicit remember keywords bypass this)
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
  // Tell the agent (once, on the next user turn) what silent background extraction / Auto Dream saved,
  // so it can pass a one-line heads-up to the user (mirrors Claude Code's "memories saved" notice)
  notifyBackgroundSaves: true,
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
  // Optional fallback OpenAI-compatible / Ollama endpoint (disabled by default — zero API key required)
  openaiCompat: {
    baseUrl: "",
    apiKey: "",
    model: "",
  },
  // Set true to keep internal ConversationService worker conversations archived instead of deleting
  keepInternalConversations: false,
  // Optional debug logging
  debug: false,
  // Workspace path prefixes to ignore completely
  excludePaths: [],
};

export function resolveDataDir(env = process.env) {
  const override = String(env.ANTIGRAVITY_MEM_DATA_DIR || "").trim();
  if (override) return resolve(override.replace(/^~(?=\/|$)/, homedir()));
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
    locksDir: join(stateDir, "locks"),
    snapshotsDir: join(stateDir, "snapshots"),
    noticesDir: join(stateDir, "notices"),
    logsDir: join(stateDir, "logs"),
    logFile: join(stateDir, "logs", "antigravity-mem.jsonl"),
    internalSessionsFile: join(stateDir, "internal-sessions.json"),
    runnerHealthFile: join(stateDir, "runner-health.json"),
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
  merged.stopFallback = normalizeStopFallback(merged.stopFallback);
  // Preserve explicit v0.4.0 manual-only choice (`stopFallback: "off"/false` + `pendingHintOnSessionStart: false`)
  // on upgrade when the user has not explicitly configured `inlineSync.enabled`.
  const hasExplicitStopOff =
    Object.prototype.hasOwnProperty.call(userConfig, "stopFallback") &&
    normalizeStopFallback(userConfig.stopFallback) === "off";
  const hasExplicitHintOff = userConfig.pendingHintOnSessionStart === false;
  const hasExplicitInlineSetting =
    isPlainObject(userConfig.inlineSync) &&
    Object.prototype.hasOwnProperty.call(userConfig.inlineSync, "enabled");
  if (hasExplicitStopOff && hasExplicitHintOff && !hasExplicitInlineSetting) {
    merged.inlineSync.enabled = false;
  }
  if (env.ANTIGRAVITY_MEM_BACKEND) merged.backend = env.ANTIGRAVITY_MEM_BACKEND;
  if (env.ANTIGRAVITY_MEM_MODEL) merged.extractModel = env.ANTIGRAVITY_MEM_MODEL;
  if (env.ANTIGRAVITY_MEM_AGY_MODEL) merged.agyModel = env.ANTIGRAVITY_MEM_AGY_MODEL;
  if (env.ANTIGRAVITY_MEM_DEBUG === "1") merged.debug = true;
  if (env.ANTIGRAVITY_MEM_OPENAI_BASE_URL) {
    merged.openaiCompat.baseUrl = env.ANTIGRAVITY_MEM_OPENAI_BASE_URL;
  }
  if (env.ANTIGRAVITY_MEM_OPENAI_API_KEY) {
    merged.openaiCompat.apiKey = env.ANTIGRAVITY_MEM_OPENAI_API_KEY;
  }
  if (env.ANTIGRAVITY_MEM_OPENAI_MODEL) {
    merged.openaiCompat.model = env.ANTIGRAVITY_MEM_OPENAI_MODEL;
  }
  return { config: merged, paths };
}
