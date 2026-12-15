#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, readlinkSync, rmdirSync, unlinkSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.mjs";
import { USER_SCOPE_KEY, resolveProject } from "./project.mjs";
import { isConversationApiAvailable } from "./runner/conversation-api.mjs";
import { resolveExtractionDiagnostics } from "./runner/index.mjs";
import { normalizePathCase } from "./runtime.mjs";
import { enqueueSidecarJob, isSidecarAvailable } from "./sidecar-state.mjs";
import { listPendingBatchesSync, readMemorySnapshot, resolveUserFileForReadSync } from "./store.mjs";
import { processStopJob, runAutoDreamForProject } from "./worker.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const PLUGIN_NAME = "antigravity-mem";
const PLUGIN_LINK = join(homedir(), ".gemini", "config", "plugins", PLUGIN_NAME);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0] || "help", positional: positional.slice(1), flags };
}

function inspectPluginLink() {
  if (!existsSync(PLUGIN_LINK)) {
    // lstat catches broken symlinks too
    try {
      const st = lstatSync(PLUGIN_LINK);
      return { installed: false, brokenSymlink: st.isSymbolicLink(), target: readlinkSync(PLUGIN_LINK) };
    } catch {
      return { installed: false, brokenSymlink: false, target: "" };
    }
  }
  const st = lstatSync(PLUGIN_LINK);
  if (st.isSymbolicLink()) {
    const target = readlinkSync(PLUGIN_LINK);
    const resolvedTarget = resolve(dirname(PLUGIN_LINK), target);
    const installed = normalizePathCase(resolvedTarget) === normalizePathCase(REPO_ROOT);
    return {
      installed,
      isSymlink: true,
      target,
    };
  }
  return { installed: false, isSymlink: false, conflictDir: true, target: PLUGIN_LINK };
}

function removePluginLink(linkPath) {
  if (process.platform === "win32") {
    try {
      rmdirSync(linkPath);
      return;
    } catch {
      // fall through for file symlinks
    }
  }
  unlinkSync(linkPath);
}

async function cmdInstall(flags) {
  const { paths } = loadConfig();
  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  await mkdir(dirname(PLUGIN_LINK), { recursive: true });

  const linkInfo = inspectPluginLink();
  if (linkInfo.installed) {
    console.log(`Already installed: ${PLUGIN_LINK} -> ${REPO_ROOT}`);
    console.log(`Memory data directory: ${paths.dataDir}`);
    return;
  }
  if (linkInfo.conflictDir) {
    console.error(`Refusing to overwrite non-symlink directory: ${PLUGIN_LINK}`);
    process.exit(1);
  }
  if (linkInfo.isSymlink || linkInfo.brokenSymlink) {
    if (!flags.force) {
      console.error(`Existing symlink points to ${linkInfo.target}. Re-run with --force to replace.`);
      process.exit(1);
    }
    removePluginLink(PLUGIN_LINK);
  }

  await symlink(REPO_ROOT, PLUGIN_LINK, process.platform === "win32" ? "junction" : "dir");
  console.log(`Installed plugin symlink:\n  ${PLUGIN_LINK} -> ${REPO_ROOT}`);
  console.log(`Memory data directory:\n  ${paths.dataDir}`);
  console.log("\nRestart Antigravity or start a new conversation to activate the hooks.");
}

function cmdUninstall() {
  const linkInfo = inspectPluginLink();
  if (!linkInfo.isSymlink && !linkInfo.brokenSymlink) {
    console.log(`No antigravity-mem symlink found at ${PLUGIN_LINK}.`);
    return;
  }
  removePluginLink(PLUGIN_LINK);
  console.log(`Removed plugin symlink: ${PLUGIN_LINK}`);
  console.log("Your saved memories under ~/.antigravity-mem/ were preserved.");
}

async function cmdStatus(flags) {
  const { config, paths } = loadConfig();
  const project = resolveProject(flags.cwd || process.cwd(), [], { projectsDir: paths.projectsDir });
  const scopeKey = project?.key || USER_SCOPE_KEY;
  const snapshot = await readMemorySnapshot(paths, project);
  const pendingBatches = listPendingBatchesSync(paths, scopeKey);
  const pendingTurnsCount = pendingBatches.reduce((sum, b) => sum + (b.turns?.length || 0), 0);
  const linkInfo = inspectPluginLink();
  const diag = resolveExtractionDiagnostics(config, paths);
  const { extractionMode } = diag;
  const warnings = [];
  if (!diag.hookHeadlessBackend && pendingBatches.length > 0) {
    warnings.push(
      `Pending backlog: ${pendingBatches.length} batch(es) (${pendingTurnsCount} turns) waiting with no active Sidecar backend. Run /memory-sync to drain them before automatic pruning.`,
    );
  } else if (pendingBatches.length >= 10) {
    warnings.push(
      `Large pending backlog: ${pendingBatches.length} batch(es) (${pendingTurnsCount} turns) waiting. Run /memory-sync to drain them.`,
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

  const userLines = snapshot.userMd ? snapshot.userMd.split("\n").length : 0;
  const summary = {
    plugin: {
      installed: linkInfo.installed,
      path: PLUGIN_LINK,
      repoRoot: REPO_ROOT,
    },
    dataDir: paths.dataDir,
    configFileExists: existsSync(paths.configFile),
    enabled: config.enabled,
    extractionMode,
    sidecar: {
      alive: diag.sidecarState.alive,
      pid: diag.sidecarState.pid || null,
      startedAt: diag.sidecarState.startedAt ? new Date(diag.sidecarState.startedAt).toISOString() : null,
      updatedAt: diag.sidecarState.updatedAt ? new Date(diag.sidecarState.updatedAt).toISOString() : null,
      version: diag.sidecarState.version || null,
    },
    warnings,
    runner: {
      configured: config.backend,
      hookHeadlessBackend: diag.hookHeadlessBackend,
      ...(diag.runnerCircuit?.open
        ? { runnerCircuit: diag.runnerCircuit, sidecarBypassed: diag.sidecarBypassed }
        : {}),
      shellSelected: diag.shellBackend || "(none available in this shell)",
      shellDetected: diag.shellRunners,
      extractModel: config.extractModel,
      dreamModel: config.dreamModel,
      notifyBackgroundSaves: config.notifyBackgroundSaves === true,
    },
    userLines,
    ...(project ? {} : { userPendingBatchesCount: pendingBatches.length, userPendingTurnsCount: pendingTurnsCount }),
    project: project
      ? {
          key: project.key,
          name: project.name,
          repoRoot: project.repoRoot,
          gitOrigin: project.gitOrigin || null,
          memoryFile: snapshot.proj.memoryFile,
          memoryLines: snapshot.memoryMd ? snapshot.memoryMd.split("\n").length : 0,
          userLines,
          topics: Object.keys(snapshot.topics),
          sessionsSinceDream: snapshot.meta.sessionsSinceDream || 0,
          dreamThreshold: `${config.dreamMinSessions} sessions & ${config.dreamMinHours}h`,
          pendingBatchesCount: pendingBatches.length,
          pendingTurnsCount,
          lastExtractAt: snapshot.meta.lastExtractAt ? new Date(snapshot.meta.lastExtractAt).toISOString() : null,
          lastMcpWriteAt: snapshot.meta.lastMcpWriteAt ? new Date(snapshot.meta.lastMcpWriteAt).toISOString() : null,
          lastDreamAt: snapshot.meta.lastDreamAt ? new Date(snapshot.meta.lastDreamAt).toISOString() : null,
        }
      : null,
  };

  console.log(JSON.stringify(summary, null, 2));
}

async function cmdInspect(flags) {
  const { paths } = loadConfig();
  const project = resolveProject(flags.cwd || process.cwd(), [], { projectsDir: paths.projectsDir });
  const snapshot = await readMemorySnapshot(paths, project);

  console.log(`=== User Memory (${resolveUserFileForReadSync(paths) || paths.userFile}) ===`);
  console.log(snapshot.userMd.trim() || "(empty)");
  if (!project) {
    console.log("\n=== Project Memory ===\n(none — projectless directory)");
    return;
  }
  console.log(`\n=== Project Memory: ${project.key} (${snapshot.proj.memoryFile}) ===`);
  console.log(snapshot.memoryMd.trim() || "(empty)");
  console.log(`\n=== Topic Files (${snapshot.proj.topicsDir}) ===`);
  const names = Object.keys(snapshot.topics);
  if (names.length === 0) {
    console.log("(none)");
  } else {
    for (const name of names) {
      const lines = snapshot.topics[name].split("\n").length;
      console.log(`- ${name} (${lines} lines)`);
    }
  }
}

async function cmdDream(flags) {
  const { config, paths } = loadConfig();
  const project = resolveProject(flags.cwd || process.cwd(), [], { projectsDir: paths.projectsDir });
  if (!project) {
    console.log(JSON.stringify({ status: "skipped", reason: "no_project_workspace" }, null, 2));
    return;
  }
  if (!isConversationApiAvailable(process.env) && isSidecarAvailable(paths)) {
    const jobFile = enqueueSidecarJob(paths, {
      mode: "dream",
      force: flags.force !== false,
      cwd: project.cwd,
    });
    console.log(JSON.stringify({ status: "queued_to_sidecar", projectKey: project.key, jobFile }, null, 2));
    return;
  }
  const res = await runAutoDreamForProject(project, {
    config,
    paths,
    force: flags.force !== false,
  });
  console.log(JSON.stringify(res, null, 2));
}

async function cmdExtract(flags) {
  const { config, paths } = loadConfig();
  const rawTranscript = typeof flags.transcript === "string" ? flags.transcript.trim() : "";
  if (!rawTranscript) {
    console.error("Usage: cli.mjs extract --transcript <path> [--conversation <id>] [--cwd <dir>]");
    process.exit(1);
  }
  // Resolve paths in the caller's shell cwd before handing off to the Sidecar (whose cwd is sidecars/worker/).
  const transcriptPath = resolve(rawTranscript);
  const rawCwd = typeof flags.cwd === "string" ? flags.cwd.trim() : "";
  const cwd = resolve(rawCwd || process.cwd());
  const conversationId = String(flags.conversation || `manual-${Date.now()}`);
  if (!isConversationApiAvailable(process.env) && isSidecarAvailable(paths)) {
    const jobFile = enqueueSidecarJob(paths, {
      conversationId,
      transcriptPath,
      cwd,
      force: true,
    });
    console.log(JSON.stringify({ status: "queued_to_sidecar", conversationId, jobFile }, null, 2));
    return;
  }
  const res = await processStopJob(
    {
      conversationId,
      transcriptPath,
      cwd,
    },
    { config, paths, force: true },
  );
  console.log(JSON.stringify(res, null, 2));
}

function cmdDoctor() {
  const { config, paths } = loadConfig();
  const linkInfo = inspectPluginLink();
  const diag = resolveExtractionDiagnostics(config, paths);

  let hooksValid = false;
  try {
    const hooks = JSON.parse(readFileSync(join(REPO_ROOT, "hooks.json"), "utf8"));
    hooksValid = Boolean(hooks["antigravity-mem"]?.SessionStart && hooks["antigravity-mem"]?.Stop);
  } catch {
    hooksValid = false;
  }

  let mcpConfigValid = false;
  try {
    const mcp = JSON.parse(readFileSync(join(REPO_ROOT, "mcp_config.json"), "utf8"));
    mcpConfigValid = Object.values(mcp?.mcpServers || {}).some((s) => Boolean(s?.command));
  } catch {
    mcpConfigValid = false;
  }

  let sidecarManifestValid = false;
  try {
    const sc = JSON.parse(readFileSync(join(REPO_ROOT, "sidecars", "worker", "sidecar.json"), "utf8"));
    sidecarManifestValid = Boolean(sc?.command && Array.isArray(sc?.args) && sc.args.length > 0);
  } catch {
    sidecarManifestValid = false;
  }

  let recentLogs = [];
  if (existsSync(paths.logFile)) {
    const lines = readFileSync(paths.logFile, "utf8").trim().split("\n").filter(Boolean);
    recentLogs = lines.slice(-15).map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
  }

  const report = {
    nodeVersion: process.version,
    pluginSymlink: linkInfo,
    hooksJsonValid: hooksValid,
    mcpConfigValid,
    sidecarManifestValid,
    sidecar: {
      alive: diag.sidecarState.alive,
      pid: diag.sidecarState.pid || null,
      startedAt: diag.sidecarState.startedAt ? new Date(diag.sidecarState.startedAt).toISOString() : null,
      updatedAt: diag.sidecarState.updatedAt ? new Date(diag.sidecarState.updatedAt).toISOString() : null,
      version: diag.sidecarState.version || null,
    },
    dataDir: paths.dataDir,
    extractionMode: diag.extractionMode,
    hookHeadlessBackend: diag.hookHeadlessBackend,
    ...(diag.runnerCircuit?.open
      ? { runnerCircuit: diag.runnerCircuit, sidecarBypassed: diag.sidecarBypassed }
      : {}),
    currentShellRunners: { selected: diag.shellBackend, detected: diag.shellRunners },
    lastObservedHookEnvCaps: diag.lastHookEnvCaps,
    recentEvents: recentLogs.map((e) => ({
      ts: e.ts,
      level: e.level,
      component: e.component,
      event: e.event,
      details: e.details,
    })),
  };

  console.log(JSON.stringify(report, null, 2));

  if (diag.hookHeadlessBackend === "sidecar") {
    console.log(
      `\n[OK] Running in silent Sidecar mode (\`headless:sidecar\`, pid=${diag.sidecarState.pid}): background worker drains extraction + Auto Dream via ConversationService with zero chat interruption.`,
    );
  } else if (diag.hookHeadlessBackend === "conversation-api") {
    console.log(
      "\n[OK] Running in direct ConversationService mode (`headless:conversation-api`): background worker runs extraction + Auto Dream with zero chat interruption.",
    );
  } else {
    console.log(
      "\n[NOTE] Sidecar worker is not currently active (`pending-queue` mode): Stop quietly queues redacted turns into `.state/pending/` for automatic digestion once the Desktop App Sidecar runs (or manual `/memory-sync`).",
    );
  }
}

function printHelp() {
  console.log(`antigravity-mem CLI

Commands:
  install [--force]                       Symlink plugin into ~/.gemini/config/plugins/antigravity-mem
  uninstall                               Remove plugin symlink (preserves ~/.antigravity-mem/)
  status [--cwd <dir>]                    Show plugin, backend, and project memory status
  inspect [--cwd <dir>]                   Print USER.md, project MEMORY.md, and topic list
  dream [--cwd <dir>]                     Run Auto Dream consolidation now
  extract --transcript <path> [--cwd ...] Run immediate extraction on a transcript
  doctor                                  Diagnose hooks, LS env visibility, runners, and recent logs
`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  switch (command) {
    case "install":
      await cmdInstall(flags);
      break;
    case "uninstall":
      cmdUninstall();
      break;
    case "status":
      await cmdStatus(flags);
      break;
    case "inspect":
      await cmdInspect(flags);
      break;
    case "dream":
      await cmdDream(flags);
      break;
    case "extract":
      await cmdExtract(flags);
      break;
    case "doctor":
      cmdDoctor();
      break;
    default:
      printHelp();
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
