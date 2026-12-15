#!/usr/bin/env node
/**
 * Zero-dependency JSON-RPC 2.0 Stdio MCP Server for antigravity-mem.
 * Scoped strictly to ~/.antigravity-mem/ (or $ANTIGRAVITY_MEM_DATA_DIR).
 *
 * stdout is reserved strictly for newline-delimited JSON-RPC messages.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { loadConfig } from "./config.mjs";
import { withLock } from "./lock.mjs";
import { createLogger } from "./logger.mjs";
import { USER_SCOPE_KEY, isExcludedWorkspace, resolveProject } from "./project.mjs";
import { searchMemories } from "./recall.mjs";
import { redactSecrets } from "./redact.mjs";
import { resolveExtractionDiagnostics } from "./runner/index.mjs";
import { isEntrypoint } from "./runtime.mjs";
import {
  appendToMemoryBody,
  assertWithinDataDir,
  atomicWriteText,
  clearPendingForAgent,
  composeTopicContent,
  createDreamSnapshot,
  getProjectPaths,
  isDreamDueSync,
  listPendingBatchesSync,
  markDreamCompleted,
  migrateLegacyUserFile,
  readMemorySnapshot,
  readPendingExtractSync,
  rebuildTopicIndex,
  recordMcpWriteActivity,
  resolvePendingClearArg,
  resolveUserFileForReadSync,
  sanitizeTopicFilename,
} from "./store.mjs";

const SERVER_INFO = { name: "antigravity-mem", version: "0.5.1" };
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);

export const TOOL_DEFINITIONS = [
  {
    name: "memory_status",
    description:
      "Inspect complete antigravity-mem health and status in one call: data directory, active config, project memory file paths, line counts, available topic files, pending extraction turns, Auto Dream readiness, and recent hook/MCP log events. Use this instead of running CLI commands or reading plugin source files.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description:
            "Workspace directory path of the current project (omit in projectless sessions to inspect global user memory and plugin health).",
        },
        includeRecentLogs: {
          type: "boolean",
          description: "Include the last 10 hook/MCP diagnostic events (default true).",
        },
      },
    },
  },
  {
    name: "memory_read",
    description:
      "Read stored Markdown memory safely from ~/.antigravity-mem/. Use scope='user' for cross-project preferences, scope='project' for MEMORY.md, scope='topic' with topic='<name>.md' for a detailed topic note, or scope='pending' to inspect queued conversation turns waiting for extraction.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["user", "project", "topic", "pending"],
          description: "Which memory target to read.",
        },
        topic: {
          type: "string",
          description: "Topic filename (required when scope='topic', e.g. 'debugging.md').",
        },
        batchId: {
          type: "string",
          description: "Optional pending batchId when scope='pending' to read one specific queued batch.",
        },
        cwd: {
          type: "string",
          description:
            "Workspace directory path of the current project (required for scope='project'|'topic'; omit in projectless sessions for scope='user'|'pending').",
        },
      },
      required: ["scope"],
    },
  },
  {
    name: "memory_search",
    description:
      "Search across stored Markdown memory (USER.md, project MEMORY.md, and topics/*.md) by keyword or phrase. Returns matching snippets with file paths and line numbers.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords or phrase to search for.",
        },
        cwd: {
          type: "string",
          description:
            "Workspace directory path of the current project (omit in projectless sessions to search USER.md, or set includeAllProjects=true).",
        },
        includeAllProjects: {
          type: "boolean",
          description: "If true, search across all stored projects in addition to the current project.",
        },
        limit: {
          type: "integer",
          description: "Maximum number of matching snippets to return (default 15, max 50).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_write",
    description:
      "Atomically write or append durable Markdown memory under ~/.antigravity-mem/ with automatic secret redaction. Prefer scope='topic': one focused subject per topic file plus a one-line `description` written in the user's primary language while preserving key English commands/identifiers for bilingual recall; the `## Topic Index` in MEMORY.md is regenerated from those descriptions automatically, so never edit it by hand. Use mode='append' to add to an existing file (and pass an updated `description` if the topic's coverage expands), and mode='write' only for a new file or a deliberate full replacement (preserve still-valid facts!). Set clearPending=true (with batchId when available) after finishing a background extraction.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["user", "project", "topic"],
          description: "'topic' writes topics/<topic> (default home for new knowledge), 'project' writes MEMORY.md (only short always-relevant facts; keep under 180 lines), 'user' writes cross-project USER.md.",
        },
        content: {
          type: "string",
          description: "Clean Markdown content to save (no secrets or credentials). Match the user's primary language for headings/summaries while keeping exact English commands, flags, paths, and identifiers.",
        },
        topic: {
          type: "string",
          description: "Topic filename when scope='topic' (lowercase kebab-case, one subject per file, e.g. 'pnpm-version-mismatch.md').",
        },
        description: {
          type: "string",
          description: "scope='topic' only: one line saying what this topic covers (shown in the Topic Index and used for automatic recall). Match the user's language and include key English terms/commands; always provide it when creating a topic or expanding an existing topic's scope.",
        },
        mode: {
          type: "string",
          enum: ["write", "append"],
          description: "'write' replaces the file; 'append' appends to the end. Defaults to 'write'.",
        },
        cwd: {
          type: "string",
          description:
            "Workspace directory path of the current project (required for scope='project'|'topic'; omit in projectless sessions for scope='user').",
        },
        clearPending: {
          type: "boolean",
          description:
            "If true, clear the pending batches named by batchId/batchIds after saving (requires explicit batchId/batchIds so uninspected batches are never dropped).",
        },
        batchId: {
          type: "string",
          description: "Optional pending batchId to clear when clearPending=true so newer batches remain intact.",
        },
        batchIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of pending batchIds to clear when clearPending=true so unmentioned batches remain intact.",
        },
        conversationId: {
          type: "string",
          description: "Optional conversationId to count toward Auto Dream consolidation.",
        },
      },
      required: ["scope", "content"],
    },
  },
  {
    name: "memory_delete",
    description:
      "Delete a topic file, clear pending turns, or remove lines matching a substring from USER.md / MEMORY.md / a topic file when the user asks to forget something.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["user", "project", "topic", "pending"],
          description:
            "Target to delete from ('topic' with no matchText deletes the whole topic file; 'pending' clears the batches named by batchId/batchIds, or all batches when all=true).",
        },
        topic: {
          type: "string",
          description: "Topic filename when scope='topic'.",
        },
        matchText: {
          type: "string",
          description: "Optional case-insensitive substring; removes matching lines instead of deleting the whole file.",
        },
        batchId: {
          type: "string",
          description: "Optional pending batchId when scope='pending' to clear only that batch.",
        },
        batchIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of pending batchIds when scope='pending' to clear only those batches.",
        },
        all: {
          type: "boolean",
          description:
            "scope='pending' only: discard EVERY queued batch, including ones nobody has processed. Use only when the user explicitly asks to drop the whole queue.",
        },
        cwd: {
          type: "string",
          description:
            "Workspace directory path of the current project (required for scope='project'|'topic'; omit in projectless sessions for scope='user'|'pending').",
        },
      },
      required: ["scope"],
    },
  },
  {
    name: "memory_dream_snapshot",
    description:
      "Manage Auto Dream consolidation lifecycle: call with complete=false (default) BEFORE consolidating to create a rollback backup snapshot under .state/snapshots/, and call with complete=true AFTER consolidating to reset the Dream session counter and timestamp.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Workspace directory path of the current project (required).",
        },
        complete: {
          type: "boolean",
          description: "Set true after Auto Dream finishes to mark completion and reset counters.",
        },
      },
    },
  },
];

function requireProject(project, actionLabel) {
  if (project) return project;
  throw new Error(
    `${actionLabel} requires a workspace \`cwd\` (no active project workspace; omit \`cwd\` only for global \`scope="user"\` operations).`,
  );
}

export async function executeTool(name, args = {}, { env = process.env } = {}) {
  const { config, paths } = loadConfig(env);
  const logger = createLogger(paths.logFile, "mcp", { debug: config.debug });
  const project = resolveProject(args?.cwd, [], { projectsDir: paths.projectsDir });
  const proj = project ? getProjectPaths(paths, project.key) : null;
  const scopeKey = project?.key || USER_SCOPE_KEY;
  const projectKeyForLog = project ? project.key : null;
  const excluded = isExcludedWorkspace(project, config.excludePaths, { cwd: args?.cwd });

  if (name === "memory_status") {
    const snapshot = await readMemorySnapshot(paths, project);
    const batches = listPendingBatchesSync(paths, scopeKey);
    const pendingTurnsCount = batches.reduce((sum, b) => sum + (Array.isArray(b.turns) ? b.turns.length : 0), 0);
    const dreamDue = project ? isDreamDueSync(paths, project, config) : false;
    const includeRecentLogs = args?.includeRecentLogs !== false;
    let recentEvents = [];
    if (includeRecentLogs && existsSync(paths.logFile)) {
      const rawLog = await readFile(paths.logFile, "utf8").catch(() => "");
      recentEvents = rawLog
        .trim()
        .split("\n")
        .filter(Boolean)
        .slice(-10)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return { raw: line };
          }
        });
    }
    const diag = resolveExtractionDiagnostics(config, paths, env);
    const { extractionMode } = diag;
    const warnings = [];
    if (!diag.hookHeadlessBackend && batches.length > 0) {
      warnings.push(
        `Pending backlog: ${batches.length} batch(es) (${pendingTurnsCount} turns) waiting with no active Sidecar backend. Run /memory-sync to drain them before automatic pruning.`,
      );
    } else if (batches.length >= 10) {
      warnings.push(
        `Large pending backlog: ${batches.length} batch(es) (${pendingTurnsCount} turns) waiting. Run /memory-sync to drain them.`,
      );
    }
    if (diag.legacyRemovedBackend) {
      warnings.push(
        `Configured backend "${diag.legacyRemovedBackend}" was removed in v0.5.0; remove "backend" (or set "auto") to use the built-in Sidecar worker.`,
      );
    }
    if (diag.sidecarBypassed) {
      const minsLeft = Math.max(1, Math.ceil(diag.runnerCircuit.remainingMs / 60_000));
      warnings.push(
        `Sidecar ConversationService temporarily bypassed (${minsLeft}m cooldown) and fell back to ${extractionMode}: ${diag.runnerCircuit.reason || "runner failure"}`,
      );
    } else if (diag.runnerCircuit?.open) {
      const minsLeft = Math.max(1, Math.ceil(diag.runnerCircuit.remainingMs / 60_000));
      const isAuto = config.backend === "auto" || Boolean(diag.legacyRemovedBackend);
      warnings.push(
        isAuto
          ? `ConversationService circuit breaker is open (${minsLeft}m cooldown): ${diag.runnerCircuit.reason || "runner failure"}`
          : `ConversationService recorded a recent failure (not bypassed because backend is explicitly "${config.backend}"): ${diag.runnerCircuit.reason || "runner failure"}`,
      );
    }
    return {
      version: SERVER_INFO.version,
      healthy: true,
      extractionMode,
      hookHeadlessBackend: diag.hookHeadlessBackend,
      sidecar: {
        alive: diag.sidecarState.alive,
        pid: diag.sidecarState.pid || null,
        startedAt: diag.sidecarState.startedAt ? new Date(diag.sidecarState.startedAt).toISOString() : null,
        updatedAt: diag.sidecarState.updatedAt ? new Date(diag.sidecarState.updatedAt).toISOString() : null,
        version: diag.sidecarState.version || null,
      },
      ...(diag.runnerCircuit?.open
        ? { runnerCircuit: diag.runnerCircuit, sidecarBypassed: diag.sidecarBypassed }
        : {}),
      warnings,
      dataDir: paths.dataDir,
      configFileExists: existsSync(paths.configFile),
      settings: {
        enabled: config.enabled,
        backend: config.backend,
        extractModel: config.extractModel,
        dreamModel: config.dreamModel,
        batchTurns: config.batchTurns,
        notifyBackgroundSaves: config.notifyBackgroundSaves === true,
        dreamThreshold: `${config.dreamMinSessions} sessions & ${config.dreamMinHours}h`,
      },
      userFile: resolveUserFileForReadSync(paths) || paths.userFile,
      userLines: snapshot.userMd ? snapshot.userMd.split("\n").length : 0,
      ...(project ? {} : { userPendingBatchesCount: batches.length, userPendingTurnsCount: pendingTurnsCount }),
      project: project
        ? {
            key: project.key,
            name: project.name,
            repoRoot: project.repoRoot,
            excluded,
            memoryFile: proj.memoryFile,
            memoryLines: snapshot.memoryMd ? snapshot.memoryMd.split("\n").length : 0,
            topics: Object.keys(snapshot.topics),
            sessionsSinceDream: snapshot.meta.sessionsSinceDream || 0,
            dreamDue,
            pendingBatchesCount: batches.length,
            pendingTurnsCount,
            lastExtractAt: snapshot.meta.lastExtractAt ? new Date(snapshot.meta.lastExtractAt).toISOString() : null,
            lastMcpWriteAt: snapshot.meta.lastMcpWriteAt ? new Date(snapshot.meta.lastMcpWriteAt).toISOString() : null,
            lastDreamAt: snapshot.meta.lastDreamAt ? new Date(snapshot.meta.lastDreamAt).toISOString() : null,
          }
        : null,
      ...(includeRecentLogs ? { recentEvents } : {}),
    };
  }

  if (name === "memory_read") {
    const scope = String(args?.scope || "");
    if (scope === "user") {
      const readable = resolveUserFileForReadSync(paths);
      const safeUser = assertWithinDataDir(paths.dataDir, readable || paths.userFile);
      const content = existsSync(safeUser) ? await readFile(safeUser, "utf8") : "";
      return { scope, path: safeUser, content: content || "(empty)" };
    }
    if (scope === "project") {
      requireProject(project, 'memory_read(scope="project")');
      const snapshot = await readMemorySnapshot(paths, project);
      return {
        scope,
        projectKey: project.key,
        path: proj.memoryFile,
        content: snapshot.memoryMd || "(empty)",
        topics: Object.keys(snapshot.topics),
      };
    }
    if (scope === "topic") {
      requireProject(project, 'memory_read(scope="topic")');
      const safeFile = sanitizeTopicFilename(args?.topic);
      if (!safeFile) throw new Error(`Invalid topic filename: ${args?.topic}`);
      const target = assertWithinDataDir(paths.dataDir, join(proj.topicsDir, safeFile));
      if (!existsSync(target)) {
        return { scope, topic: safeFile, path: target, exists: false, content: "(not found)" };
      }
      const content = await readFile(target, "utf8");
      return { scope, topic: safeFile, path: target, exists: true, content };
    }
    if (scope === "pending") {
      const requestedBatchId = String(args?.batchId || "").trim();
      const batches = listPendingBatchesSync(paths, scopeKey);
      const pending = readPendingExtractSync(paths, scopeKey, requestedBatchId);
      return {
        scope,
        projectKey: projectKeyForLog,
        ...(project ? {} : { userOnly: true }),
        hasPending: Boolean(pending && Array.isArray(pending.turns) && pending.turns.length > 0),
        batchCount: batches.length,
        batchIds: batches.map((b) => b.batchId),
        pending: pending || null,
      };
    }
    throw new Error(`Unsupported scope: ${scope}`);
  }

  if (name === "memory_search") {
    const query = String(args?.query || "").trim();
    if (!query) throw new Error("query is required");
    const hits = await searchMemories(paths, project, query, {
      includeAllProjects: Boolean(args?.includeAllProjects),
      limit: Number(args?.limit || 15),
    });
    return { projectKey: projectKeyForLog, query, count: hits.length, hits };
  }

  if (name === "memory_write") {
    if (excluded) {
      throw new Error(`Workspace is excluded from memory writes via excludePaths: ${project?.cwd || args?.cwd || ""}`);
    }
    const scope = String(args?.scope || "");
    if (scope === "project" || scope === "topic") {
      requireProject(project, `memory_write(scope="${scope}")`);
    }
    let mode = "write";
    if (args?.mode !== undefined && args?.mode !== null && args?.mode !== "") {
      if (args.mode !== "write" && args.mode !== "append") {
        throw new Error(`Invalid mode "${args.mode}": expected "write" or "append"`);
      }
      mode = args.mode;
    }

    const rawContent = String(args?.content || "").trim();
    if (!rawContent) throw new Error("content must be non-empty");
    // Validate optional batchId / batchIds BEFORE modifying any memory file so malformed
    // targets fail fast and can never downgrade into clearing the entire pending queue.
    const hasExplicitBatchArgs =
      args?.batchId !== undefined || args?.batchIds !== undefined;
    const clearTarget =
      args?.clearPending || hasExplicitBatchArgs
        ? resolvePendingClearArg(args?.batchId, args?.batchIds)
        : "";
    const clean = `${redactSecrets(rawContent)}\n`;

    let rawTarget = "";
    if (scope === "user") {
      rawTarget = paths.userFile;
    } else if (scope === "project") {
      rawTarget = proj.memoryFile;
    } else if (scope === "topic") {
      const safeFile = sanitizeTopicFilename(args?.topic);
      if (!safeFile) throw new Error(`Invalid topic filename: ${args?.topic}`);
      rawTarget = join(proj.topicsDir, safeFile);
    } else {
      throw new Error(`Unsupported scope: ${scope}`);
    }

    const lockName = scope === "user" ? "user-global" : `project-${project.key}`;
    let writtenPath = assertWithinDataDir(paths.dataDir, rawTarget);
    let governanceHint = "";
    const locked = await withLock(
      paths.locksDir,
      lockName,
      async () => {
        if (scope === "user") {
          await migrateLegacyUserFile(paths);
          writtenPath = assertWithinDataDir(paths.dataDir, paths.userFile);
        }
        const target = writtenPath;
        const previousMemoryMd =
          scope === "project" && existsSync(target) ? await readFile(target, "utf8").catch(() => "") : "";
        if (scope === "topic") {
          const safeFile = sanitizeTopicFilename(args?.topic);
          const existing = existsSync(target) ? await readFile(target, "utf8").catch(() => "") : "";
          const next = composeTopicContent({ existing, content: rawContent, mode, description: args?.description });
          await atomicWriteText(target, next, { dataDir: paths.dataDir });
          const hints = [];
          const lineCount = next.split("\n").length;
          const descStr = String(args?.description || "").trim();
          if (mode === "append" && existing.trim() && !descStr) {
            const addedHeading = /^#{2,3}\s+/m.test(rawContent);
            if (addedHeading || lineCount > 80) {
              hints.push(
                `Appended to topics/${safeFile} (${lineCount} lines) without updating \`description\`. ` +
                  "If this added a new subject or expanded coverage, either split it into a dedicated topic file or update `description` (<= 100 chars, user's language + key English identifiers) so Topic Index and recall stay accurate.",
              );
            }
          }
          if (descStr.length > 110) {
            hints.push(
              `Topic \`description\` is ${descStr.length} chars (will be clipped near 160 chars in Topic Index). Keep descriptions under 100 chars.`,
            );
          }
          if (lineCount > 100) {
            hints.push(
              `topics/${safeFile} is now ${lineCount} lines (> 100). Prefer splitting unrelated subjects into a smaller topic or rewriting cleanly to prune outdated/changelog entries rather than continuing to append.`,
            );
          }
          const topicFiles = existsSync(proj.topicsDir)
            ? (await readdir(proj.topicsDir).catch(() => [])).filter((f) => f.endsWith(".md"))
            : [];
          if (topicFiles.length > 15) {
            hints.push(
              `Project has ${topicFiles.length} topic files (> 15). Consider consolidating overlapping topics via /memory-dream.`,
            );
          }
          governanceHint = hints.join(" ");
        } else if (mode === "append" && existsSync(target)) {
          const prev = await readFile(target, "utf8").catch(() => "");
          // MEMORY.md appends go above the generated Topic Index, never after it.
          const merged =
            scope === "project"
              ? appendToMemoryBody(prev, clean, project.name, { heading: false })
              : prev.trim()
                ? `${prev.trimEnd()}\n\n${clean}`
                : clean;
          await atomicWriteText(target, merged, { dataDir: paths.dataDir });
        } else {
          await atomicWriteText(target, clean, { dataDir: paths.dataDir });
        }
        // Keep MEMORY.md's Topic Index in sync with the topic files (also restores it after a full rewrite).
        if (scope !== "user") {
          await rebuildTopicIndex(paths, project, { previousMemoryMd });
          if (scope === "project" && existsSync(proj.memoryFile)) {
            const memLines = (await readFile(proj.memoryFile, "utf8").catch(() => "")).split("\n").length;
            if (memLines > 160) {
              governanceHint = [
                governanceHint,
                `MEMORY.md is now ${memLines} lines (> 160). Move detailed notes into topics/*.md or run /memory-dream.`,
              ]
                .filter(Boolean)
                .join(" ");
            }
          }
        }
      },
      { waitMs: 5000 },
    );
    if (!locked.acquired) {
      throw new Error(`Timed out waiting for lock "${lockName}"`);
    }

    const batchId = typeof clearTarget === "string" ? clearTarget : "";
    const batchIdList = Array.isArray(clearTarget) ? clearTarget : batchId ? [batchId] : [];
    // Collect all unique source conversationIds from every targeted pending batch
    // so multi-batch `batchIds` drains still count all contributing sessions toward Auto Dream.
    const pendingConversationIds = [];
    for (const id of batchIdList) {
      const batch = readPendingExtractSync(paths, scopeKey, id);
      const cid = String(batch?.conversationId || "").trim();
      if (cid && !pendingConversationIds.includes(cid)) pendingConversationIds.push(cid);
    }
    const explicitConversationId = String(args?.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
    const cleared = await recordMcpWriteActivity(paths, project, {
      conversationId: explicitConversationId,
      conversationIds: pendingConversationIds,
      clearPending: Boolean(args?.clearPending),
      batchId: args?.batchId,
      batchIds: args?.batchIds,
    });
    if (cleared && cleared.scope === "none" && cleared.pendingRemaining > 0) {
      governanceHint = [
        governanceHint,
        `clearPending=true cleared nothing: no batchId/batchIds were given (${cleared.pendingRemaining} queued batch(es) remain). Pass the batchIds you actually processed (see memory_read(scope="pending")).`,
      ]
        .filter(Boolean)
        .join(" ");
    }
    await logger.info("mcp_memory_write", {
      scope,
      mode,
      projectKey: projectKeyForLog,
      topic: scope === "topic" ? sanitizeTopicFilename(args?.topic) : undefined,
      clearPending: Boolean(args?.clearPending),
      ...(batchId ? { batchId } : {}),
      ...(Array.isArray(clearTarget) ? { batchIds: clearTarget } : {}),
    });

    const clearedPending = Boolean(cleared && cleared.clearedBatchIds.length > 0);
    return {
      ok: true,
      scope,
      mode,
      path: writtenPath,
      clearedPending,
      ...(batchId && clearedPending ? { batchId } : {}),
      ...(Array.isArray(clearTarget) && clearedPending ? { batchIds: clearTarget } : {}),
      ...(cleared ? { clearedBatchIds: cleared.clearedBatchIds, pendingRemaining: cleared.pendingRemaining } : {}),
      ...(governanceHint ? { hint: governanceHint } : {}),
    };
  }

  if (name === "memory_delete") {
    const scope = String(args?.scope || "");
    const matchText = String(args?.matchText || "").trim();

    if (scope === "pending") {
      const clearTarget = resolvePendingClearArg(args?.batchId, args?.batchIds);
      const batchId = typeof clearTarget === "string" ? clearTarget : "";
      const cleared = await clearPendingForAgent(paths, scopeKey, clearTarget, { all: args?.all === true });
      await logger.info("mcp_pending_cleared", {
        projectKey: projectKeyForLog,
        clearScope: cleared.scope,
        cleared: cleared.clearedBatchIds.length,
        ...(batchId ? { batchId } : {}),
        ...(Array.isArray(clearTarget) ? { batchIds: clearTarget } : {}),
      });
      const nothingCleared = cleared.scope === "none" && cleared.pendingRemaining > 0;
      return {
        ok: true,
        scope: "pending",
        cleared: true,
        ...(batchId ? { batchId } : {}),
        ...(Array.isArray(clearTarget) ? { batchIds: clearTarget } : {}),
        clearedBatchIds: cleared.clearedBatchIds,
        pendingRemaining: cleared.pendingRemaining,
        ...(nothingCleared
          ? {
              hint: `Nothing was cleared: no batchId/batchIds were given (${cleared.pendingRemaining} queued batch(es) remain). Pass the batchIds you processed, or all=true to discard the whole queue.`,
            }
          : {}),
      };
    }

    if (scope === "project" || scope === "topic") {
      requireProject(project, `memory_delete(scope="${scope}")`);
    }

    let rawTarget = "";
    if (scope === "user") rawTarget = paths.userFile;
    else if (scope === "project") rawTarget = proj.memoryFile;
    else if (scope === "topic") {
      const safeFile = sanitizeTopicFilename(args?.topic);
      if (!safeFile) throw new Error(`Invalid topic filename: ${args?.topic}`);
      rawTarget = join(proj.topicsDir, safeFile);
    } else {
      throw new Error(`Unsupported scope: ${scope}`);
    }

    const lockName = scope === "user" ? "user-global" : `project-${project.key}`;
    let deleteTarget = assertWithinDataDir(paths.dataDir, rawTarget);
    const locked = await withLock(
      paths.locksDir,
      lockName,
      async () => {
        if (scope === "user") {
          await migrateLegacyUserFile(paths);
          deleteTarget = assertWithinDataDir(paths.dataDir, paths.userFile);
        }
        const target = deleteTarget;
        if (!existsSync(target)) {
          return { ok: true, scope, path: target, removed: 0, note: "file did not exist" };
        }

        if (scope === "topic" && !matchText) {
          await rm(target, { force: true });
          await rebuildTopicIndex(paths, project);
          await logger.info("mcp_topic_deleted", {
            projectKey: project.key,
            topic: sanitizeTopicFilename(args?.topic),
          });
          return { ok: true, scope, path: target, deletedFile: true };
        }

        if (!matchText) {
          throw new Error("matchText is required when deleting entries from USER.md or MEMORY.md");
        }

        const prev = await readFile(target, "utf8");
        const lowerMatch = matchText.toLowerCase();
        const kept = [];
        let removed = 0;
        for (const line of prev.split("\n")) {
          if (line.toLowerCase().includes(lowerMatch)) {
            removed += 1;
          } else {
            kept.push(line);
          }
        }
        if (removed > 0) {
          await atomicWriteText(target, `${kept.join("\n").trimEnd()}\n`, { dataDir: paths.dataDir });
          // Forgetting text must not leave the generated Topic Index missing entries for topics that still exist.
          if (scope === "project") await rebuildTopicIndex(paths, project, { previousMemoryMd: prev });
        }
        await logger.info("mcp_lines_deleted", { scope, projectKey: projectKeyForLog, removed });
        return { ok: true, scope, path: target, removed };
      },
      { waitMs: 5000 },
    );

    if (!locked.acquired) {
      throw new Error(`Timed out waiting for lock "${lockName}"`);
    }
    return locked.value;
  }

  if (name === "memory_dream_snapshot") {
    requireProject(project, "memory_dream_snapshot");
    if (excluded) {
      throw new Error(`Workspace is excluded from Auto Dream via excludePaths: ${project.cwd}`);
    }
    if (args?.complete) {
      await markDreamCompleted(paths, project);
      await logger.info("mcp_dream_completed", { projectKey: project.key });
      return { ok: true, completed: true, projectKey: project.key };
    }
    const locked = await withLock(
      paths.locksDir,
      `project-${project.key}`,
      () => createDreamSnapshot(paths, project),
      { waitMs: 5000 },
    );
    if (!locked.acquired) {
      throw new Error(`Timed out waiting for lock "project-${project.key}"`);
    }
    const snapshotDir = locked.value;
    await logger.info("mcp_dream_snapshot_created", { projectKey: project.key, snapshotDir });
    return { ok: true, snapshotDir, projectKey: project.key };
  }

  throw new Error(`Unknown tool: ${name}`);
}

export async function handleRpcMessage(msg, { env = process.env } = {}) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const method = msg.method;

  // Notifications have no id and MUST NOT produce a response.
  if (!hasId) {
    return null;
  }

  try {
    if (method === "initialize") {
      const clientVersion = String(msg.params?.protocolVersion || "");
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion) ? clientVersion : "2025-03-26";
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id: msg.id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: TOOL_DEFINITIONS },
      };
    }

    if (method === "tools/call") {
      const toolName = String(msg.params?.name || "");
      const toolArgs = msg.params?.arguments || {};
      try {
        const result = await executeTool(toolName, toolArgs, { env });
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }],
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32603, message: err?.message || "Internal error" },
    };
  }
}

function startStdioServer() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    chain = chain.then(async () => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
        );
        return;
      }
      const response = await handleRpcMessage(parsed);
      if (response) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    });
  });
}

if (isEntrypoint(import.meta.url)) {
  startStdioServer();
}
