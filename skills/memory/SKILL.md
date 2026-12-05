---
name: memory
description: Inspect, search, edit, remember, or forget local long-term memory managed by the antigravity-mem plugin (~/.antigravity-mem/). Use when the user asks what you remember, asks to remember or forget something explicitly, or wants to search or edit stored memories.
---

# Antigravity Memory

`antigravity-mem` stores plain Markdown memories under `~/.antigravity-mem/` (overridable via `ANTIGRAVITY_MEM_DATA_DIR`) and exposes a scoped local MCP server (`antigravity-mem_memory`) plus lifecycle hooks (`SessionStart`, `PreInvocation`, `Stop`).

Dedicated slash commands are also available for operational workflows:
- `/memory-status` — check plugin health, stored files, pending queue, and recent logs
- `/memory-sync` — extract queued pending conversation turns into Markdown memory
- `/memory-dream` — run Auto Dream consolidation with rollback snapshot backup

## MCP Tools (ALWAYS use these — do NOT run `cli.mjs` or inspect plugin source files)

Always pass the active workspace path as `cwd` (in projectless sessions with no active workspace, omit `cwd` and use `scope="user"` or `memory_search(includeAllProjects=true)`):
- `memory_status(cwd)` — complete one-call status & diagnostics (health, settings, file paths, line counts, topics, pending turns, Auto Dream readiness, and recent hook/MCP logs).
- `memory_read(scope="user" | "project" | "topic" | "pending", topic?, batchId?, cwd)` — read stored Markdown or queued pending turns.
- `memory_search(query, cwd, includeAllProjects?, limit?)` — fast local keyword search across memories.
- `memory_write(scope="user" | "project" | "topic", content, topic?, description?, mode="write" | "append", cwd, clearPending?, batchId?, batchIds?)` — atomic secret-redacted write. Pass explicit `batchId`/`batchIds` with `clearPending=true` to clear processed pending batches. For `scope="topic"`, pass a one-line `description`; the `## Topic Index` in `MEMORY.md` is regenerated from topic descriptions automatically.
- `memory_delete(scope="user" | "project" | "topic" | "pending", topic?, matchText?, batchId?, batchIds?, all?, cwd)` — delete a topic file, clear pending batches (named `batchId`/`batchIds`, or `all=true` only when the user explicitly asks to discard the whole queue), or remove matching lines.
- `memory_dream_snapshot(cwd, complete?)` — create a rollback backup before Auto Dream (`complete=false`) and mark completion after (`complete=true`).

## Common Actions

- **Inspect / Recall**: Read `user`, `project`, or a specific `topic` via `memory_read`, or locate facts via `memory_search`.
- **Remember**: Save project knowledge to `scope="topic"` — one focused subject per file with a one-line `description` in the user's primary language plus key English commands/identifiers for bilingual recall (new subject → new small topic; same subject → `mode="append"` and refresh `description` if coverage expands). Sync existing topics when follow-up turns revise workflows or UX conventions. Keep only short always-relevant facts (`<= 180` lines) in `scope="project"` and cross-project preferences in `scope="user"`, preferring `mode="append"`. Preserve still-valid entries when using `mode="write"`, never edit `## Topic Index` by hand, and never store secrets or credentials.
- **Forget**: Remove specific entries using `memory_delete(..., matchText=...)` or delete an entire obsolete topic file using `memory_delete(scope="topic", topic=..., cwd=...)`.
