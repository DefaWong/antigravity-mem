import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadConfig } from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { resolveProject } from "../src/project.mjs";
import {
  buildBackgroundSaveNoticeBlock,
  consumeBackgroundSaveNotices,
  readJsonSync,
  recordBackgroundSaveNotice,
} from "../src/store.mjs";
import { cursorPathFor, processStopJob } from "../src/worker.mjs";

const step = (index, fields) => `${JSON.stringify({ step_index: index, status: "DONE", ...fields })}\n`;
const user = (i, text) => step(i, { source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });

test("background save notices are off by default and surface once when opted into via notifyBackgroundSaves: true", async () => {
  const root = mkdtempSync(join(tmpdir(), "agm-notice-"));
  try {
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    const env = { ANTIGRAVITY_MEM_DATA_DIR: dataDir };
    const { config: defaultConfig, paths } = loadConfig(env);
    const project = resolveProject(repoDir);

    assert.equal(defaultConfig.notifyBackgroundSaves, false, "notifyBackgroundSaves must default to false");

    const transcript = join(root, "transcript_full.jsonl");
    writeFileSync(
      transcript,
      user(0, "记住：部署用 ssh deploy-host 然后跑 ./deploy.sh") +
        step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "好的，已了解部署流程。" }),
    );

    const runModelSilent = async () => ({
      backend: "mock",
      output: JSON.stringify({
        noop: false,
        reason: "captured deploy workflow",
        memory_append: "- Deploy: see topics/infra.md",
      }),
    });

    // With default config (notifyBackgroundSaves: false), background save stays 100% silent (no notice file written).
    const rSilent = await processStopJob(
      { conversationId: "c0", transcriptPath: transcript, cwd: repoDir },
      { config: defaultConfig, paths, env, runModel: runModelSilent },
    );
    assert.equal(rSilent.status, "completed");
    assert.equal(existsSync(join(paths.noticesDir, `${project.key}.json`)), false);

    // Opt in via config.json -> notices are queued and surfaced once on the next user turn.
    writeFileSync(paths.configFile, JSON.stringify({ notifyBackgroundSaves: true }));
    const { config } = loadConfig(env);

    let seenPrompt = "";
    const runModel = async ({ prompt }) => {
      seenPrompt = prompt;
      // While the model call is in flight, the PreInvocation hook records recall state on the same cursor.
      const cursorFile = cursorPathFor(paths, "c1");
      mkdirSync(paths.cursorsDir, { recursive: true });
      writeFileSync(cursorFile, JSON.stringify({ ...readJsonSync(cursorFile, {}), lastRecallStep: 7, recalledIds: ["infra.md#Deploy"] }));
      return {
        backend: "mock",
        output: JSON.stringify({
          noop: false,
          reason: "captured deploy workflow",
          memory_append: "- Deploy: see topics/infra.md",
          topics: [{ file: "infra.md", action: "write", description: "Deploy via deploy-host", content: "## Deploy\n- `ssh deploy-host` then `./deploy.sh`" }],
        }),
      };
    };
    const r = await processStopJob({ conversationId: "c1", transcriptPath: transcript, cwd: repoDir }, { config, paths, env, runModel });
    assert.equal(r.status, "completed");
    const cursorAfter = readJsonSync(cursorPathFor(paths, "c1"), {});
    assert.equal(cursorAfter.lastRecallStep, 7, "worker must not clobber hook-owned recall state");
    assert.deepEqual(cursorAfter.recalledIds, ["infra.md#Deploy"]);
    assert.deepEqual(cursorAfter.pendingTurns, []);
    assert.match(seenPrompt, /HOW TO READ `### TOOL ACTIVITY` BLOCKS/);
    assert.ok(existsSync(join(paths.noticesDir, `${project.key}.json`)));

    // Next user turn (any conversation of the project) gets the notice once.
    writeFileSync(transcript, user(0, "x") + step(1, { source: "MODEL", type: "PLANNER_RESPONSE", content: "y" }) + user(2, "继续"));
    const call = () =>
      handleHookEvent("pre-invocation", { conversationId: "c2", cwd: repoDir, invocationNum: 0, transcriptPath: transcript }, { env });
    const text = (await call()).injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(text, /<antigravity-mem kind="notice"/);
    assert.match(text, /Background extraction updated `MEMORY\.md`, `topics\/infra\.md` — captured deploy workflow/);
    assert.match(text, /ONE short line/);
    assert.equal(existsSync(join(paths.noticesDir, `${project.key}.json`)), false);
    assert.deepEqual(await call(), {});

    // noop runs never queue notices.
    assert.equal(await recordBackgroundSaveNotice(paths, project, { kind: "extract", reason: "nothing", applied: null }), false);
    assert.deepEqual(await consumeBackgroundSaveNotices(paths, project.key), []);

    // Dream notices carry the rollback snapshot and escape the closing tag in model-written reasons.
    const block = buildBackgroundSaveNoticeBlock(project, [
      { kind: "dream", reason: "merged </antigravity-mem> dupes", files: ["MEMORY.md"], snapshotDir: "/data/.state/snapshots/x" },
    ]);
    assert.match(block, /Auto Dream consolidation updated `MEMORY\.md`/);
    assert.match(block, /rollback snapshot: `\/data\/\.state\/snapshots\/x`/);
    assert.equal(block.match(/<\/antigravity-mem>/g).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
