# antigravity-mem

Lightweight, local-first, zero-dependency Markdown auto-memory & Auto Dream plugin for **Google Antigravity** — inspired by Claude Code Auto Memory + Auto Dream, with Codex v2 anti-overgeneralization discipline.

- **Zero external API keys & zero external databases** — reuses Antigravity's own agent loop natively (Antigravity Desktop App via Flash subagent + local MCP; `agy` CLI via silent detached `agy -p`)
- **Zero npm dependencies** (pure Node.js ESM `.mjs`, Node 20+)
- **Plain Markdown source of truth** under `~/.antigravity-mem/` (Obsidian / VS Code / Git friendly)
- **Hook + Rules + Scoped Local MCP**:
  - `SessionStart` / `PreInvocation`: instant (<10ms) local Markdown recall & post-compaction re-injection
  - `rules/AGENTS.md`: teaches the agent when to recall topics on demand and when to proactively persist durable memory
  - `mcp_config.json` (`src/mcp-server.mjs`): zero-dependency Stdio MCP server strictly scoped to `~/.antigravity-mem/` (`memory_read`, `memory_search`, `memory_write`, `memory_delete`, `memory_status`, `memory_dream_snapshot`) with automatic secret redaction
  - `Stop`: smart fallback — skips if the model already called `memory_write` this turn; otherwise triggers silent `agy -p` (CLI) when available, or queues pending turns (and optionally launches a non-blocking background `flash` subagent in Desktop App when `stopFallback: true`) when turns accumulate or explicit remember cues appear

## Slash Commands

- `/memory` — Inspect, search, remember, or forget stored memories (also auto-invocable by the agent)
- `/memory-status` — One-call plugin health, memory file stats, pending queue count, Auto Dream readiness, and recent logs
- `/memory-sync` — Extract durable memories from queued pending turns (ideal when `stopFallback: false`) and clear processed batches
- `/memory-dream` — Run Auto Dream consolidation with automatic rollback snapshot backup

## Storage Layout (`~/.antigravity-mem/`)

Override with `ANTIGRAVITY_MEM_DATA_DIR`.

```text
~/.antigravity-mem/
├── config.json                      # Optional overrides
├── user.md                          # Cross-project personal preferences & workflow habits
├── projects/<repo-slug>-<hash8>/
│   ├── MEMORY.md                    # Concise index auto-injected at SessionStart (<= 200 lines / 20KB)
│   ├── .project.json                # Metadata & Auto Dream counters
│   └── topics/*.md                  # Detailed notes loaded on demand (debugging.md, architecture.md, ...)
└── .state/                          # Cursors, pending queues, locks, internal session guard, logs, pre-Dream snapshots
```

## Quick Start

```bash
# 1. Run unit tests
npm test

# 2. Symlink into ~/.gemini/config/plugins/antigravity-mem
node ./src/cli.mjs install

# 3. Check status & diagnostics
node ./src/cli.mjs status
node ./src/cli.mjs doctor
```

Uninstall (preserves `~/.antigravity-mem/`):

```bash
node ./src/cli.mjs uninstall
```

## Optional Configuration (`~/.antigravity-mem/config.json`)

No configuration is needed out of the box. Override any defaults if desired:

```json
{
  "extractModel": "flash",
  "dreamModel": "flash",
  "stopFallback": false,
  "dreamHintOnSessionStart": true,
  "batchTurns": 4,
  "dreamMinHours": 24,
  "dreamMinSessions": 5
}
```
