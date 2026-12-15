import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { normalizePathCase } from "./runtime.mjs";

function shortHash(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 8);
}

function slugify(name) {
  const cleaned = String(name || "workspace")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "workspace";
}

function safeRealpath(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function normalizeRemoteUrl(raw) {
  let url = String(raw || "").trim();
  if (!url) return "";
  // Strip credentials if embedded in HTTPS URL
  url = url.replace(/^(https?:\/\/)[^/@]+@/i, "$1");
  // Normalize git@host:org/repo.git -> host/org/repo
  const scp = url.match(/^[^@]+@([^:]+):(.+)$/);
  if (scp) url = `${scp[1]}/${scp[2]}`;
  url = url.replace(/^https?:\/\//i, "").replace(/^ssh:\/\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  return url.toLowerCase();
}

function repoNameFromOrigin(normalizedOrigin) {
  const parts = String(normalizedOrigin || "").split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

function readOriginFromGitDir(gitDir) {
  const configPath = join(gitDir, "config");
  if (!existsSync(configPath)) return "";
  try {
    const text = readFileSync(configPath, "utf8");
    const section = text.match(/\[remote\s+"origin"\]([\s\S]*?)(?=\n\[|$)/);
    if (!section) return "";
    const urlMatch = section[1].match(/^\s*url\s*=\s*(.+)$/m);
    return urlMatch ? normalizeRemoteUrl(urlMatch[1]) : "";
  } catch {
    return "";
  }
}

/**
 * Pure-JS git root & shared repo identity discovery (zero subprocess overhead, <1ms).
 * Handles regular repos and git worktrees (.git file pointing to commondir).
 */
function findGitInfo(startDir) {
  let dir = safeRealpath(startDir);
  while (true) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit);
        if (st.isDirectory()) {
          return {
            repoRoot: dir,
            sharedRoot: dir,
            origin: readOriginFromGitDir(dotGit),
          };
        }
        if (st.isFile()) {
          const pointer = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
          if (pointer) {
            const gitDir = safeRealpath(resolve(dir, pointer));
            const commonFile = join(gitDir, "commondir");
            let commonDir = gitDir;
            if (existsSync(commonFile)) {
              const rel = readFileSync(commonFile, "utf8").trim();
              if (rel) commonDir = safeRealpath(resolve(gitDir, rel));
            }
            // For linked worktrees, commonDir is `<main-repo>/.git`; its parent is the shared repo root.
            const sharedRoot = basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
            return {
              repoRoot: dir,
              sharedRoot,
              origin: readOriginFromGitDir(commonDir),
            };
          }
        }
      } catch {
        // Ignore unreadable .git entries and continue climbing.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export const USER_SCOPE_KEY = "_user";

function isWithinOrEqual(dirNorm, parentNorm) {
  if (!dirNorm || !parentNorm) return false;
  if (dirNorm === parentNorm) return true;
  const rel = relative(parentNorm, dirNorm);
  return Boolean(rel) && !/^\.\.(?:[\\/]|$)/.test(rel) && !isAbsolute(rel);
}

/**
 * Treat non-project locations (filesystem root, home directory root, system temp root,
 * and Antigravity's own `~/.gemini/antigravity*` / `~/.gemini/scratch` app directories)
 * as projectless so casual or scratch sessions never create junk project folders.
 * Dedicated subdirectories under `$HOME` (e.g. `~/Projects/app`) or temp dirs (e.g. `/tmp/demo`)
 * remain valid project workspaces.
 */
export function isNonProjectDir(dir, { homeDir = homedir(), tempDir = tmpdir(), env = process.env } = {}) {
  const raw = String(dir || "").trim();
  if (!raw) return true;
  const abs = safeRealpath(raw);
  if (dirname(abs) === abs) return true;

  const norm = normalizeForPrefix(abs);
  const exactDeny = new Set();
  for (const p of [homeDir, tempDir, process.platform !== "win32" ? "/tmp" : "", env?.TMPDIR, env?.TEMP, env?.TMP]) {
    const cleaned = String(p || "").trim();
    if (cleaned) exactDeny.add(normalizeForPrefix(cleaned));
  }
  if (exactDeny.has(norm)) return true;

  if (homeDir) {
    const geminiDir = join(homeDir, ".gemini");
    for (const sub of ["antigravity", "antigravity-ide", "antigravity-cli", "scratch"]) {
      if (isWithinOrEqual(norm, normalizeForPrefix(join(geminiDir, sub)))) {
        return true;
      }
    }
  }
  return false;
}

function findExistingProjectKeyByRoot(projectsDir, project) {
  if (!projectsDir || !project || !existsSync(projectsDir)) return "";
  const targetRoots = new Set(
    [project.sharedRoot, project.repoRoot].filter(Boolean).map(normalizeForPrefix),
  );
  if (targetRoots.size === 0) return "";

  let entries = [];
  try {
    entries = readdirSync(projectsDir).sort();
  } catch {
    return "";
  }

  let bestKey = "";
  let bestTs = -1;
  for (const entry of entries) {
    if (!entry || entry.startsWith(".")) continue;
    const entryDir = join(projectsDir, entry);
    try {
      const dirStat = lstatSync(entryDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const metaFile = join(entryDir, ".project.json");
      if (!existsSync(metaFile) || lstatSync(metaFile).isSymbolicLink()) continue;
      const meta = JSON.parse(readFileSync(metaFile, "utf8"));
      if (!meta || typeof meta !== "object") continue;

      const metaRoots = [meta.sharedRoot, meta.repoRoot].filter(Boolean).map(normalizeForPrefix);
      if (!metaRoots.some((r) => targetRoots.has(r))) continue;

      const ts = Math.max(
        Date.parse(meta.updatedAt || "") || 0,
        Number(meta.lastExtractAt || 0),
        Number(meta.lastMcpWriteAt || 0),
        Number(meta.lastDreamAt || 0),
      );
      if (!bestKey || ts > bestTs) {
        bestKey = entry;
        bestTs = ts;
      }
    } catch {
      // Ignore unreadable or malformed metadata entries.
    }
  }
  return bestKey;
}

/**
 * Resolve a stable project identifier so subdirectories and Git worktrees of the same
 * repository share the exact same project memory folder.
 *
 * Returns `null` when neither `cwd` nor `workspacePaths` supplies a workspace path
 * (projectless session), never silently falling back to `process.cwd()` (which for
 * hooks, MCP servers, and sidecars is the plugin's own directory).
 *
 * When `projectsDir` is provided and the computed key directory does not exist yet,
 * falls back to reusing an existing project directory whose `.project.json` matches
 * the same `sharedRoot` or `repoRoot` (preserving continuity across `git remote add`,
 * remote renames, or SSH host-alias changes without moving files).
 */
export function resolveProject(cwd, workspacePaths = [], { projectsDir = "" } = {}) {
  const rawCandidates = [];
  if (typeof cwd === "string" && cwd.trim()) rawCandidates.push(cwd.trim());
  if (Array.isArray(workspacePaths)) {
    for (const p of workspacePaths) {
      if (typeof p === "string" && p.trim()) rawCandidates.push(p.trim());
    }
  }
  const candidate = rawCandidates.find((p) => !isNonProjectDir(p)) || "";
  if (!candidate) return null;

  const absDir = safeRealpath(candidate);
  const git = findGitInfo(absDir);
  let project;
  if (git) {
    const sharedName = (git.origin && repoNameFromOrigin(git.origin)) || basename(git.sharedRoot) || "repo";
    const identity = git.origin ? `git:${git.origin}` : `dir:${git.sharedRoot}`;
    project = {
      key: `${slugify(sharedName)}-${shortHash(identity)}`,
      name: sharedName,
      repoRoot: git.repoRoot,
      sharedRoot: git.sharedRoot,
      gitOrigin: git.origin || "",
      cwd: absDir,
    };
  } else {
    const displayName = basename(absDir) || "root";
    project = {
      key: `${slugify(displayName)}-${shortHash(`dir:${absDir}`)}`,
      name: displayName,
      repoRoot: absDir,
      sharedRoot: absDir,
      gitOrigin: "",
      cwd: absDir,
    };
  }

  if (projectsDir && !existsSync(join(projectsDir, project.key))) {
    const reusedKey = findExistingProjectKeyByRoot(projectsDir, project);
    if (reusedKey) {
      return { ...project, key: reusedKey };
    }
  }

  return project;
}

function normalizeForPrefix(p) {
  return normalizePathCase(safeRealpath(p).replace(/[\\/]+$/, ""));
}

/**
 * Check whether a project falls under any configured `excludePaths` prefix.
 */
export function isExcludedWorkspace(project, excludePaths = []) {
  if (!project || !Array.isArray(excludePaths) || excludePaths.length === 0) return false;
  const targets = [project?.cwd, project?.repoRoot, project?.sharedRoot].filter(Boolean).map(normalizeForPrefix);
  return excludePaths.some((prefix) => {
    const raw = String(prefix || "").trim();
    if (!raw) return false;
    const clean = normalizeForPrefix(raw);
    if (!clean) return false;
    return targets.some((t) => {
      if (t === clean) return true;
      const rel = relative(clean, t);
      return Boolean(rel) && !/^\.\.(?:[\\/]|$)/.test(rel) && !isAbsolute(rel);
    });
  });
}
