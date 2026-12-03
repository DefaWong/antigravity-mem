# antigravity-mem

Lightweight, local-first, zero-dependency Markdown auto-memory & Auto Dream plugin for **Google Antigravity** — inspired by Claude Code Auto Memory + Auto Dream, with Codex v2 anti-overgeneralization discipline.

- **Zero external API keys & zero external databases** — **automatic dual-mode compatibility**:
  - When a usable **`agy` CLI** is detected locally (`which agy`, `~/.local/bin/agy`, `/opt/homebrew/bin/agy`, or `~/.antigravity-mem/bin/agy`), automatically runs in **100% silent `headless:agy-cli` mode** (detached background extraction + automatic Auto Dream + instant temp-session cleanup via `agy conversations clean --yes <id>`, sharing Antigravity's native keyring login with 0 chat interruption and 0 session residue)
  - When `agy` CLI is absent or temporarily unavailable/unauthenticated (automatic circuit-breaker handoff), seamlessly falls back to **zero-interruption `desktop-inline` mode** (no post-turn continuations, no noisy subagent popups)
- **Zero npm dependencies** (pure Node.js ESM `.mjs`, Node 20+)
- **Plain Markdown source of truth** under `~/.antigravity-mem/` (Obsidian / VS Code / Git friendly)
- **Hook + Rules + Scoped Local MCP**:
  - `SessionStart`: instant local injection of `USER.md` + `MEMORY.md` index (deduplicating already-indexed topics) + non-intrusive `Auto Dream Ready` note (or opt-in maintenance hints when `inlineSync` is disabled)
  - `PreInvocation`: per-turn **relevant topic recall** — on each new user request, a zero-model lexical ranker (identifier tokens + CJK bigrams with compound-phrase awareness, normalized BM25, relevance floor) injects up to 3 matching `topics/*.md` sections with staleness notes, never repeating a section within a conversation; plus **zero-interruption inline sync** (desktop-inline mode only: silently folds any missed pending batches into the next user turn, atomically claimed with retry cooldown; with a headless backend the background worker digests queued batches alongside its next extraction instead), **in-turn anti-forget nudge** (once per deep multi-step turn before the final reply; a turn that was nudged is not queued again merely for being deep), and post-compaction index re-injection
  - `rules/AGENTS.md`: teaches the agent when to recall topics on demand, when to proactively persist durable memory (infra, build/release/deploy workflows, debugging pitfalls, architecture & user-confirmed UX conventions, and follow-up revisions), and how to write bilingual descriptions for reliable recall
  - `mcp_config.json` (`src/mcp-server.mjs`): zero-dependency Stdio MCP server strictly scoped to `~/.antigravity-mem/` (`memory_read`, `memory_search`, `memory_write`, `memory_delete`, `memory_status`, `memory_dream_snapshot`) with automatic secret redaction, multi-batch `batchIds` clearing (a bare `clearPending=true` only clears batches already handed to the agent; discarding the whole queue takes `memory_delete(scope="pending", all=true)`), append-governance hints, and extraction backlog warnings
  - Extraction input includes a condensed **tool-activity digest** (commands + exit codes + short output excerpts, including completed background tasks, file paths touched, and answers to agent questions) so infra access, working commands, and failure→fix pitfalls that only appear in tool calls are captured
  - Silent headless background saves (extraction / Auto Dream) queue a one-time notice that the next user turn surfaces, so the user learns what was written and can correct it
  - `Stop`: zero-interruption by default — checks fine-grained `memory_write` coverage (user-only writes and mid-turn writes followed by further work don't drop project extraction); dispatches silent detached `agy -p` / `conversation-api` / `openai-compat` when available, or in Desktop App quietly queues redacted pending batches for next-turn `inlineSync` (returning `{}` with zero interruption; optional `stopFallback`: `"off" | "explicit" | "smart" | "always"`, default `"off"`) with automatic TTL/count hygiene

## Slash Commands

- `/memory` — Inspect, search, remember, or forget stored memories (also auto-invocable by the agent)
- `/memory-status` — One-call plugin health, extraction mode, backlog warnings, memory file stats, pending queue count, Auto Dream readiness, and recent logs
- `/memory-sync` — Extract durable memories from queued pending turns and clear processed batches
- `/memory-dream` — Run Auto Dream consolidation with automatic rollback snapshot backup

## Storage Layout (`~/.antigravity-mem/`)

Override with `ANTIGRAVITY_MEM_DATA_DIR`.

```text
~/.antigravity-mem/
├── config.json                      # Optional overrides
├── USER.md                          # Cross-project personal preferences & workflow habits (legacy user.md auto-migrated)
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
- **Background extraction only adds.** It can create or append to topics and append bullets to `MEMORY.md` (under `## Recent Additions`) and `USER.md`; whole-file rewrites and deletions are reserved for Auto Dream, which snapshots first.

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
  "agyModel": "",
  "agyEffort": "low",
  "stopFallback": "off",
  "inlineSync": {
    "enabled": true,
    "nudgeMinInvocations": 8,
    "maxBatchesPerTurn": 3,
    "maxChars": 3600,
    "cooldownMinutes": 0,
    "retryCooldownMinutes": 10
  },
  "stopFallbackCooldownMinutes": 20,
  "smartDeepWorkSteps": 18,
  "smartBatchTurns": 6,
  "pendingHintOnSessionStart": true,
  "pendingHintMinBatches": 3,
  "pendingHintCooldownHours": 4,
  "pendingMaxAgeDays": 14,
  "pendingMaxBatches": 30,
  "dreamHintOnSessionStart": true,
  "batchTurns": 4,
  "dreamMinHours": 24,
  "dreamMinSessions": 5,
  "extractToolActivity": true,
  "notifyBackgroundSaves": true,
  "recall": { "enabled": true, "maxItems": 3, "maxItemChars": 1500, "maxTotalChars": 4500, "minScore": 1.0 }
}
```
