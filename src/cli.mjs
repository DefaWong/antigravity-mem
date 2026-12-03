#!/usr/bin/env node
import { chmodSync, existsSync, lstatSync, readFileSync, readlinkSync, unlinkSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.mjs";
import { resolveProject } from "./project.mjs";
import { resolveExtractionDiagnostics } from "./runner/index.mjs";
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
    return {
      installed: resolve(target) === REPO_ROOT,
      isSymlink: true,
      target,
    };
  }
  return { installed: false, isSymlink: false, conflictDir: true, target: PLUGIN_LINK };
}

async function cmdInstall(flags) {
  const { paths } = loadConfig();
  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  await mkdir(dirname(PLUGIN_LINK), { recursive: true });

  const runNode = join(REPO_ROOT, "scripts", "run-node.sh");
  if (existsSync(runNode)) chmodSync(runNode, 0o755);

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
    unlinkSync(PLUGIN_LINK);
  }

  await symlink(REPO_ROOT, PLUGIN_LINK, "dir");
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
  unlinkSync(PLUGIN_LINK);
  console.log(`Removed plugin symlink: ${PLUGIN_LINK}`);
  console.log("Your saved memories under ~/.antigravity-mem/ were preserved.");
}

async function cmdStatus(flags) {
  const { config, paths } = loadConfig();
  const project = resolveProject(flags.cwd || process.cwd());
  const snapshot = await readMemorySnapshot(paths, project);
  const pendingBatches = listPendingBatchesSync(paths, project.key);
  const pendingTurnsCount = pendingBatches.reduce((sum, b) => sum + (b.turns?.length || 0), 0);
  const linkInfo = inspectPluginLink();
  const diag = resolveExtractionDiagnostics(config, paths);
  const { extractionMode } = diag;
  const warnings = [];
  if (extractionMode === "manual-only" && pendingBatches.length > 0) {
    warnings.push(
      `${pendingBatches.length} pending batch(es) (${pendingTurnsCount} turns) queued while automatic extraction is off (manual-only).`,
    );
  } else if (pendingBatches.length >= 10) {
    warnings.push(
      `Large pending backlog: ${pendingBatches.length} batch(es) (${pendingTurnsCount} turns) waiting. Run /memory-sync.`,
    );
  }

  if (diag.agyBypassed) {
    const minsLeft = Math.max(1, Math.ceil(diag.agyCircuit.remainingMs / 60_000));
    warnings.push(
      `agy-cli temporarily bypassed (${minsLeft}m cooldown) and fell back to ${extractionMode}: ${diag.agyCircuit.reason || "runner failure"}`,
    );
  } else if (diag.agyCircuit?.open) {
    warnings.push(
      `agy-cli recorded a recent failure (not bypassed because backend is explicitly "${config.backend}"): ${diag.agyCircuit.reason || "runner failure"}`,
    );
  }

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
    warnings,
    runner: {
      configured: config.backend,
      hookHeadlessBackend: diag.hookHeadlessBackend,
      ...(diag.agyCircuit?.open ? { agyCircuit: diag.agyCircuit, agyBypassed: diag.agyBypassed } : {}),
      shellSelected: diag.shellBackend || "(none available in this shell)",
      shellDetected: diag.shellRunners,
      agyModel: config.agyModel || "(cli-default)",
      agyEffort: config.agyEffort,
      stopFallback: config.stopFallback,
      stopFallbackCooldownMinutes: config.stopFallbackCooldownMinutes,
      inlineSync: {
        enabled: config.inlineSync?.enabled !== false,
        nudgeMinInvocations: config.inlineSync?.nudgeMinInvocations ?? 8,
        maxBatchesPerTurn: config.inlineSync?.maxBatchesPerTurn ?? 3,
        maxChars: config.inlineSync?.maxChars ?? 3600,
      },
      pendingHintOnSessionStart: config.pendingHintOnSessionStart,
      extractModel: config.extractModel,
      dreamModel: config.dreamModel,
    },
    project: {
      key: project.key,
      name: project.name,
      repoRoot: project.repoRoot,
      gitOrigin: project.gitOrigin || null,
      memoryFile: snapshot.proj.memoryFile,
      memoryLines: snapshot.memoryMd ? snapshot.memoryMd.split("\n").length : 0,
      userLines: snapshot.userMd ? snapshot.userMd.split("\n").length : 0,
      topics: Object.keys(snapshot.topics),
      sessionsSinceDream: snapshot.meta.sessionsSinceDream || 0,
      dreamThreshold: `${config.dreamMinSessions} sessions & ${config.dreamMinHours}h`,
      pendingBatchesCount: pendingBatches.length,
      pendingTurnsCount,
      lastExtractAt: snapshot.meta.lastExtractAt ? new Date(snapshot.meta.lastExtractAt).toISOString() : null,
      lastMcpWriteAt: snapshot.meta.lastMcpWriteAt ? new Date(snapshot.meta.lastMcpWriteAt).toISOString() : null,
      lastDreamAt: snapshot.meta.lastDreamAt ? new Date(snapshot.meta.lastDreamAt).toISOString() : null,
    },
  };

  console.log(JSON.stringify(summary, null, 2));
}

async function cmdInspect(flags) {
  const { paths } = loadConfig();
  const project = resolveProject(flags.cwd || process.cwd());
  const snapshot = await readMemorySnapshot(paths, project);

  console.log(`=== User Memory (${resolveUserFileForReadSync(paths) || paths.userFile}) ===`);
  console.log(snapshot.userMd.trim() || "(empty)");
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
  const project = resolveProject(flags.cwd || process.cwd());
  const res = await runAutoDreamForProject(project, {
    config,
    paths,
    force: flags.force !== false,
  });
  console.log(JSON.stringify(res, null, 2));
}

async function cmdExtract(flags) {
  const { config, paths } = loadConfig();
  const transcriptPath = String(flags.transcript || "").trim();
  if (!transcriptPath) {
    console.error("Usage: cli.mjs extract --transcript <path> [--conversation <id>] [--cwd <dir>]");
    process.exit(1);
  }
  const conversationId = String(flags.conversation || `manual-${Date.now()}`);
  const res = await processStopJob(
    {
      conversationId,
      transcriptPath,
      cwd: flags.cwd || process.cwd(),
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
    dataDir: paths.dataDir,
    extractionMode: diag.extractionMode,
    hookHeadlessBackend: diag.hookHeadlessBackend,
    ...(diag.agyCircuit?.open ? { agyCircuit: diag.agyCircuit, agyBypassed: diag.agyBypassed } : {}),
    inlineSyncEnabled: config.inlineSync?.enabled !== false,
    appNativeSubagentFallback: config.stopFallback,
    pendingHintOnSessionStart: config.pendingHintOnSessionStart,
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

  if (diag.hookHeadlessBackend) {
    console.log(
      `\n[OK] Running in silent headless background mode (\`headless:${diag.hookHeadlessBackend}\`): detached worker runs extraction + Auto Dream with zero chat interruption.`,
    );
  } else if (config.stopFallback !== "off") {
    console.log(
      `\n[OK] Running in opt-in Desktop subagent mode (\`desktop-subagent:${config.stopFallback}\`): Stop hook launches Flash subagent fallback when thresholds are met.`,
    );
  } else if (config.inlineSync?.enabled !== false) {
    console.log(
      "\n[OK] Running in zero-interruption Desktop inline mode (`desktop-inline`): in-turn anti-forget nudge + silent next-turn pending digest (install & sign in to `agy` CLI anytime to auto-upgrade to silent detached `headless:agy-cli`).",
    );
  } else if (config.pendingHintOnSessionStart) {
    console.log(
      '\n[OK] Running in SessionStart Pending Sync hint mode (`stopFallback: "off"`, `inlineSync.enabled: false`, `pendingHintOnSessionStart: true`).',
    );
  } else {
    console.log(
      '\n[NOTE] Running in manual/MCP-only mode. Enable `inlineSync`, install `agy` CLI, or configure `openaiCompat` for automatic extraction.',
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
