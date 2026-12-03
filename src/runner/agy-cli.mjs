import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const MAX_ARGV_PROMPT_BYTES = 90_000;
const DESKTOP_TIER_ALIASES = new Set(["flash", "flash_lite", "pro", "inherit", "auto"]);
const SAFE_CONVERSATION_ID = /^[a-zA-Z0-9._-]{4,120}$/;
const CLEANUP_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;

let cachedAgyBin;

export function resetAgyBinaryCache() {
  cachedAgyBin = undefined;
}

export function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findAgyBinary({ extraCandidates = null, skipWhich = false } = {}) {
  if (!extraCandidates && !skipWhich && cachedAgyBin !== undefined) return cachedAgyBin;
  if (!skipWhich) {
    const check = spawnSync("which", ["agy"], { encoding: "utf8", timeout: 2000 });
    const found = check.status === 0 ? check.stdout.trim() : "";
    if (isExecutableFile(found)) {
      if (!extraCandidates) cachedAgyBin = found;
      return found;
    }
  }
  // Antigravity Desktop hook subprocesses may have a minimal PATH that omits ~/.local/bin or Homebrew.
  const home = homedir();
  const fallbacks = extraCandidates || [
    join(home, ".antigravity-mem", "bin", "agy"),
    join(home, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate)) {
      if (!extraCandidates && !skipWhich) cachedAgyBin = candidate;
      return candidate;
    }
  }
  if (!extraCandidates && !skipWhich) cachedAgyBin = "";
  return "";
}

export function isAgyCliAvailable() {
  return Boolean(findAgyBinary());
}

/**
 * Resolve the `--model` flag for `agy` CLI:
 * - Honors explicit `config.agyModel` first.
 * - Ignores Desktop tier aliases (`flash`, `flash_lite`, `pro`, `inherit`, `auto`) which `agy --model` rejects,
 *   letting the CLI use its configured default model.
 */
export function resolveAgyCliModel(model, config = {}) {
  const explicit = String(config?.agyModel || "").trim();
  if (explicit) return explicit;
  const candidate = String(model || "").trim();
  if (!candidate || DESKTOP_TIER_ALIASES.has(candidate.toLowerCase())) return "";
  return candidate;
}

export function classifyAgyError(message) {
  const msg = String(message || "");
  const authFailure =
    /authentication required|not authenticated|please sign in|sign.?in required|login required|unauthorized|invalid_grant|token expired|keyring/i.test(
      msg,
    );
  const modelFailure = /invalid model selection|not recognized as a known model/i.test(msg);
  return { authFailure, modelFailure };
}

function parseAgyJsonOutput(raw, streamMode) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    return { text: "", conversationId: "", error: "" };
  }

  if (streamMode) {
    let conversationId = "";
    let resultPayload = null;
    for (const line of trimmed.split("\n")) {
      const clean = line.trim();
      if (!clean) continue;
      try {
        const obj = JSON.parse(clean);
        if (obj?.conversation_id && !conversationId) conversationId = String(obj.conversation_id);
        if (obj?.event === "result" && obj.result) {
          resultPayload = obj.result;
          if (obj.result.conversation_id) conversationId = String(obj.result.conversation_id);
        }
      } catch {
        // ignore non-JSON progress lines
      }
    }
    if (resultPayload) {
      const status = String(resultPayload.status || "").toUpperCase();
      if (status === "ERROR" || resultPayload.error) {
        return {
          text: "",
          conversationId,
          error: String(resultPayload.error || "agy stream-json returned ERROR"),
        };
      }
      const text =
        resultPayload.response ??
        resultPayload.result ??
        resultPayload.text ??
        resultPayload.content ??
        "";
      return {
        text: typeof text === "string" ? text : JSON.stringify(text),
        conversationId,
        error: "",
      };
    }
    return { text: trimmed, conversationId, error: "" };
  }

  try {
    const envelope = JSON.parse(trimmed);
    const conversationId = String(envelope?.conversation_id || "").trim();
    const status = String(envelope?.status || "").toUpperCase();
    if (status === "ERROR" || envelope?.error) {
      return {
        text: "",
        conversationId,
        error: String(envelope?.error || "agy -p returned ERROR"),
      };
    }
    const text =
      envelope?.result ??
      envelope?.response ??
      envelope?.text ??
      envelope?.content ??
      envelope?.message ??
      trimmed;
    return {
      text: typeof text === "string" ? text : JSON.stringify(text),
      conversationId,
      error: "",
    };
  } catch {
    return { text: trimmed, conversationId: "", error: "" };
  }
}

export async function cleanupAgyConversation(bin, conversationId, env = process.env, logger = null) {
  const id = String(conversationId || "").trim();
  if (!bin || !id || !SAFE_CONVERSATION_ID.test(id)) return false;

  return new Promise((resolve) => {
    const child = spawn(bin, ["conversations", "clean", "--yes", id], {
      cwd: tmpdir(),
      env: { ...env, ANTIGRAVITY_MEM_DISABLE: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const stderrChunks = [];
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve(false);
    }, CLEANUP_TIMEOUT_MS);

    child.stderr?.on("data", (chunk) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      logger?.warn?.("agy_cleanup_failed", { conversationId: id, err: err?.message });
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim().slice(0, 200);
        logger?.warn?.("agy_cleanup_nonzero", { conversationId: id, code, stderr });
        resolve(false);
        return;
      }
      resolve(true);
    });
  });
}

/**
 * Headless runner via `agy` CLI (`--output-format json` / `--input-format stream-json`).
 * - Sets ANTIGRAVITY_MEM_DISABLE=1 and runs in `tmpdir()` to prevent recursion and workspace scans.
 * - Maps/omits Desktop tier aliases (`flash`/`pro`) so `agy --model` never fails on default config.
 * - Uses `--disable-slash-commands` and `--effort low` by default for fast, predictable JSON output.
 * - Streams oversized prompts via official `--input-format stream-json --output-format stream-json`.
 * - Automatically deletes its temporary CLI conversation via `agy conversations clean --yes <id>`.
 */
export async function runViaAgyCli({
  prompt,
  model,
  config = {},
  env = process.env,
  binOverride = "",
  logger = null,
}) {
  const bin = binOverride || findAgyBinary();
  if (!bin) throw new Error("agy CLI binary not found in PATH");

  const promptStr = String(prompt || "");
  const promptBytes = Buffer.byteLength(promptStr, "utf8");
  const useStdin = promptBytes > MAX_ARGV_PROMPT_BYTES;
  const timeoutMs = Number(config.runnerTimeoutMs || 90_000);
  const timeoutSecs = Math.max(5, Math.floor(timeoutMs / 1000));
  const resolvedModel = resolveAgyCliModel(model, config);
  const effort = config.agyEffort === undefined ? "low" : String(config.agyEffort || "").trim();

  const args = useStdin
    ? ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"]
    : ["--output-format", "json", "--disable-slash-commands"];
  if (effort) args.push("--effort", effort);
  if (resolvedModel) args.push("--model", resolvedModel);
  args.push("--print-timeout", `${timeoutSecs}s`);
  if (!useStdin) args.push("-p", promptStr);

  const rawResult = await new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: tmpdir(),
      env: { ...env, ANTIGRAVITY_MEM_DISABLE: "1" },
      stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"],
    });

    if (useStdin && child.stdin) {
      child.stdin.on("error", () => {});
      const ndjson = `${JSON.stringify({ event: "user", message: { content: promptStr } })}\n`;
      child.stdin.end(ndjson, "utf8");
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;
    let killTimer = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(payload);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore kill errors
      }
      // Wait briefly for graceful exit so buffered stdout (including stream-json `init` conversation_id)
      // reaches the unified cleanup path; force-kill and settle if the child ignores SIGTERM.
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish({
          code: null,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          timedOut: true,
        });
      }, KILL_GRACE_MS);
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(err);
    });
    child.on("close", (code) => {
      finish({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });
  });

  const parsed = parseAgyJsonOutput(rawResult.stdout, useStdin);
  if (parsed.conversationId && !config.keepInternalConversations) {
    await cleanupAgyConversation(bin, parsed.conversationId, env, logger).catch(() => {});
  }

  if (rawResult.timedOut) {
    throw new Error(`agy -p timed out after ${timeoutMs}ms`);
  }
  if (rawResult.code !== 0) {
    const detail = (parsed.error || rawResult.stderr || rawResult.stdout).trim().slice(0, 300);
    throw new Error(`agy -p exited ${rawResult.code}: ${detail}`);
  }
  if (parsed.error) {
    throw new Error(`agy -p error: ${parsed.error.slice(0, 300)}`);
  }
  return parsed.text;
}
