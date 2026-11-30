import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_LOG_BYTES = 2 * 1024 * 1024;

export function createLogger(logFile, component, { debug = false } = {}) {
  async function write(level, event, details = undefined) {
    if (level === "debug" && !debug) return;
    try {
      await mkdir(dirname(logFile), { recursive: true, mode: 0o700 });
      try {
        const info = await stat(logFile);
        if (info.size > MAX_LOG_BYTES) {
          await rename(logFile, `${logFile}.1`).catch(() => {});
        }
      } catch {
        // File does not exist yet.
      }
      const entry = {
        ts: new Date().toISOString(),
        level,
        component,
        event,
        ...(details && Object.keys(details).length > 0 ? { details } : {}),
      };
      await appendFile(logFile, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    } catch {
      // Logging errors must never fail hooks or workers.
    }
  }

  return {
    debug: (event, details) => write("debug", event, details),
    info: (event, details) => write("info", event, details),
    warn: (event, details) => write("warn", event, details),
    error: (event, error, details = {}) =>
      write("error", event, {
        ...details,
        errorName: error?.name || "Error",
        errorMessage: String(error?.message || error || "unknown").slice(0, 300),
      }),
  };
}
