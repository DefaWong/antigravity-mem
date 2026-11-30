export function isOpenAiCompatAvailable(config) {
  const cfg = config?.openaiCompat || {};
  return Boolean(String(cfg.baseUrl || "").trim() && String(cfg.model || "").trim());
}

/**
 * Optional fallback runner for any OpenAI-compatible HTTP endpoint (OpenAI, Ollama,
 * Gemini OpenAI-compat, DeepSeek, DashScope, etc.).
 */
export async function runViaOpenAiCompat({ prompt, config }) {
  const cfg = config?.openaiCompat || {};
  const baseUrl = String(cfg.baseUrl || "").replace(/\/+$/, "");
  const model = String(cfg.model || "").trim();
  const apiKey = String(cfg.apiKey || "").trim();
  if (!baseUrl || !model) {
    throw new Error("openaiCompat.baseUrl and openaiCompat.model must be configured");
  }

  const url = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.runnerTimeoutMs || 90_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: controller.signal,
    });
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(`OpenAI-compat HTTP ${res.status}: ${raw.slice(0, 200)}`);
    }
    const parsed = JSON.parse(raw);
    const content = parsed?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new Error("OpenAI-compat returned empty choices[0].message.content");
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}
