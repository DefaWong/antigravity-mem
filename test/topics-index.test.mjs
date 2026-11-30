import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadConfig } from "../src/config.mjs";
import { executeTool } from "../src/mcp-server.mjs";
import { resolveProject } from "../src/project.mjs";
import { parseJsonResponse } from "../src/prompts.mjs";
import {
  appendToMemoryBody,
  applyMemoryPatch,
  composeTopicContent,
  getProjectPaths,
  parseTopicFile,
  rebuildTopicIndex,
} from "../src/store.mjs";

function setup(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  const env = { ANTIGRAVITY_MEM_DATA_DIR: join(root, "data") };
  const { paths } = loadConfig(env);
  const project = resolveProject(repoDir);
  return { root, repoDir, env, paths, project, proj: getProjectPaths(paths, project.key) };
}

test("composeTopicContent manages description frontmatter across write and append", () => {
  const created = composeTopicContent({ content: "## Deploy\n- ssh deploy-host", description: "Deploy  via\ndeploy-host" });
  assert.equal(created, "---\ndescription: Deploy via deploy-host\n---\n\n## Deploy\n- ssh deploy-host\n");

  const appended = composeTopicContent({ existing: created, content: "- then ./build.sh", mode: "append" });
  assert.equal(appended, "---\ndescription: Deploy via deploy-host\n---\n\n## Deploy\n- ssh deploy-host\n\n- then ./build.sh\n");

  // A rewrite without a new description keeps the old one; a description inside incoming frontmatter is honored.
  assert.match(composeTopicContent({ existing: created, content: "## Deploy v2" }), /^---\ndescription: Deploy via deploy-host\n---\n\n## Deploy v2\n$/);
  const incoming = composeTopicContent({ existing: created, content: "---\ndescription: New way\n---\n\n## Deploy v3" });
  assert.deepEqual(parseTopicFile(incoming).meta, { description: "New way" });

  // Legacy files without frontmatter stay plain until a description is supplied.
  assert.equal(composeTopicContent({ existing: "## Old\n- a\n", content: "- b", mode: "append" }), "## Old\n- a\n\n- b\n");
});

test("rebuildTopicIndex generates the index from topics, reusing legacy descriptions and preserving other content", async () => {
  const { root, paths, project, proj } = setup("agm-index-");
  try {
    mkdirSync(proj.topicsDir, { recursive: true });
    writeFileSync(join(proj.topicsDir, "infra.md"), "# Infra (`infra`)\n\n## Boxes\n- box-01\n");
    writeFileSync(join(proj.topicsDir, "pnpm.md"), "---\ndescription: pnpm 12 vs 9 mismatch\n---\n\n## pnpm\n- use npx pnpm@9\n");
    writeFileSync(join(proj.topicsDir, "bare.md"), "## Bare Topic Heading\n- x\n");
    writeFileSync(
      proj.memoryFile,
      "# Proj Memory\n\n## Access\n\n- key fact\n\n## Topic Index\n\n- [infra.md](topics/infra.md): 测试床 IP 与访问方式。\n- [gone.md](topics/gone.md): stale entry\n- stray note that is not an index entry\n\n## Later Section\n\n- keep me\n",
    );

    assert.equal(await rebuildTopicIndex(paths, project), true);
    const text = readFileSync(proj.memoryFile, "utf8");
    assert.equal(
      text,
      "# Proj Memory\n\n## Access\n\n- key fact\n\n## Topic Index\n\n" +
        "- [bare.md](topics/bare.md) — Bare Topic Heading\n" +
        "- [infra.md](topics/infra.md) — 测试床 IP 与访问方式。\n" +
        "- [pnpm.md](topics/pnpm.md) — pnpm 12 vs 9 mismatch\n\n" +
        "- stray note that is not an index entry\n\n## Later Section\n\n- keep me\n",
    );
    // Idempotent: a second run changes nothing.
    assert.equal(await rebuildTopicIndex(paths, project), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("appendToMemoryBody inserts above the Topic Index under Recent Additions", () => {
  const base = "# P\n\n## Access\n\n- a\n\n## Topic Index\n\n- [x.md](topics/x.md) — X\n";
  const once = appendToMemoryBody(base, "- b", "P");
  assert.equal(once, "# P\n\n## Access\n\n- a\n\n## Recent Additions\n\n- b\n\n## Topic Index\n\n- [x.md](topics/x.md) — X\n");
  const twice = appendToMemoryBody(once, "- c", "P");
  assert.equal(twice.match(/## Recent Additions/g).length, 1);
  assert.match(twice, /- b\n\n- c\n\n## Topic Index/);
  assert.equal(appendToMemoryBody("", "- first", "Proj"), "# Proj Project Memory\n\n## Recent Additions\n\n- first\n");
  assert.equal(appendToMemoryBody(base, "- raw", "P", { heading: false }), "# P\n\n## Access\n\n- a\n\n- raw\n\n## Topic Index\n\n- [x.md](topics/x.md) — X\n");
});

test("MCP topic writes keep the Topic Index in sync and survive a full MEMORY.md rewrite", async () => {
  const { root, repoDir, env, proj } = setup("agm-mcp-index-");
  try {
    await executeTool("memory_write", { scope: "project", content: "# Memory\n- Fact A", cwd: repoDir }, { env });
    await executeTool(
      "memory_write",
      { scope: "topic", topic: "deploy-workflow.md", description: "How to deploy via deploy-host", content: "## Deploy\n- ssh deploy-host", cwd: repoDir },
      { env },
    );
    const mem = () => readFileSync(proj.memoryFile, "utf8");
    assert.equal(mem(), "# Memory\n- Fact A\n\n## Topic Index\n\n- [deploy-workflow.md](topics/deploy-workflow.md) — How to deploy via deploy-host\n");
    assert.match(readFileSync(join(proj.topicsDir, "deploy-workflow.md"), "utf8"), /^---\ndescription: How to deploy via deploy-host\n---\n\n## Deploy/);

    // Appending to MEMORY.md lands above the index.
    await executeTool("memory_write", { scope: "project", mode: "append", content: "- Fact B", cwd: repoDir }, { env });
    assert.equal(mem(), "# Memory\n- Fact A\n\n- Fact B\n\n## Topic Index\n\n- [deploy-workflow.md](topics/deploy-workflow.md) — How to deploy via deploy-host\n");

    // A full rewrite that forgets the index gets it back.
    await executeTool("memory_write", { scope: "project", mode: "write", content: "# Memory\n- Only C", cwd: repoDir }, { env });
    assert.equal(mem(), "# Memory\n- Only C\n\n## Topic Index\n\n- [deploy-workflow.md](topics/deploy-workflow.md) — How to deploy via deploy-host\n");

    // Updating the description on append refreshes the index; deleting the topic removes the section.
    await executeTool(
      "memory_write",
      { scope: "topic", topic: "deploy-workflow.md", mode: "append", description: "Deploy + rollback via deploy-host", content: "- rollback: ./rollback.sh", cwd: repoDir },
      { env },
    );
    assert.match(mem(), /— Deploy \+ rollback via deploy-host\n$/);
    await executeTool("memory_delete", { scope: "topic", topic: "deploy-workflow.md", cwd: repoDir }, { env });
    assert.equal(mem(), "# Memory\n- Only C\n");
    assert.equal(existsSync(join(proj.topicsDir, "deploy-workflow.md")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("additive patches append without rewriting, and additiveOnly parsing drops rewrites and deletions", async () => {
  const { root, paths, project, proj } = setup("agm-additive-");
  try {
    mkdirSync(proj.topicsDir, { recursive: true });
    writeFileSync(paths.userFile, "# User\n- Replies in Chinese.\n");
    writeFileSync(proj.memoryFile, "# Memory\n- Fact A\n");

    const patch = parseJsonResponse(
      JSON.stringify({
        noop: false,
        reason: "new facts",
        user_md: "# User\n- REWRITE",
        user_append: "- Prefers pnpm.",
        memory_append: "- Run tests with `node --test`.",
        topics: [
          { file: "flaky-e2e.md", action: "write", description: "Playwright port reuse flake", content: "## Flaky e2e\n- e2e flakes when the dev server port is reused; pass --port 0" },
          { file: "old.md", action: "delete" },
        ],
      }),
      { additiveOnly: true },
    );
    assert.equal(patch.user_md, null);
    assert.equal(patch.ignoredRewrite, true);
    assert.deepEqual(patch.topics.map((t) => t.action), ["write"]);

    const applied = await applyMemoryPatch(paths, project, patch, { expectedMtimes: { userMd: 1, memoryMd: 1, topics: {} } });
    assert.deepEqual(applied.conflicts, [], "appends and new topics never conflict on stale mtimes");
    assert.equal(readFileSync(paths.userFile, "utf8"), "# User\n- Replies in Chinese.\n\n- Prefers pnpm.\n");
    assert.equal(
      readFileSync(proj.memoryFile, "utf8"),
      "# Memory\n- Fact A\n\n## Recent Additions\n\n- Run tests with `node --test`.\n\n## Topic Index\n\n- [flaky-e2e.md](topics/flaky-e2e.md) — Playwright port reuse flake\n",
    );

    // Dream-style parsing (default) still allows whole-file rewrites and deletions.
    const dream = parseJsonResponse(JSON.stringify({ noop: false, memory_md: "# M", topics: [{ file: "old.md", action: "delete" }] }));
    assert.equal(dream.memory_md, "# M");
    assert.equal(dream.topics[0].action, "delete");

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("review regressions: hr is not frontmatter, legacy descriptions survive rewrites, matchText delete keeps the index", async () => {
  const { root, repoDir, env, proj } = setup("agm-review-");
  try {
    // A leading horizontal-rule block is ordinary Markdown.
    const hr = "---\nNote the two boxes below\n---\n\n## Boxes\n- a";
    assert.deepEqual(parseTopicFile(hr), { meta: {}, body: hr });
    assert.equal(composeTopicContent({ content: hr }), `${hr}\n`);

    // Legacy topic (no frontmatter) whose description only lives on the hand-written index line.
    mkdirSync(proj.topicsDir, { recursive: true });
    writeFileSync(join(proj.topicsDir, "infra.md"), "# Raw Title\n\n## Boxes\n- box-01\n");
    writeFileSync(proj.memoryFile, "# Memory\n- Fact A\n\n## Topic Index\n\n- [infra.md](./topics/infra.md): 测试床访问方式\n");
    const mem = () => readFileSync(proj.memoryFile, "utf8");

    await executeTool("memory_write", { scope: "project", mode: "write", content: "# Memory\n- Rewritten without index", cwd: repoDir }, { env });
    assert.equal(mem(), "# Memory\n- Rewritten without index\n\n## Topic Index\n\n- [infra.md](topics/infra.md) — 测试床访问方式\n");

    const patch = parseJsonResponse(JSON.stringify({ noop: false, reason: "dream", memory_md: "# Memory\n- Dreamed" }));
    const { paths } = loadConfig(env);
    await applyMemoryPatch(paths, resolveProject(repoDir), patch);
    assert.equal(mem(), "# Memory\n- Dreamed\n\n## Topic Index\n\n- [infra.md](topics/infra.md) — 测试床访问方式\n");

    await executeTool("memory_delete", { scope: "project", matchText: "infra", cwd: repoDir }, { env });
    assert.match(mem(), /- \[infra\.md\]\(topics\/infra\.md\) — 测试床访问方式\n$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
