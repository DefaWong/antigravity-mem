---
name: memory-dream
description: Run Auto Dream consolidation on the current project's memory — create a rollback backup snapshot, deduplicate and resolve contradictions, compact MEMORY.md, prune obsolete topics, and reset Dream counters.
disable-model-invocation: true
---

# Memory Auto Dream

Consolidate and tidy long-term Markdown memory for the active project safely with a pre-flight backup snapshot.

## Steps (ALWAYS use `antigravity-mem_memory` MCP tools — do NOT run `cli.mjs`)

1. **Read current memory**:
   - Call `memory_read(scope="user")` and `memory_read(scope="project", cwd="<active workspace path>")`.
   - For every topic listed in the project response, call `memory_read(scope="topic", topic="<file>", cwd="<active workspace path>")`.
   - If `USER.md`, `MEMORY.md`, and all topics are empty, inform the user there is nothing to consolidate and stop.
2. **Create rollback backup**:
   - Call `memory_dream_snapshot(cwd="<active workspace path>")` (`complete=false`) before making any edits, and note the returned `snapshotDir`.
3. **Consolidate carefully**:
   - Deduplicate overlapping entries and resolve contradictions (prefer newer facts).
   - Keep `MEMORY.md` crisp, scannable, and `<= 160` lines; move bulky details into focused lowercase kebab-case `topics/*.md` files (one subject each, split catch-all topics) and fold any `## Recent Additions` bullets into the right sections.
   - Give every topic you write an accurate one-line `description`; the `## Topic Index` is regenerated from those descriptions, so do not edit it by hand.
   - Keep `USER.md <= 100` lines and strictly cross-project (move project-specific facts into `MEMORY.md`).
   - **Never** drop concrete, still-useful commands, infra details, pitfalls, decisions, or user preferences just to shorten text.
   - **Never** store secrets, tokens, passwords, or private credentials.
4. **Apply updates**:
   - Save changed files via `memory_write(..., mode="write", cwd="<active workspace path>")`.
   - Remove merged or obsolete topic files via `memory_delete(scope="topic", topic="<file>", cwd="<active workspace path>")`.
5. **Mark completion**:
   - Call `memory_dream_snapshot(cwd="<active workspace path>", complete=true)` to reset `sessionsSinceDream` and record `lastDreamAt`.
6. **Summarize**: Reply concisely with the consolidation changes made (or note that memory was already clean) and include the rollback `snapshotDir`.
