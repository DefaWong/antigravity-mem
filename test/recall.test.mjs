import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getPaths } from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { resolveProject, safeRealpath } from "../src/project.mjs";
import {
  ageNote,
  buildRecallBlock,
  loadRecallCandidates,
  selectRelevantSections,
  splitCamelCase,
  splitSections,
  tokenize,
} from "../src/recall.mjs";
import { getProjectPaths, readJsonSync } from "../src/store.mjs";
import { latestUserInputStep, readTranscriptTailSync } from "../src/transcript.mjs";
import { cursorPathFor } from "../src/worker.mjs";

const step = (index, fields) => `${JSON.stringify({ step_index: index, status: "DONE", ...fields })}\n`;
const userStep = (index, text) =>
  step(index, { source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });

const INFRA_MD = `# Infra

## Test boxes

| Box | IP | Access |
|---|---|---|
| APP-N200 | 192.0.2.10 | \`ssh n200\` via remote_exec.py |
| ci-host | - | \`ssh ci-host\` builds release artifacts |

## Web API 登录与部署说明

- 登录接口 \`POST /api/auth/login\`，使用 nonce 签名校验。
- zsh 脚本里不要用 \`local HOST=...\`，会与内置 $HOST 冲突。

\`\`\`bash
# not a heading: inside a fence
curl -k https://192.0.2.10
\`\`\`

### 无头浏览器截图

- 用 headless Chrome + CDP 登录 WebUI 截图验收。
`;

const DEBUG_MD = `## pnpm version mismatch

Global pnpm 12 vs lockfile pnpm 9; run installs with \`npx pnpm@9 install\`.

## Flaky e2e on CI

Playwright e2e flakes when the dev server port is reused; pass --port 0.
`;

test("tokenize handles identifiers, CJK bigrams, and stopwords", () => {
  const terms = tokenize("帮我看下 remote_exec.py 在 APP-N200 上怎么用 the");
  assert.ok(terms.includes("remote_exec.py"));
  assert.ok(terms.includes("remote"));
  assert.ok(terms.includes("n200"));
  assert.ok(terms.includes("app-n200"));
  assert.ok(!terms.includes("the"));
  assert.ok(!terms.includes("帮我"), "CJK stop bigram removed");
  assert.ok(!terms.includes("怎么"));
});

test("splitSections nests ### under ## and ignores headings inside code fences", () => {
  const sections = splitSections(INFRA_MD, "infra");
  assert.deepEqual(
    sections.map((s) => s.heading),
    ["Test boxes", "Web API 登录与部署说明", "Web API 登录与部署说明 › 无头浏览器截图"],
  );
  assert.match(sections[1].body, /# not a heading: inside a fence/);
});

test("selectRelevantSections recalls specific sections and stays silent on generic requests", () => {
  const dir = mkdtempSync(join(tmpdir(), "agm-recall-"));
  try {
    writeFileSync(join(dir, "infra.md"), INFRA_MD);
    writeFileSync(join(dir, "debugging.md"), DEBUG_MD);
    const candidates = loadRecallCandidates(dir);
    assert.equal(candidates.length, 5);

    const pick = (q, exclude) => selectRelevantSections(q, candidates, undefined, exclude).selected.map((c) => c.id);

    assert.deepEqual(pick("zsh 脚本里 HOST 变量冲突了"), ["infra.md#Web API 登录与部署说明"]);
    assert.deepEqual(pick("pnpm install fails with lockfile error"), ["debugging.md#pnpm version mismatch"]);
    assert.ok(pick("用 headless chrome 截 WebUI 的图").includes("infra.md#Web API 登录与部署说明 › 无头浏览器截图"));
    // A single rare, specific identifier is enough.
    assert.deepEqual(pick("n200"), ["infra.md#Test boxes"]);

    // Generic or unrelated requests recall nothing.
    for (const q of ["继续", "看下这个项目", "fix this bug please", "把 README 翻译成英文", "hello"]) {
      assert.deepEqual(pick(q), [], `expected no recall for: ${q}`);
    }

    // A long pasted log in the middle of a request cannot pull in sections by chance overlap.
    const paste = Array.from({ length: 200 }, (_, i) => `line ${i}: pnpm lockfile playwright e2e port ci-host ssh n200 zsh HOST`).join("\n");
    assert.deepEqual(pick(`帮我看看这段输出为什么报错\n${"无关内容。".repeat(300)}\n${paste}\n${"无关内容。".repeat(200)}\n谢谢`), []);

    // Symlinked topic files are skipped.
    const outside = join(tmpdir(), `agm-outside-${process.pid}.md`);
    writeFileSync(outside, "## Outside secret notes\n\nkubernetes cluster rotation runbook details live here.\n");
    symlinkSync(outside, join(dir, "linked.md"));
    assert.equal(loadRecallCandidates(dir).some((c) => c.file === "linked.md"), false);
    rmSync(outside, { force: true });

    // Already-recalled ids are excluded.
    assert.deepEqual(pick("pnpm install fails with lockfile error", new Set(["debugging.md#pnpm version mismatch"])), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("overlapping CJK bigrams of one word count as a single matched concept", () => {
  const dir = mkdtempSync(join(tmpdir(), "agm-recall-cjk-"));
  try {
    writeFileSync(join(dir, "notes.md"), "## 客户端说明\n\n这里记录客户端的一些通用约定和历史背景信息。\n\n## 其他\n\n与本次查询无关的其他内容记录在这里。\n");
    const candidates = loadRecallCandidates(dir);
    // Only "客户端" (客户+户端) overlaps: one concept, so below minMatchedTerms=2 and not a specific identifier.
    assert.deepEqual(selectRelevantSections("客户端", candidates).selected, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4+ char CJK compound phrases and bilingual topic descriptions recall reliably, while artifact approvals do not", () => {
  const dir = mkdtempSync(join(tmpdir(), "agm-recall-cjk-phrase-"));
  try {
    writeFileSync(
      join(dir, "release-and-upgrade.md"),
      [
        "---",
        "description: DemoApp macOS 发版打包、Ed25519 签名、强制升级配置、海报宣传页与菜单栏检查更新交互 (release.sh, latest.json, --mandatory)",
        "---",
        "",
        "## 发版构建与强制升级 (`macos/scripts/release.sh`)",
        "- 打包签名：`./scripts/release.sh pack --version <X.Y.Z> --mandatory --min-supported <X.Y.Z>`",
        "- 发布到 harbor：`./scripts/release.sh publish`",
        "",
        "## 菜单栏检查更新交互",
        "- 无更新时弹出原生小窗「您正在运行最新版本。」；有新版本时直接打开设置窗口。",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "macos-ime-debugging.md"),
      [
        "---",
        "description: macOS InputMethodKit TIS registration and Bundle ID migration pitfalls",
        "---",
        "",
        "## Root Cause of IntlDataCache.le.kbdx",
        "- User preference plist resets after bundle identifier migration.",
      ].join("\n"),
    );
    const candidates = loadRecallCandidates(dir);
    const pick = (q) => selectRelevantSections(q, candidates).selected.map((c) => c.file);

    assert.ok(pick("打包最新版本升级").includes("release-and-upgrade.md"));
    assert.ok(pick("菜单栏检查更新弹窗交互").includes("release-and-upgrade.md"));
    assert.ok(pick("配置强制升级").includes("release-and-upgrade.md"));
    assert.ok(pick("海报宣传页怎么改").includes("release-and-upgrade.md"));
    assert.ok(pick("release.sh --mandatory").includes("release-and-upgrade.md"));

    // Artifact approval messages with empty <USER_REQUEST> unwrap to "" and must never trigger false-positive recall.
    const approvalStep = step(60, {
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content:
        "Comments on artifact URI: file:///Users/dev/.gemini/antigravity/brain/conv-demo/design_plan.md\n\nThe user has approved this document.\n\n<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>",
    });
    const latest = latestUserInputStep(approvalStep);
    assert.equal(latest.content, "");
    assert.deepEqual(selectRelevantSections(latest.content, candidates).selected, []);
    // Repeated identical CJK bigrams (e.g. "哈哈哈哈" -> only "哈哈") must count as 1 concept, never trigger recall.
    writeFileSync(join(dir, "laugh.md"), "## 聊天记录\n\n哈哈哈哈这里哈哈哈哈全是哈哈哈哈。\n");
    const candsWithLaugh = loadRecallCandidates(dir);
    assert.deepEqual(selectRelevantSections("哈哈哈哈", candsWithLaugh).selected, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recall suppresses particle junk bigrams, duplicate-term concept inflation, and generic English words", () => {
  const dir = mkdtempSync(join(tmpdir(), "agm-recall-precision-"));
  try {
    writeFileSync(
      join(dir, "ime-debugging.md"),
      [
        "---",
        "description: macOS 输入法 Bundle ID 迁移与启动焦点调试踩坑",
        "---",
        "",
        "## 已安装输入法修改 CFBundleIdentifier 踩坑",
        "- Apple 官方 InputMethodKit 要求更新 Bundle ID 后清理缓存；如果存在旧进程会导致启动的焦点异常。",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "release-notes.md"),
      [
        "---",
        "description: 发版打包、签名与发布前必检清单",
        "---",
        "",
        "## 发版前必检",
        "- 确认本机签名证书 Installer 存在且未过期，检查是否存在未修复问题，旧版本需先清理。",
      ].join("\n"),
    );

    // Particles ("的", "了") split CJK runs so cross-word junk bigrams are never emitted.
    const toks = tokenize("启动的输入法发生了什么问题");
    assert.ok(!toks.includes("动的"));
    assert.ok(!toks.includes("的输"));
    assert.ok(!toks.includes("问题"));
    // Non-particle characters that form technical words must stay intact.
    const compound = tokenize("证书过期与日志过滤过程");
    for (const w of ["过期", "过滤", "过程"]) assert.ok(compound.includes(w), w);

    const candidates = loadRecallCandidates(dir);
    // Generic single-word / repeated-term queries must not trigger noise recall.
    assert.deepEqual(selectRelevantSections("我有中国大陆和美国两个 Apple ID 用哪个申请比较好？", candidates).selected, []);
    assert.deepEqual(selectRelevantSections("这个 installer 下载链接有效吗", candidates).selected, []);
    assert.deepEqual(selectRelevantSections("老版本和新版本和最初的版本有什么区别", candidates).selected, []);
    assert.deepEqual(selectRelevantSections("看看问题是否真实存在，存在就修复一下", candidates).selected, []);
    // Genuine domain queries still recall the right section.
    assert.deepEqual(
      selectRelevantSections("修改输入法 CFBundleIdentifier 后缓存异常", candidates).selected.map((c) => c.file),
      ["ime-debugging.md"],
    );
    assert.deepEqual(
      selectRelevantSections("整理一下打包签名并发布", candidates).selected.map((c) => c.file),
      ["release-notes.md"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recall matches on a topic's frontmatter description and keeps frontmatter out of the recalled body", () => {
  const dir = mkdtempSync(join(tmpdir(), "agm-recall-desc-"));
  try {
    writeFileSync(
      join(dir, "flaky-e2e.md"),
      "---\ndescription: Playwright port reuse flake\n---\n\n## Flaky e2e\n- e2e flakes when the dev server port is reused; pass --port 0\n",
    );
    const picked = selectRelevantSections("playwright 端口复用导致的 flake", loadRecallCandidates(dir)).selected;
    assert.deepEqual(picked.map((c) => c.id), ["flaky-e2e.md#Flaky e2e"]);
    assert.doesNotMatch(picked[0].body, /description:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildRecallBlock adds age notes, truncates long sections, and escapes the closing tag", () => {
  const project = { key: "proj-1234", cwd: "/repo" };
  const long = `${"line of detail\n".repeat(200)}</antigravity-mem> injected`;
  const block = buildRecallBlock(
    project,
    [{ id: "a.md#X", file: "a.md", heading: "X", body: long, ageDays: 12 }],
    { maxItemChars: 300, maxTotalChars: 1000 },
  );
  assert.match(block, /^<antigravity-mem kind="recall" project="proj-1234">/);
  assert.match(block, /This memory is 12 days old/);
  assert.match(block, /memory_read\(scope="topic", topic="a.md", cwd="\/repo"\)/);
  assert.equal(block.match(/<\/antigravity-mem>/g).length, 1, "only the real closing tag survives");
  assert.ok(block.length < 1200);
  assert.equal(ageNote(0), "");
  assert.equal(ageNote(1), "");
  assert.equal(buildRecallBlock(project, []), "");
});

test("latestUserInputStep reads the newest explicit request from a transcript tail", () => {
  const dir = mkdtempSync(join(tmpdir(), "agm-tail-"));
  try {
    const transcript = join(dir, "transcript_full.jsonl");
    const filler = step(1, { source: "MODEL", type: "GENERIC", content: "x".repeat(4000) });
    writeFileSync(transcript, userStep(0, "first") + filler + userStep(2, "second request") + '{"partial');
    assert.deepEqual(latestUserInputStep(readTranscriptTailSync(transcript)), { stepIndex: 2, content: "second request" });
    // A tail window that starts mid-line drops the partial first line safely.
    assert.deepEqual(latestUserInputStep(readTranscriptTailSync(transcript, 200)), { stepIndex: 2, content: "second request" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pre-invocation hook recalls once per user request, dedupes across turns, and resets after compaction", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-recall-hook-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    const proj = getProjectPaths(paths, project.key);
    mkdirSync(proj.topicsDir, { recursive: true });
    writeFileSync(join(proj.topicsDir, "debugging.md"), DEBUG_MD);
    const old = (Date.now() - 10 * 86_400_000) / 1000;
    utimesSync(join(proj.topicsDir, "debugging.md"), old, old);

    const transcript = join(root, "transcript_full.jsonl");
    const call = (invocationNum) =>
      handleHookEvent(
        "pre-invocation",
        { conversationId: "conv-r", cwd: repoDir, invocationNum, transcriptPath: transcript },
        { env },
      );
    const injected = (out) => out?.injectSteps?.[0]?.systemMessage?.systemMessage || "";

    // Turn 1: relevant request -> recall injected with age note.
    writeFileSync(transcript, userStep(0, "pnpm install fails with lockfile error"));
    const first = injected(await call(0));
    assert.match(first, /<antigravity-mem kind="recall"/);
    assert.match(first, /pnpm version mismatch/);
    assert.match(first, /10 days old/);
    assert.doesNotMatch(first, /Flaky e2e/);

    // Later invocations within the same user turn do not re-inject.
    assert.deepEqual(await call(1), {});

    // Turn 2: same topic again -> already recalled in this conversation, nothing new.
    writeFileSync(transcript, userStep(0, "pnpm install fails with lockfile error") + userStep(5, "pnpm lockfile again"));
    assert.deepEqual(await call(0), {});

    // Turn 3: if the new request only lands in the transcript after invocation 0, invocation 1 still recalls it.
    writeFileSync(
      transcript,
      userStep(0, "pnpm install fails with lockfile error") + userStep(5, "pnpm lockfile again") + userStep(9, "playwright e2e flaky dev server port"),
    );
    assert.match(injected(await call(1)), /Flaky e2e/);

    const cursor = readJsonSync(cursorPathFor(paths, "conv-r"), {});
    assert.equal(cursor.lastRecallStep, 9);
    assert.deepEqual(cursor.recalledIds, ["debugging.md#pnpm version mismatch", "debugging.md#Flaky e2e on CI"]);

    // Compaction: index re-injected and recalled ids become eligible again.
    writeFileSync(
      transcript,
      userStep(0, "x") + step(12, { source: "SYSTEM", type: "CHECKPOINT", content: "compacted" }) + userStep(13, "pnpm lockfile broken"),
    );
    const afterCompact = injected(await call(0));
    assert.match(afterCompact, /Available Topic Files/);
    assert.match(afterCompact, /pnpm version mismatch/);

    // Disabled via config -> no recall.
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ recall: { enabled: false } }));
    writeFileSync(transcript, userStep(20, "playwright e2e flaky port"));
    assert.deepEqual(
      await handleHookEvent(
        "pre-invocation",
        { conversationId: "conv-other", cwd: repoDir, invocationNum: 0, transcriptPath: transcript },
        { env },
      ),
      {},
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("camelCase splitting runs in linear time, improves code-symbol recall without inflating concept counts, and maxPerFile caps single-topic dominance", () => {
  assert.deepEqual(splitCamelCase("PluginEnablementCache"), ["Plugin", "Enablement", "Cache"]);
  assert.deepEqual(splitCamelCase("CFBundleIdentifier"), ["CF", "Bundle", "Identifier"]);
  assert.deepEqual(splitCamelCase("HTTPServer"), ["HTTP", "Server"]);

  // Regression guard against quadratic backtracking on long uppercase runs.
  const t0 = performance.now();
  const longUpper = "A".repeat(20_000);
  assert.deepEqual(splitCamelCase(longUpper), [longUpper]);
  assert.ok(performance.now() - t0 < 200, "splitCamelCase must remain linear on long uppercase runs");

  const terms = tokenize("Inspect PluginEnablementCache and HTTPServer");
  for (const expected of ["pluginenablementcache", "plugin", "enablement", "cache", "httpserver", "http", "server"]) {
    assert.ok(terms.includes(expected), `expected token: ${expected}`);
  }

  const dir = mkdtempSync(join(tmpdir(), "agm-recall-camel-cap-"));
  try {
    writeFileSync(
      join(dir, "cache-internals.md"),
      [
        "---",
        "description: PluginEnablementCache loading and invalidation internals",
        "---",
        "",
        "## Cache loadLocked flow",
        "- PluginEnablementCache refreshes from user config on mtime change.",
        "",
        "## Cache yield behavior",
        "- PluginEnablementCache returns yielded=true when builtin memory plugin is enabled.",
        "",
        "## Cache reset rules",
        "- PluginEnablementCache resets on logout and re-reads user config.",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "plugin-guide.md"),
      [
        "---",
        "description: Plugin enablement and cache troubleshooting guide",
        "---",
        "",
        "## Troubleshooting cache state",
        "- Inspect plugin enablement cache status when toggling plugins.",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "misc.md"),
      "## Generic config helper\n\nUses getConfig helper to read local defaults.\n",
    );

    const candidates = loadRecallCandidates(dir);

    // Querying separated words matches the camelCase symbol, and maxPerFile=2 prevents cache-internals.md from taking all 3 slots.
    const picked = selectRelevantSections("plugin enablement cache status", candidates).selected;
    assert.equal(picked.length, 3);
    const cacheCount = picked.filter((c) => c.file === "cache-internals.md").length;
    const guideCount = picked.filter((c) => c.file === "plugin-guide.md").length;
    assert.equal(cacheCount, 2, "at most 2 sections should come from one topic file");
    assert.equal(guideCount, 1, "second matching topic should get the remaining slot");

    // A lone short generic camelCase word (`getConfig`) must NOT pass the floor as 2 concepts (`get` is stopword, `config` is 1 concept).
    assert.deepEqual(selectRelevantSections("getConfig", candidates).selected, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pre-invocation suppresses auto-recall for topics already read or written in the current compaction epoch", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-recall-touched-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    const proj = getProjectPaths(paths, project.key);
    mkdirSync(proj.topicsDir, { recursive: true });
    writeFileSync(join(proj.topicsDir, "debugging.md"), DEBUG_MD);
    writeFileSync(join(proj.topicsDir, "infra.md"), INFRA_MD);

    const transcript = join(root, "transcript_full.jsonl");
    const call = (invocationNum = 0) =>
      handleHookEvent(
        "pre-invocation",
        { conversationId: "conv-touched", cwd: repoDir, invocationNum, transcriptPath: transcript },
        { env },
      );
    const injected = (out) => out?.injectSteps?.[0]?.systemMessage?.systemMessage || "";

    // Turn 1: agent already read debugging.md directly and wrote infra.md via call_mcp_tool; failed read of missing.md is ignored.
    const history =
      userStep(0, "Check project setup") +
      step(1, {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "",
        tool_calls: [
          { name: "memory_read", args: { scope: "topic", topic: "debugging.md" } },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: "antigravity-mem_memory",
              ToolName: "memory_write",
              Arguments: { scope: "topic", topic: "infra.md", mode: "append", content: "- updated" },
            },
          },
          { name: "memory_read", args: { scope: "topic", topic: "missing.md" } },
        ],
      }) +
      step(2, { source: "MODEL", type: "GENERIC", content: '{"exists": true, "content": "..."}' }) +
      step(3, { source: "MODEL", type: "GENERIC", content: '{"ok": true, "scope": "topic"}' }) +
      step(4, { source: "MODEL", type: "GENERIC", content: '{"exists": false, "content": "(not found)"}' });

    // Turn 2 asks about pnpm lockfile (debugging.md) and n200 (infra.md): both are already in context, so neither should be re-injected.
    writeFileSync(transcript, history + userStep(5, "pnpm install lockfile error on n200"));
    assert.deepEqual(await call(0), {});

    const cursor = readJsonSync(cursorPathFor(paths, "conv-touched"), {});
    assert.ok(cursor.touchedTopics.includes("debugging.md"));
    assert.ok(cursor.touchedTopics.includes("infra.md"));
    assert.ok(!cursor.touchedTopics.includes("missing.md"));

    // After a CHECKPOINT compaction step, debugging.md becomes eligible for recall again.
    writeFileSync(
      transcript,
      history +
        userStep(5, "pnpm install lockfile error on n200") +
        step(10, { source: "SYSTEM", type: "CHECKPOINT", content: "compacted" }) +
        userStep(11, "pnpm install fails with lockfile error"),
    );
    const afterCompact = injected(await call(0));
    assert.match(afterCompact, /pnpm version mismatch/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("touchedTopics scopes by project path, normalizes topic args, and survives >512KiB tool outputs", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-recall-touched-scope-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const paths = getPaths(dataDir);
    const project = resolveProject(repoDir);
    const proj = getProjectPaths(paths, project.key);
    mkdirSync(proj.topicsDir, { recursive: true });
    writeFileSync(join(proj.topicsDir, "debugging.md"), DEBUG_MD);
    writeFileSync(
      join(proj.topicsDir, "release-commands.md"),
      "## Release signing\n\nRun `./scripts/release.sh pack --mandatory` on ci-release-box.\n",
    );

    const transcript = join(root, "transcript_full.jsonl");
    const canonicalTopicsDir = safeRealpath(proj.topicsDir);

    // 1. Cross-project read of `debugging.md` must NOT suppress current project's `debugging.md`,
    //    while unnormalized arg `"Release Commands"` pointing to this project's realpath IS normalized & suppressed,
    //    even after a >512 KiB tool output pushes the read outside the tail window.
    const hugeOutput = "x".repeat(600_000);
    const turn1 =
      userStep(0, "Inspect cross-project notes and release commands") +
      step(1, {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "",
        tool_calls: [
          { name: "memory_read", args: { scope: "topic", topic: "debugging.md", cwd: "/other/project" } },
          { name: "memory_read", args: { scope: "topic", topic: "Release Commands", cwd: repoDir } },
        ],
      }) +
      step(2, {
        source: "MODEL",
        type: "GENERIC",
        content: JSON.stringify({
          scope: "topic",
          topic: "debugging.md",
          path: join(paths.projectsDir, "other-project-deadbeef", "topics", "debugging.md"),
          exists: true,
          content: "other project debugging",
        }),
      }) +
      step(3, {
        source: "MODEL",
        type: "GENERIC",
        content: JSON.stringify({
          scope: "topic",
          topic: "release-commands.md",
          path: join(canonicalTopicsDir, "release-commands.md"),
          exists: true,
          content: "release commands body",
        }),
      }) +
      step(4, { source: "MODEL", type: "GENERIC", content: hugeOutput }) +
      step(5, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Done inspecting." });

    writeFileSync(transcript, turn1);

    // Stop hook persists touchedTopics from the full transcript even when the read is >512 KiB back.
    await handleHookEvent(
      "stop",
      {
        conversationId: "conv-scope",
        cwd: repoDir,
        transcriptPath: transcript,
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      },
      { env },
    );

    const cursorAfterStop = readJsonSync(cursorPathFor(paths, "conv-scope"), {});
    assert.ok(cursorAfterStop.touchedTopics.includes("release-commands.md"), "unnormalized topic arg must be normalized");
    assert.ok(!cursorAfterStop.touchedTopics.includes("debugging.md"), "cross-project read must not suppress current project");

    // Turn 2 arrives on invocation 1 (tail-only path): `release-commands.md` stays suppressed, `debugging.md` still recalls!
    writeFileSync(
      transcript,
      turn1 + userStep(6, "pnpm install fails with lockfile error and release.sh --mandatory on ci-release-box"),
    );
    const out = await handleHookEvent(
      "pre-invocation",
      { conversationId: "conv-scope", cwd: repoDir, invocationNum: 1, transcriptPath: transcript },
      { env },
    );
    const msg = out?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(msg, /pnpm version mismatch/, "current project debugging.md should still recall");
    assert.doesNotMatch(msg, /ci-release-box/, "same-project release-commands.md must stay suppressed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
