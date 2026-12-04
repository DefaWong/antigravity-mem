import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function normalizePathCase(filePath) {
  return process.platform === "win32" ? String(filePath).toLowerCase() : String(filePath);
}

export function isEntrypoint(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return normalizePathCase(realpathSync(argv1)) === normalizePathCase(realpathSync(fileURLToPath(metaUrl)));
  } catch {
    return normalizePathCase(resolve(argv1)) === normalizePathCase(fileURLToPath(metaUrl));
  }
}

export function isPidAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but is owned by another user; ESRCH means dead.
    return err?.code === "EPERM";
  }
}
