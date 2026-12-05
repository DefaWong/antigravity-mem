---
name: memory-status
description: Check antigravity-mem plugin health, active settings, stored Markdown memory files, pending extraction queue, Auto Dream readiness, and recent hook/MCP logs.
disable-model-invocation: true
---

# Memory Status

Inspect `antigravity-mem` health and diagnostics for the active workspace in a single MCP call.

## Steps

1. Call `memory_status(cwd="<active workspace path>")` on the `antigravity-mem_memory` MCP server (omit `cwd` in projectless sessions with no active workspace).
   - Do **NOT** run `cli.mjs`, shell scripts, or inspect plugin source files.
2. Reply concisely with:
   - **Health & Storage**: `healthy`, `version`, `extractionMode`, `sidecar` status (`alive`, `pid`), `warnings` (highlight prominently if non-empty!), `dataDir`, whether `config.json` exists, and key active settings (`backend`, `extractModel`, `dreamModel`, `notifyBackgroundSaves`, `dreamThreshold`).
   - **Memory Footprint**: `USER.md` line count, current project key, `MEMORY.md` line count, and listed `topics/*.md` files.
   - **Queue & Maintenance**: `pendingBatchesCount` / `pendingTurnsCount` (mention `/memory-sync` if pending batches exist), `lastExtractAt` vs `lastMcpWriteAt`, `sessionsSinceDream`, and `dreamDue` (mention `/memory-dream` if due).
   - **Recent Events**: briefly highlight the most recent hook/sidecar/MCP events or any warnings/errors from `recentEvents`.
