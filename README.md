# antigravity-mem

Lightweight, local-first, zero-dependency Markdown auto-memory & Auto Dream plugin for **Google Antigravity** — inspired by Claude Code Auto Memory + Auto Dream, with Codex v2 anti-overgeneralization discipline.

- **Zero external API keys & zero external databases** — reuses Antigravity's own agent loop natively (Antigravity Desktop App via Flash subagent + local MCP; `agy` CLI via silent detached `agy -p`)
- **Zero npm dependencies** (pure Node.js ESM `.mjs`, Node 20+)
- **Plain Markdown source of truth** under `~/.antigravity-mem/` (Obsidian / VS Code / Git friendly)
- **Hook + Rules + Scoped Local MCP**:
  - `SessionStart`: instant local injection of `user.md` + `MEMORY.md` index (and the topic file list)
  - `PreInvocation`: per-turn **relevant topic recall** — on each new user request, a zero-model lexical ranker (identifier tokens + CJK bigrams, normalized BM25, relevance floor) injects up to 3 matching `topics/*.md` sections with staleness notes, never repeating a section within a conversation; plus post-compaction index re-injection
  - `rules/AGENTS.md`: teaches the agent when to recall topics on demand and when to proactively persist durable memory
  - `mcp_config.json` (`src/mcp-server.mjs`): zero-dependency Stdio MCP server strictly scoped to `~/.antigravity-mem/` (`memory_read`, `memory_search`, `memory_write`, `memory_delete`, `memory_status`, `memory_dream_snapshot`) with automatic secret redaction
  - Extraction input includes a condensed **tool-activity digest** (commands + exit codes + short output excerpts, file paths touched, answers to agent questions) so infra access, working commands, and failure→fix pitfalls that only appear in tool calls are captured
  - Silent background saves (extraction / Auto Dream) queue a one-time notice that the next user turn surfaces, so the user learns what was written and can correct it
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
│   ├── MEMORY.md                    # Short always-relevant facts + auto-generated "## Topic Index"; injected at SessionStart (<= 200 lines / 20KB)
│   ├── .project.json                # Metadata & Auto Dream counters
│   └── topics/*.md                  # One focused subject per file, each with a one-line `description` in frontmatter
└── .state/                          # Cursors, pending queues, locks, internal session guard, logs, pre-Dream snapshots
```

### Memory model

- **One subject per topic file.** A topic is a small self-describing Markdown file:

  ```markdown
  ---
  description: pnpm 12 vs lockfile pnpm 9; use npx pnpm@9
  ---

  ## pnpm version mismatch
  ...
  ```

- **The index maintains itself.** `MEMORY.md`'s `## Topic Index` is regenerated from the topic files' descriptions on every write or delete, so it can never drift from, or lose track of, what is stored. Existing hand-written index lines are reused as descriptions until a topic gets its own.
- **Background extraction only adds.** It can create or append to topics and append bullets to `MEMORY.md` (under `## Recent Additions`) and `user.md`; whole-file rewrites and deletions are reserved for Auto Dream, which snapshots first.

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
  "dreamMinSessions": 5,
  "extractToolActivity": true,
  "notifyBackgroundSaves": true,
  "recall": { "enabled": true, "maxItems": 3, "maxItemChars": 1500, "maxTotalChars": 4500, "minScore": 1.0 }
}
```
