#!/usr/bin/env node
import { chmodSync, existsSync, lstatSync, readFileSync, readlinkSync, unlinkSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.mjs";
import { resolveProject } from "./project.mjs";
import { detectRunners, selectBackend } from "./runner/index.mjs";
import { listPendingBatchesSync, readMemorySnapshot } from "./store.mjs";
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
  const runners = detectRunners(config);
  const selected = selectBackend(config);

  const summary = {
    plugin: {
      installed: linkInfo.installed,
      path: PLUGIN_LINK,
      repoRoot: REPO_ROOT,
    },
    dataDir: paths.dataDir,
    configFileExists: existsSync(paths.configFile),
    enabled: config.enabled,
    runner: {
      configured: config.backend,
      selected: selected || "(none available in this shell)",
      detected: runners,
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
      lastDreamAt: snapshot.meta.lastDreamAt ? new Date(snapshot.meta.lastDreamAt).toISOString() : null,
    },
  };

  console.log(JSON.stringify(summary, null, 2));
}

async function cmdInspect(flags) {
  const { paths } = loadConfig();
  const project = resolveProject(flags.cwd || process.cwd());
  const snapshot = await readMemorySnapshot(paths, project);

  console.log(`=== User Memory (${paths.userFile}) ===`);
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
  const runners = detectRunners(config);
  const selected = selectBackend(config);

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
  let lastHookEnvCaps = null;
  if (existsSync(paths.logFile)) {
    const lines = readFileSync(paths.logFile, "utf8").trim().split("\n").filter(Boolean);
    recentLogs = lines.slice(-15).map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const entry = JSON.parse(lines[i]);
        if (entry?.details?.envCaps) {
          lastHookEnvCaps = { ts: entry.ts, component: entry.component, ...entry.details.envCaps };
          break;
        }
      } catch {
        // ignore
      }
    }
  }

  const report = {
    nodeVersion: process.version,
    pluginSymlink: linkInfo,
    hooksJsonValid: hooksValid,
    mcpConfigValid,
    dataDir: paths.dataDir,
    appNativeSubagentFallback: config.stopFallback,
    currentShellRunners: { selected, detected: runners },
    lastObservedHookEnvCaps: lastHookEnvCaps,
    recentEvents: recentLogs.map((e) => ({
      ts: e.ts,
      level: e.level,
      component: e.component,
      event: e.event,
      details: e.details,
    })),
  };

  console.log(JSON.stringify(report, null, 2));

  if (lastHookEnvCaps && !lastHookEnvCaps.hasLsAddress && !runners["agy-cli"] && !runners["openai-compat"]) {
    console.log(
      config.stopFallback
        ? "\n[OK] Running in Antigravity Desktop App native mode (zero external API keys): MCP `memory_write` + Stop Flash subagent fallback."
        : "\n[NOTE] Running in manual/MCP-only mode (`stopFallback: false`). Enable `stopFallback: true`, install `agy` CLI, or configure `openaiCompat` for automatic extraction.",
    );
  }
}

function printHelp() {
  console.log(`antigravity-mem CLI

Commands:
  install [--force]                       Symlink plugin into ~/.gemini/config/plugins/antigravity-mem
  uninstall                               Remove plugin symlink (preserves ~/.antigravity-mem/)
  status [--cwd <dir>]                    Show plugin, backend, and project memory status
  inspect [--cwd <dir>]                   Print user.md, project MEMORY.md, and topic list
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
