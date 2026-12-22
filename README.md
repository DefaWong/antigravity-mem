# antigravity-mem

Lightweight, local-first, zero-dependency Markdown auto-memory & Auto Dream plugin for **Google Antigravity** — inspired by Claude Code Auto Memory + Auto Dream, with Codex v2 anti-overgeneralization discipline.

- **Zero external API keys, zero CLI setup, zero external databases** — powered by a built-in **Antigravity Sidecar Worker** (`sidecars/worker/`):
  - Auto-starts automatically alongside the plugin in **Antigravity Desktop App** (`headless:sidecar` mode), reusing the host Language Server's `ConversationService` (`flash` / `flash_lite`) with fast silent background extraction (typically a few seconds), automatic Auto Dream consolidation, zero chat interruption, and instant temp-session cleanup (`DeleteConversation`, zero residue)
  - When the Sidecar is not running (e.g. Antigravity CLI/IDE or during a temporary circuit-breaker cooldown), seamlessly degrades to zero-interruption **`pending-queue`** mode: `Stop` quietly queues redacted turns into `.state/pending/` (auto-digested on the next Sidecar run, or manually via `/memory-sync`)
- **Zero npm dependencies** (pure Node.js ESM `.mjs`, Node 20+)
- **Plain Markdown source of truth** under `~/.antigravity-mem/` (Obsidian / VS Code / Git friendly)
- **Sidecar + Hooks + Rules + Scoped Local MCP**:
  - `sidecars/worker`: lightweight background daemon holding `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` strictly in memory (never written to disk), publishing a secret-free liveness heartbeat to `.state/sidecar.json` and draining `.state/jobs/` via `fs.watch` + fallback polling with dead-PID crash recovery
  - `SessionStart`: instant local injection of `USER.md` + `MEMORY.md` index (deduplicating already-indexed topics); automatically dispatches silent Auto Dream when due in `headless:sidecar` mode (or attaches a non-intrusive `Auto Dream Ready` note when offline). In projectless sessions (no workspace, or home / temp / Antigravity app directories), injects `USER.md` only (`<antigravity-mem scope="user">`) and never falls back to the plugin directory.
  - `PreInvocation`: per-turn **relevant topic recall** — on each new user request, a zero-model lexical ranker (acronym-safe camelCase identifier tokens, version normalization, particle-aware CJK bigrams with bridge-bigram capping, concept-deduplicated BM25 with section-scoped metadata, query-length-aware relevance floor, suppressed-topic cutoff anchoring, and per-file cap `maxPerFile`) injects up to 3 matching `topics/*.md` sections with staleness notes, skipping topics already read or written in the current compaction epoch and never repeating a section within a conversation; plus post-compaction index re-injection and optional one-time background save notices (`notifyBackgroundSaves`, off by default)
  - `rules/AGENTS.md`: teaches the agent when to recall topics on demand, when to proactively persist durable memory (infra, build/release/deploy workflows, debugging pitfalls, architecture & user-confirmed UX conventions, and follow-up revisions), and how to write bilingual descriptions for reliable recall
  - `mcp_config.json` (`src/mcp-server.mjs`): zero-dependency Stdio MCP server strictly scoped to `~/.antigravity-mem/` (`memory_read`, `memory_search`, `memory_write`, `memory_delete`, `memory_status`, `memory_dream_snapshot`) with CJK/camelCase-aware BM25 search, automatic secret redaction and tag escaping, explicit `batchId`/`batchIds` pending clearing, governance hints, and backlog warnings
  - Extraction input includes a condensed **tool-activity digest** (commands + exit codes + short output excerpts, including completed background tasks, file paths touched, and answers to agent questions) so infra access, working commands, and failure→fix pitfalls that only appear in tool calls are captured
  - `Stop`: zero-interruption — checks fine-grained `memory_write` coverage (user-only writes and mid-turn writes followed by further work don't drop project extraction); in projectless sessions, skips routine turns and only triggers user-only (`USER.md`) extraction on explicit "remember" intent; enqueues silent jobs to the Sidecar when active, or quietly saves redacted pending batches into `.state/pending/` with automatic TTL/count hygiene

## Slash Commands

- `/memory` — Inspect, search, remember, or forget stored memories (also auto-invocable by the agent)
- `/memory-status` — One-call plugin health, Sidecar status, extraction mode, backlog warnings, memory file stats, pending queue count, Auto Dream readiness, and recent logs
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
└── .state/                          # Sidecar heartbeat & jobs queue, cursors, pending queue, locks, internal session guard, logs, pre-Dream snapshots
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
- **Background extraction only adds.** It can create or append to topics and append bullets to `MEMORY.md` (under `## Recent Additions`) and `USER.md`; whole-file rewrites and deletions are reserved for Auto Dream, which snapshots first, enforces an anti-wipeout pre-write guard under lock, and keeps global `USER.md` read-only during project consolidation.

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
  "batchTurns": 4,
  "deepWorkSteps": 10,
  "dreamEnabled": true,
  "dreamMinHours": 24,
  "dreamMinSessions": 5,
  "extractToolActivity": true,
  "notifyBackgroundSaves": false,
  "recall": { "enabled": true, "maxItems": 3, "maxPerFile": 2, "maxItemChars": 1500, "maxTotalChars": 4500, "minScore": 1.25 }
}
```
