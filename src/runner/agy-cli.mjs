import { spawn, spawnSync } from "node:child_process";

const MAX_ARGV_PROMPT_BYTES = 90_000;
let cachedAgyBin;

export function findAgyBinary() {
  if (cachedAgyBin !== undefined) return cachedAgyBin;
  const check = spawnSync("which", ["agy"], { encoding: "utf8", timeout: 2000 });
  if (check.status === 0 && check.stdout.trim()) {
    cachedAgyBin = check.stdout.trim();
    return cachedAgyBin;
  }
  cachedAgyBin = "";
  return "";
}

export function isAgyCliAvailable() {
  return Boolean(findAgyBinary());
}

/**
 * Fallback runner via headless `agy -p --output-format json`.
 * Sets ANTIGRAVITY_MEM_DISABLE=1 in the subprocess env to prevent recursion.
 * Streams prompts over stdin when large to avoid OS argument-length limits, and
 * concatenates raw stdout/stderr Buffers before UTF-8 decoding to preserve multi-byte characters.
 */
export async function runViaAgyCli({ prompt, model, config = {}, env = process.env, binOverride = "" }) {
  const bin = binOverride || findAgyBinary();
  if (!bin) throw new Error("agy CLI binary not found in PATH");

  const promptBytes = Buffer.byteLength(String(prompt || ""), "utf8");
  const useStdin = promptBytes > MAX_ARGV_PROMPT_BYTES;
  const args = useStdin ? ["-p", "--output-format", "json"] : ["-p", prompt, "--output-format", "json"];
  if (model) args.push("--model", model);

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      env: { ...env, ANTIGRAVITY_MEM_DISABLE: "1" },
      stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"],
    });

    if (useStdin && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(prompt, "utf8");
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`agy -p timed out after ${config.runnerTimeoutMs}ms`));
    }, config.runnerTimeoutMs || 90_000);

    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code !== 0) {
        reject(new Error(`agy -p exited ${code}: ${stderr.trim().slice(0, 300)}`));
        return;
      }
      const trimmed = stdout.trim();
      try {
        const envelope = JSON.parse(trimmed);
        const text =
          envelope?.result ??
          envelope?.response ??
          envelope?.text ??
          envelope?.content ??
          envelope?.message ??
          trimmed;
        resolve(typeof text === "string" ? text : JSON.stringify(text));
      } catch {
        resolve(trimmed);
      }
    });
  });
}
