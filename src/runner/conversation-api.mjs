import { join } from "node:path";

import { registerInternalSession } from "../internal-guard.mjs";
import { readFinalAssistantReply, resolveBrainDir, transcriptPathForConversation } from "../transcript.mjs";

const INTERNAL_CONVERSATION_TAGS = ["antigravity-mem", "internal", "proactive", "proactive_internal_scan"];

function createAbortError(message = "ConversationService call aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function sleep(ms, signal = null) {
  if (signal?.aborted) return Promise.reject(createAbortError("ConversationService poll aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError("ConversationService poll aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export function isConversationApiAvailable(env = process.env) {
  return Boolean(String(env.ANTIGRAVITY_LS_ADDRESS || "").trim() && String(env.ANTIGRAVITY_CSRF_TOKEN || "").trim());
}

export function classifyConversationApiError(message) {
  const msg = String(message || "");
  const authFailure =
    /HTTP 40[13]\b|unauthenticated|unauthorized|permission.?denied|invalid.?csrf|csrf.?token|invalid_grant|token expired/i.test(
      msg,
    );
  const modelFailure = /invalid model|not recognized as a known model|unknown model/i.test(msg);
  const connectionFailure =
    /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|EPIPE|fetch failed|socket hang up/i.test(msg);
  return { authFailure, modelFailure, connectionFailure };
}

async function callConversationRpc(lsAddress, csrfToken, method, body, timeoutMs = 15_000, signal = null) {
  if (signal?.aborted) {
    throw createAbortError(`ConversationService/${method} aborted`);
  }
  const url = `http://${lsAddress}/product.v1.ConversationService/${method}`;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener?.("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    let raw;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      raw = await res.text();
    } catch (err) {
      if (signal?.aborted) {
        throw createAbortError(`ConversationService/${method} aborted`);
      }
      if (controller.signal.aborted || err?.name === "AbortError") {
        throw new Error(`ConversationService/${method} timed out after ${timeoutMs}ms`);
      }
      const causeCode = err?.cause?.code ? ` (${err.cause.code})` : "";
      throw new Error(`ConversationService/${method} request failed${causeCode}: ${err?.message || String(err)}`);
    }
    if (!res.ok) {
      throw new Error(`ConversationService/${method} HTTP ${res.status}: ${raw.slice(0, 200)}`);
    }
    return raw ? JSON.parse(raw) : {};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onExternalAbort);
  }
}

/**
 * Run a single zero-tool extraction/consolidation turn using AGY's own Language Server
 * ConversationService, then clean up (delete) the temporary conversation.
 */
export async function runViaConversationApi({
  prompt,
  model,
  config,
  paths,
  sourceTranscriptPath = "",
  env = process.env,
  logger = null,
  signal = null,
}) {
  const lsAddress = String(env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!lsAddress || !csrfToken) {
    throw new Error("ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is unavailable");
  }
  if (signal?.aborted) {
    throw createAbortError("ConversationService run aborted before start");
  }

  // Prefer the Language Server's own app data dir (always set in Sidecar env) because CreateConversation
  // persists temp transcripts under the LS's store even when processing a transcript from another surface.
  const brainDir = String(env.ANTIGRAVITY_APP_DATA_DIR || "").trim()
    ? join(String(env.ANTIGRAVITY_APP_DATA_DIR).trim(), "brain")
    : resolveBrainDir(sourceTranscriptPath, env);
  const created = await callConversationRpc(
    lsAddress,
    csrfToken,
    "CreateConversation",
    {
      title: "[antigravity-mem] background sync",
      model: model || config.extractModel || "flash",
      tags: INTERNAL_CONVERSATION_TAGS,
      prompt: [{ text: prompt }],
    },
    15_000,
    signal,
  );

  const conversationId = created?.conversation?.id || created?.id;
  if (!conversationId) {
    throw new Error("CreateConversation returned no conversation ID");
  }

  // Enter cleanup scope immediately once conversationId exists so even registration/abort errors clean up.
  try {
    // Do NOT archive before the cascade finishes: starting in Antigravity 2.41.0, archiving a running
    // conversation immediately cancels it (StopLoadedTree) before PLANNER_RESPONSE can be produced.
    await registerInternalSession(paths.internalSessionsFile, conversationId);

    // Mirror internal tags into `annotations.tags` (best-effort) so Antigravity Desktop suppresses
    // "Agent finished" OS notifications, sounds, and sidebar/search noise for ephemeral background turns.
    // Unlike `annotations.archived: true`, updating `annotations.tags` does not cancel a running turn.
    await callConversationRpc(
      lsAddress,
      csrfToken,
      "UpdateConversation",
      {
        conversationId,
        annotations: { tags: INTERNAL_CONVERSATION_TAGS },
      },
      5_000,
      signal,
    ).catch((err) => {
      if (signal?.aborted) throw err;
      logger?.warn?.("tag_temp_conversation_failed", { conversationId, err: err?.message });
    });

    const deadline = Date.now() + (config.runnerTimeoutMs || 90_000);
    const pollMs = Math.max(250, Number(config.pollIntervalMs || 600));
    let idleNoReplyCount = 0;

    while (Date.now() < deadline) {
      await sleep(pollMs, signal);
      const conv = await callConversationRpc(
        lsAddress,
        csrfToken,
        "GetConversation",
        { conversationId },
        15_000,
        signal,
      );
      const runState = conv?.state?.runState || conv?.conversation?.state?.runState || "";
      const transcriptFile = transcriptPathForConversation(brainDir, conversationId);

      if (runState === "RUN_STATE_IDLE") {
        // Give transcript writer a tiny settle beat if needed, then read final reply.
        let reply = await readFinalAssistantReply(transcriptFile);
        if (!reply) {
          await sleep(300, signal);
          reply = await readFinalAssistantReply(transcriptFile);
        }
        if (reply) return reply;

        idleNoReplyCount += 1;
        // Tolerate initial IDLE before the prompt begins running (up to ~6 seconds).
        if (idleNoReplyCount >= 10) {
          throw new Error(`Temp conversation ${conversationId} went IDLE with no PLANNER_RESPONSE`);
        }
      } else if (runState === "RUN_STATE_CANCELLING") {
        throw new Error(`Temp conversation ${conversationId} was cancelled`);
      } else {
        idleNoReplyCount = 0;
      }
    }
    throw new Error(`Temp conversation ${conversationId} timed out after ${config.runnerTimeoutMs}ms`);
  } finally {
    if (!config.keepInternalConversations) {
      // Never pass the shutdown abort signal here so SIGTERM still deletes the temp conversation cleanly.
      await callConversationRpc(
        lsAddress,
        csrfToken,
        "DeleteConversation",
        { conversationId },
        5_000,
        null,
      ).catch((err) => logger?.warn?.("delete_temp_conversation_failed", { conversationId, err: err?.message }));
    } else {
      // Archive only after completion (or abort/error) so running extraction turns are never cancelled.
      await callConversationRpc(
        lsAddress,
        csrfToken,
        "UpdateConversation",
        {
          conversationId,
          annotations: { archived: true },
        },
        5_000,
        null,
      ).catch((err) => logger?.warn?.("archive_temp_conversation_failed", { conversationId, err: err?.message }));
    }
  }
}
