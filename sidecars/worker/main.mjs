#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { startSidecarWorker } from "../../src/sidecar-worker.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
let version = "";
try {
  const pkg = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf8"));
  version = String(pkg?.version || "");
} catch {
  version = "";
}

startSidecarWorker({ version }).catch((err) => {
  process.stderr.write(`[antigravity-mem/worker] fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
