---
name: memory
description: Inspect, search, edit, consolidate (Auto Dream), or diagnose local long-term memory managed by the antigravity-mem plugin (~/.antigravity-mem/). Use when the user asks what you remember, asks to remember/forget something explicitly, wants to run Auto Dream consolidation, or wants to check memory plugin status.
---

# Antigravity Memory Skill

`antigravity-mem` stores plain Markdown memories under `~/.antigravity-mem/` (overridable via `ANTIGRAVITY_MEM_DATA_DIR`) and exposes a scoped local MCP server (`antigravity-mem_memory`) plus lifecycle hooks (`SessionStart`, `PreInvocation`, `Stop`).

## MCP Tools (ALWAYS use these — do NOT run `cli.mjs` or inspect plugin source files)

Always pass the active workspace path as `cwd`:
- `memory_status(cwd)` — complete one-call status & diagnostics (health, settings, file paths, line counts, topics, pending turns, Auto Dream readiness, and recent hook/MCP logs). For a status check request, calling `memory_status` alone is sufficient — reply concisely right after.
- `memory_read(scope="user" | "project" | "topic" | "pending", topic?, cwd)` — read stored Markdown or queued pending turns.
- `memory_search(query, cwd, includeAllProjects?, limit?)` — fast local keyword search across memories.
- `memory_write(scope="user" | "project" | "topic", content, topic?, mode="write" | "append", cwd, clearPending?)` — atomic secret-redacted write.
- `memory_delete(scope="user" | "project" | "topic" | "pending", topic?, matchText?, cwd)` — delete a topic file, clear pending turns, or remove matching lines.
- `memory_dream_snapshot(cwd, complete?)` — create a rollback backup before Auto Dream (`complete=false`) and mark completion after (`complete=true`).

## Manual Auto Dream Workflow

When the user asks to consolidate / organize / "dream" memory now:
1. Call `memory_dream_snapshot(cwd="<cwd>")` to back up current Markdown files under `.state/snapshots/`.
2. Call `memory_read(scope="user")` and `memory_read(scope="project", cwd="<cwd>")`, plus each listed topic via `memory_read(scope="topic", topic=..., cwd="<cwd>")`.
3. Deduplicate entries, resolve contradictions (prefer newer facts), prune stale noise, keep `MEMORY.md` concise (<= 160 lines), and move bulky details into focused `topics/*.md` files. Never drop concrete durable facts just to shorten text.
4. Apply changes via `memory_write` and remove obsolete topics via `memory_delete`.
5. Call `memory_dream_snapshot(cwd="<cwd>", complete=true)` to reset the Dream counter.
