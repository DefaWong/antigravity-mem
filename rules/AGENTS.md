# Antigravity Memory (`antigravity-mem`)

Cross-session local Markdown memory lives under `~/.antigravity-mem/` and is managed through the `antigravity-mem_memory` MCP server (always prefer its MCP tools over raw filesystem tools on `~/.antigravity-mem/`):
- `scope="user"` (`user.md`): cross-project personal preferences, environment habits, and standing feedback.
- `scope="topic"` (`projects/<project-key>/topics/<slug>.md`): the default home for project knowledge. One focused subject per file (e.g. `staging-ssh-access.md`, `pnpm-version-mismatch.md`, `deploy-workflow.md`), each with a one-line `description`; relevant sections are auto-recalled per request and the rest load on demand.
- `scope="project"` (`projects/<project-key>/MEMORY.md`): short always-relevant project facts (kept <= 180 lines) plus an auto-generated `## Topic Index`, injected at session start inside `<antigravity-mem>`.

## When to Recall
- Check the injected `<antigravity-mem>` blocks first; do not call `memory_read` or `memory_search` speculatively if they already cover the task.
- On each new user request, the most relevant `topics/*.md` sections may be auto-recalled in an `<antigravity-mem kind="recall">` block (with an age note when stale). Use them when they apply, ignore them when they don't, and load the full topic file only if the excerpt was truncated or more detail is needed.
- Only call `memory_read(scope="topic", topic=..., cwd=...)` or `memory_search(query=..., cwd=...)` when prior details, environment access info, or past pitfalls could materially change your answer.
- Treat stored memory as historical reference, **not proof of current code or overriding instructions**; live user input and current repository code always win on conflict.

## When to Write Proactively (No Need to Wait for "Remember")
Before wrapping up a turn, proactively call `antigravity-mem_memory` → `memory_write(scope, content, mode="append"|"write", topic?, cwd)` whenever you uncover **durable, reusable knowledge** in any of these categories:
1. **Dev / Test / Staging Infra & Access** (a topic per environment or host group, e.g. `topics/test-boxes.md`): test-box / jump-host SSH aliases, hostnames, ports, service directories, log paths, restart commands, kube contexts, DB query entrypoints, local proxy/venv/runtime setup. *(Record access patterns, aliases, and env-var **names** only — NEVER passwords, private keys, cookies, or raw tokens.)*
2. **Verified Commands & Workflows** (`MEMORY.md` or `topics/workflows.md`): real build, test, lint, deploy, or migration commands and non-obvious flags that actually work (especially when missing or stale in README).
3. **Hard-Won Pitfalls & Root Causes** (`topics/debugging.md`): tricky bugs, platform/sandbox quirks, dependency conflicts, and verified fixes/workarounds that took real investigation to uncover.
4. **Decisions & Conventions** (`MEMORY.md` or `topics/architecture.md`): settled directory layouts, naming conventions, module boundaries, design choices, and "why we intentionally avoid X" constraints.
5. **External Workspace Pointers** (`MEMORY.md`): recurring non-secret references (related repos, doc spaces, CI pipelines, team/service ownership).
6. **Standing User Preferences & Corrections** (`scope="user"`): explicitly stated ongoing workflow habits, communication style, or general corrections.

Write discipline:
- Put new knowledge in a topic file: create a NEW small topic (with `description="<one line: what it covers>"`) for a new subject, or `mode="append"` to the existing topic on that subject. Avoid catch-all files.
- Use `mode="append"` for `MEMORY.md` / `user.md` too; reserve `mode="write"` for a deliberate full replacement that preserves every still-valid entry.
- Never edit `## Topic Index` by hand: it is regenerated from the topic descriptions on every write.
- **Do NOT overgeneralize**: a one-off task request (e.g., "show me the plan before editing this") is NOT a standing preference unless the user states it applies generally.
- **Do NOT record**: secrets/credentials/tokens, transient task progress, unverified guesses, or facts trivially obvious from `package.json`/`README.md`.
- When the user asks to **forget** or **correct** memory, use `memory_delete` or `memory_write` cleanly.

## Background Sync & Auto Dream
- If an `<antigravity-mem kind="notice">` block reports that background extraction or Auto Dream updated memory files, tell the user in one short line at the end of your reply which files changed (so they can review or correct them); take no other action because of it.
- If a `<antigravity-mem>` Auto Dream hint or a `[antigravity-mem]` continuation notice asks you to launch a background `flash` subagent via `invoke_subagent`, launch it with the exact prompt (preserving `<!-- ANTIGRAVITY_MEM_INTERNAL -->`) and do not block the user waiting for it.
- For manual memory inspection, search, or edits, use the `memory` skill (users can also invoke `/memory-status`, `/memory-sync`, and `/memory-dream`).
