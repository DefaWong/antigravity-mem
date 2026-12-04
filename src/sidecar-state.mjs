import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readJsonSync } from "./store.mjs";

export const SIDECAR_HEARTBEAT_INTERVAL_MS = 15_000;
export const SIDECAR_STALE_MS = 45_000;
export const SIDECAR_POLL_INTERVAL_MS = 2_000;
export const SIDECAR_JOB_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function isPidAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Inspect the Sidecar worker heartbeat file (`~/.antigravity-mem/.state/sidecar.json`).
 * Never stores or reads LS addresses or CSRF tokens — those stay strictly inside Sidecar memory.
 */
export function readSidecarStateSync(paths, now = Date.now()) {
  const file = paths?.sidecarStateFile;
  if (!file || !existsSync(file)) {
    return { alive: false, ready: false, pid: 0, startedAt: 0, updatedAt: 0, ageMs: Infinity, version: "" };
  }
  const data = readJsonSync(file, null);
  if (!data || typeof data !== "object") {
    return { alive: false, ready: false, pid: 0, startedAt: 0, updatedAt: 0, ageMs: Infinity, version: "" };
  }
  const pid = Number(data.pid || 0);
  const startedAt = Number(data.startedAt || 0);
  const updatedAt = Number(data.updatedAt || 0);
  const ready = data.ready === true;
  const ageMs = updatedAt > 0 ? Math.max(0, now - updatedAt) : Infinity;
  const alive = Boolean(ready && pid > 0 && ageMs < SIDECAR_STALE_MS && isPidAlive(pid));
  return {
    alive,
    ready,
    pid,
    startedAt,
    updatedAt,
    ageMs,
    version: String(data.version || ""),
  };
}

export function isSidecarAvailable(paths, now = Date.now()) {
  return readSidecarStateSync(paths, now).alive;
}

/**
 * Atomically enqueue a job payload into `~/.antigravity-mem/.state/jobs/` for the running Sidecar worker.
 * Uses write-temp + rename so `fs.watch` never observes a partial JSON file.
 */
export function enqueueSidecarJob(paths, payload) {
  const jobsDir = paths.jobsDir || join(paths.stateDir, "jobs");
  mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  const stamp = `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  const tmpFile = join(jobsDir, `.tmp-${stamp}.json`);
  const finalFile = join(jobsDir, `job-${stamp}.json`);
  writeFileSync(tmpFile, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmpFile, finalFile);
  return finalFile;
}
