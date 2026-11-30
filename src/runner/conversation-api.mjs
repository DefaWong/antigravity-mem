import { registerInternalSession } from "../internal-guard.mjs";
import { readFinalAssistantReply, resolveBrainDir, transcriptPathForConversation } from "../transcript.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isConversationApiAvailable(env = process.env) {
  return Boolean(String(env.ANTIGRAVITY_LS_ADDRESS || "").trim() && String(env.ANTIGRAVITY_CSRF_TOKEN || "").trim());
}

async function callConversationRpc(lsAddress, csrfToken, method, body, timeoutMs = 15_000) {
  const url = `http://${lsAddress}/product.v1.ConversationService/${method}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(`ConversationService/${method} HTTP ${res.status}: ${raw.slice(0, 200)}`);
    }
    return raw ? JSON.parse(raw) : {};
  } finally {
    clearTimeout(timer);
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
}) {
  const lsAddress = String(env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!lsAddress || !csrfToken) {
    throw new Error("ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is unavailable");
  }

  const brainDir = resolveBrainDir(sourceTranscriptPath, env);
  const created = await callConversationRpc(lsAddress, csrfToken, "CreateConversation", {
    title: "[antigravity-mem] background sync",
    model: model || config.extractModel || "flash",
    tags: ["antigravity-mem", "internal"],
    prompt: [{ text: prompt }],
  });

  const conversationId = created?.conversation?.id || created?.id;
  if (!conversationId) {
    throw new Error("CreateConversation returned no conversation ID");
  }

  // Enter cleanup scope immediately once conversationId exists so even registration errors clean up.
  try {
    await registerInternalSession(paths.internalSessionsFile, conversationId);

    // Immediately archive so it stays hidden from active sidebar conversations.
    await callConversationRpc(lsAddress, csrfToken, "UpdateConversation", {
      conversationId,
      annotations: { archived: true },
    }).catch(() => {});

    const deadline = Date.now() + (config.runnerTimeoutMs || 90_000);
    const pollMs = Math.max(250, Number(config.pollIntervalMs || 600));
    let idleNoReplyCount = 0;

    while (Date.now() < deadline) {
      await sleep(pollMs);
      const conv = await callConversationRpc(lsAddress, csrfToken, "GetConversation", {
        conversationId,
      });
      const runState = conv?.state?.runState || conv?.conversation?.state?.runState || "";
      const transcriptFile = transcriptPathForConversation(brainDir, conversationId);

      if (runState === "RUN_STATE_IDLE") {
        // Give transcript writer a tiny settle beat if needed, then read final reply.
        let reply = await readFinalAssistantReply(transcriptFile);
        if (!reply) {
          await sleep(300);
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
      await callConversationRpc(lsAddress, csrfToken, "DeleteConversation", {
        conversationId,
      }).catch((err) => logger?.warn?.("delete_temp_conversation_failed", { conversationId, err: err?.message }));
    }
  }
}
