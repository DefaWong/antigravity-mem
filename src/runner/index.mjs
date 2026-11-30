import { isAgyCliAvailable, runViaAgyCli } from "./agy-cli.mjs";
import { isConversationApiAvailable, runViaConversationApi } from "./conversation-api.mjs";
import { isOpenAiCompatAvailable, runViaOpenAiCompat } from "./openai-compat.mjs";

export function detectRunners(config, env = process.env) {
  return {
    "conversation-api": isConversationApiAvailable(env),
    "agy-cli": isAgyCliAvailable(),
    "openai-compat": isOpenAiCompatAvailable(config),
  };
}

export function selectBackend(config, env = process.env) {
  const requested = String(config?.backend || "auto").trim();
  const available = detectRunners(config, env);

  if (requested !== "auto") {
    return available[requested] ? requested : null;
  }

  for (const name of ["agy-cli", "conversation-api", "openai-compat"]) {
    if (available[name]) return name;
  }
  return null;
}

export async function runExtractionModel({
  prompt,
  model,
  config,
  paths,
  sourceTranscriptPath = "",
  env = process.env,
  logger = null,
}) {
  const backend = selectBackend(config, env);
  if (!backend) {
    throw new Error(
      "No extraction backend available (checked conversation-api, agy-cli, openai-compat). Run `cli.mjs doctor`.",
    );
  }

  logger?.debug?.("runner_selected", { backend, model });

  if (backend === "conversation-api") {
    return {
      backend,
      output: await runViaConversationApi({ prompt, model, config, paths, sourceTranscriptPath, env, logger }),
    };
  }
  if (backend === "agy-cli") {
    return {
      backend,
      output: await runViaAgyCli({ prompt, model, config, env }),
    };
  }
  if (backend === "openai-compat") {
    return {
      backend,
      output: await runViaOpenAiCompat({ prompt, config }),
    };
  }

  throw new Error(`Unsupported backend: ${backend}`);
}
