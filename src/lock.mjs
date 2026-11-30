import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeName(name) {
  return String(name || "default").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but is owned by another user; ESRCH means dead.
    return err?.code === "EPERM";
  }
}

async function readOwner(ownerFile) {
  try {
    const parsed = JSON.parse(await readFile(ownerFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Acquire an atomic directory lock with owner verification and heartbeat refresh.
 * Prevents reclaiming locks still held by a live runner and prevents a former holder
 * from deleting another process's lock in `finally`.
 */
export async function withLock(locksDir, name, fn, { waitMs = 3000, staleMs = 120_000 } = {}) {
  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  const lockPath = join(locksDir, `${safeName(name)}.lock`);
  const ownerFile = join(lockPath, "owner.json");
  const myToken = randomUUID();
  const deadline = Date.now() + waitMs;

  while (true) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      await writeFile(
        ownerFile,
        JSON.stringify({ pid: process.pid, token: myToken, acquiredAt: Date.now() }),
        { encoding: "utf8", mode: 0o600 },
      );
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const info = await stat(lockPath);
        const ageMs = Date.now() - info.mtimeMs;
        const owner = await readOwner(ownerFile);
        const ownerPid = Number(owner?.pid || 0);
        const deadOwner = ownerPid > 0 && !isPidAlive(ownerPid);
        // Reclaim only if the owning process is definitely dead, OR no owner record exists
        // and the lock has aged past staleMs, OR even a live owner failed to heartbeat for staleMs * 2.
        const reclaimable =
          (deadOwner && ageMs > 1000) ||
          (!owner && ageMs > staleMs) ||
          (ageMs > staleMs * 2);

        if (reclaimable) {
          await rm(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return { acquired: false, value: undefined };
      await sleep(50);
    }
  }

  // Heartbeat keeps mtime fresh while a slow model call is actively holding the lock.
  const heartbeatIntervalMs = Math.max(2000, Math.min(15_000, Math.floor(staleMs / 4)));
  const heartbeat = setInterval(() => {
    const now = new Date();
    utimes(lockPath, now, now).catch(() => {});
  }, heartbeatIntervalMs);
  heartbeat.unref?.();

  try {
    const value = await fn();
    return { acquired: true, value };
  } finally {
    clearInterval(heartbeat);
    // Only remove the lock directory if we still own it.
    const currentOwner = await readOwner(ownerFile);
    if (!currentOwner || currentOwner.token === myToken) {
      await rm(lockPath, { recursive: true, force: true }).catch(() => {});
    }
  }
}
