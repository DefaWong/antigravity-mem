import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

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

/**
 * Resolve a stable project identifier so subdirectories and Git worktrees of the same
 * repository share the exact same project memory folder.
 */
export function resolveProject(cwd, workspacePaths = []) {
  const candidate =
    (typeof cwd === "string" && cwd.trim()) ||
    (Array.isArray(workspacePaths) && workspacePaths.find((p) => typeof p === "string" && p.trim())) ||
    process.cwd();

  const absDir = safeRealpath(candidate);
  const git = findGitInfo(absDir);
  if (git) {
    const sharedName = (git.origin && repoNameFromOrigin(git.origin)) || basename(git.sharedRoot) || "repo";
    const identity = git.origin ? `git:${git.origin}` : `dir:${git.sharedRoot}`;
    return {
      key: `${slugify(sharedName)}-${shortHash(identity)}`,
      name: sharedName,
      repoRoot: git.repoRoot,
      sharedRoot: git.sharedRoot,
      gitOrigin: git.origin || "",
      cwd: absDir,
    };
  }

  const displayName = basename(absDir) || "root";
  return {
    key: `${slugify(displayName)}-${shortHash(`dir:${absDir}`)}`,
    name: displayName,
    repoRoot: absDir,
    sharedRoot: absDir,
    gitOrigin: "",
    cwd: absDir,
  };
}

function normalizeForPrefix(p) {
  const normalized = safeRealpath(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Check whether a project falls under any configured `excludePaths` prefix.
 */
export function isExcludedWorkspace(project, excludePaths = []) {
  if (!Array.isArray(excludePaths) || excludePaths.length === 0) return false;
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
