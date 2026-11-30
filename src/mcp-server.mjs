#!/usr/bin/env node
/**
 * Zero-dependency JSON-RPC 2.0 Stdio MCP Server for antigravity-mem.
 * Scoped strictly to ~/.antigravity-mem/ (or $ANTIGRAVITY_MEM_DATA_DIR).
 *
 * stdout is reserved strictly for newline-delimited JSON-RPC messages.
 */
import { existsSync, realpathSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.mjs";
import { withLock } from "./lock.mjs";
import { createLogger } from "./logger.mjs";
import { isExcludedWorkspace, resolveProject } from "./project.mjs";
import { redactSecrets } from "./redact.mjs";
import {
  appendToMemoryBody,
  assertWithinDataDir,
  atomicWriteText,
  clearPendingExtract,
  composeTopicContent,
  createDreamSnapshot,
  getProjectPaths,
  isDreamDueSync,
  listPendingBatchesSync,
  markDreamCompleted,
  readMemorySnapshot,
  readPendingExtractSync,
  rebuildTopicIndex,
  recordMcpWriteActivity,
  sanitizeTopicFilename,
  searchMemories,
} from "./store.mjs";

const SERVER_INFO = { name: "antigravity-mem", version: "0.3.0" };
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
          description: "Workspace directory path of the current project (defaults to server cwd).",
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
          description: "Workspace directory path of the current project.",
        },
      },
      required: ["scope"],
    },
  },
  {
    name: "memory_search",
    description:
      "Search across stored Markdown memory (user.md, project MEMORY.md, and topics/*.md) by keyword or phrase. Returns matching snippets with file paths and line numbers.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords or phrase to search for.",
        },
        cwd: {
          type: "string",
          description: "Workspace directory path of the current project.",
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
      "Atomically write or append durable Markdown memory under ~/.antigravity-mem/ with automatic secret redaction. Prefer scope='topic': one focused subject per topic file plus a one-line `description`; the `## Topic Index` in MEMORY.md is regenerated from those descriptions automatically, so never edit it by hand. Use mode='append' to add to an existing file, and mode='write' only for a new file or a deliberate full replacement (preserve still-valid facts!). Set clearPending=true (with batchId when available) after finishing a background extraction.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["user", "project", "topic"],
          description: "'topic' writes topics/<topic> (default home for new knowledge), 'project' writes MEMORY.md (only short always-relevant facts; keep under 180 lines), 'user' writes cross-project user.md.",
        },
        content: {
          type: "string",
          description: "Clean Markdown content to save (no secrets or credentials).",
        },
        topic: {
          type: "string",
          description: "Topic filename when scope='topic' (lowercase kebab-case, one subject per file, e.g. 'pnpm-version-mismatch.md').",
        },
        description: {
          type: "string",
          description: "scope='topic' only: one line saying what this topic covers (shown in the Topic Index and used for automatic recall). Provide it when creating a topic or when its subject changes.",
        },
        mode: {
          type: "string",
          enum: ["write", "append"],
          description: "'write' replaces the file; 'append' appends to the end. Defaults to 'write'.",
        },
        cwd: {
          type: "string",
          description: "Workspace directory path of the current project.",
        },
        clearPending: {
          type: "boolean",
          description: "If true, clear queued pending turns (scoped to batchId if provided) after saving.",
        },
        batchId: {
          type: "string",
          description: "Optional pending batchId to clear when clearPending=true so newer batches remain intact.",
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
      "Delete a topic file, clear pending turns, or remove lines matching a substring from user.md / MEMORY.md / a topic file when the user asks to forget something.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["user", "project", "topic", "pending"],
          description: "Target to delete from ('topic' with no matchText deletes the whole topic file; 'pending' clears queued extraction turns).",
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
        cwd: {
          type: "string",
          description: "Workspace directory path of the current project.",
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
          description: "Workspace directory path of the current project.",
        },
        complete: {
          type: "boolean",
          description: "Set true after Auto Dream finishes to mark completion and reset counters.",
        },
      },
    },
  },
];

export async function executeTool(name, args = {}, { env = process.env } = {}) {
  const { config, paths } = loadConfig(env);
  const logger = createLogger(paths.logFile, "mcp", { debug: config.debug });
  const project = resolveProject(args?.cwd || process.cwd());
  const proj = getProjectPaths(paths, project.key);
  const excluded = isExcludedWorkspace(project, config.excludePaths);

  if (name === "memory_status") {
    const snapshot = await readMemorySnapshot(paths, project);
    const batches = listPendingBatchesSync(paths, project.key);
    const pendingTurnsCount = batches.reduce((sum, b) => sum + (Array.isArray(b.turns) ? b.turns.length : 0), 0);
    const dreamDue = isDreamDueSync(paths, project, config);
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
    return {
      version: SERVER_INFO.version,
      healthy: true,
      dataDir: paths.dataDir,
      configFileExists: existsSync(paths.configFile),
      settings: {
        enabled: config.enabled,
        extractModel: config.extractModel,
        dreamModel: config.dreamModel,
        stopFallback: config.stopFallback,
        batchTurns: config.batchTurns,
        dreamThreshold: `${config.dreamMinSessions} sessions & ${config.dreamMinHours}h`,
      },
      userFile: paths.userFile,
      userLines: snapshot.userMd ? snapshot.userMd.split("\n").length : 0,
      project: {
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
        lastDreamAt: snapshot.meta.lastDreamAt ? new Date(snapshot.meta.lastDreamAt).toISOString() : null,
      },
      ...(includeRecentLogs ? { recentEvents } : {}),
    };
  }

  if (name === "memory_read") {
    const scope = String(args?.scope || "");
    if (scope === "user") {
      const safeUser = assertWithinDataDir(paths.dataDir, paths.userFile);
      const content = existsSync(safeUser) ? await readFile(safeUser, "utf8") : "";
      return { scope, path: safeUser, content: content || "(empty)" };
    }
    if (scope === "project") {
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
      const batches = listPendingBatchesSync(paths, project.key);
      const pending = readPendingExtractSync(paths, project.key, requestedBatchId);
      return {
        scope,
        projectKey: project.key,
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
    return { projectKey: project.key, query, count: hits.length, hits };
  }

  if (name === "memory_write") {
    if (excluded) {
      throw new Error(`Workspace is excluded from memory writes via excludePaths: ${project.cwd}`);
    }
    const scope = String(args?.scope || "");
    let mode = "write";
    if (args?.mode !== undefined && args?.mode !== null && args?.mode !== "") {
      if (args.mode !== "write" && args.mode !== "append") {
        throw new Error(`Invalid mode "${args.mode}": expected "write" or "append"`);
      }
      mode = args.mode;
    }

    const rawContent = String(args?.content || "").trim();
    if (!rawContent) throw new Error("content must be non-empty");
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

    const target = assertWithinDataDir(paths.dataDir, rawTarget);
    const lockName = scope === "user" ? "user-global" : `project-${project.key}`;
    const locked = await withLock(
      paths.locksDir,
      lockName,
      async () => {
        const previousMemoryMd =
          scope === "project" && existsSync(target) ? await readFile(target, "utf8").catch(() => "") : "";
        if (scope === "topic") {
          const existing = existsSync(target) ? await readFile(target, "utf8").catch(() => "") : "";
          const next = composeTopicContent({ existing, content: rawContent, mode, description: args?.description });
          await atomicWriteText(target, next, { dataDir: paths.dataDir });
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
        if (scope !== "user") await rebuildTopicIndex(paths, project, { previousMemoryMd });
      },
      { waitMs: 5000 },
    );
    if (!locked.acquired) {
      throw new Error(`Timed out waiting for lock "${lockName}"`);
    }

    const batchId = String(args?.batchId || "").trim();
    const pending = readPendingExtractSync(paths, project.key, batchId);
    const conversationId = String(args?.conversationId || pending?.conversationId || "").trim();
    await recordMcpWriteActivity(paths, project, {
      conversationId,
      clearPending: Boolean(args?.clearPending),
      batchId,
    });
    await logger.info("mcp_memory_write", {
      scope,
      mode,
      projectKey: project.key,
      topic: scope === "topic" ? sanitizeTopicFilename(args?.topic) : undefined,
      clearPending: Boolean(args?.clearPending),
      ...(batchId ? { batchId } : {}),
    });

    return {
      ok: true,
      scope,
      mode,
      path: target,
      clearedPending: Boolean(args?.clearPending),
      ...(batchId && args?.clearPending ? { batchId } : {}),
    };
  }

  if (name === "memory_delete") {
    const scope = String(args?.scope || "");
    const matchText = String(args?.matchText || "").trim();

    if (scope === "pending") {
      const batchId = String(args?.batchId || "").trim();
      await clearPendingExtract(paths, project.key, batchId);
      await logger.info("mcp_pending_cleared", { projectKey: project.key, ...(batchId ? { batchId } : {}) });
      return { ok: true, scope: "pending", cleared: true, ...(batchId ? { batchId } : {}) };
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

    const target = assertWithinDataDir(paths.dataDir, rawTarget);
    const lockName = scope === "user" ? "user-global" : `project-${project.key}`;
    const locked = await withLock(
      paths.locksDir,
      lockName,
      async () => {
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
          throw new Error("matchText is required when deleting entries from user.md or MEMORY.md");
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
        await logger.info("mcp_lines_deleted", { scope, projectKey: project.key, removed });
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

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(metaUrl);
  }
}

if (isEntrypoint(import.meta.url)) {
  startStdioServer();
}
