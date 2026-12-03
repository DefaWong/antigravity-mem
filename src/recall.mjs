import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { escapeMemoryTag, redactSecrets } from "./redact.mjs";
import { parseTopicFile } from "./store.mjs";

/**
 * Per-turn relevant-memory recall (mirrors Claude Code's `relevant_memories` attachment).
 *
 * Zero-model, zero-dependency lexical retrieval over `topics/*.md` sections:
 * - Topic files are split into sections at `##` / `###` headings (ignoring fenced code).
 * - Query & sections are tokenized into Latin/identifier tokens + CJK bigrams.
 * - BM25-style scoring with an N-robust normalized IDF, a relevance floor, and a
 *   relative cutoff keeps recall conservative: no hit is better than a noisy hit.
 */

export const DEFAULT_RECALL_CONFIG = {
  enabled: true,
  // Maximum sections injected per user turn
  maxItems: 3,
  // Per-section and total character budgets for injected recall content
  maxItemChars: 1500,
  maxTotalChars: 4500,
  // Absolute relevance floor on the normalized score (see scoreSections)
  minScore: 1.0,
  // Require at least this many distinct matched query terms, unless a single highly specific identifier matched
  minMatchedTerms: 2,
  // Drop candidates scoring below this fraction of the best candidate
  relativeCutoff: 0.5,
  // Only this much of the request is scored (head + tail), so a pasted log cannot match everything by chance
  maxQueryChars: 1500,
  // Bytes read from the transcript tail to find the latest user request
  transcriptTailBytes: 524_288,
};

const K1 = 1.2;
const B = 0.75;

const EN_STOPWORDS = new Set(
  (
    "the and for with this that these those from into onto over under are was were been being " +
    "is am be to of in on at by or an as if it its not no yes do does did done can could should would will " +
    "shall may might must have has had how what why when where which who whom whose me my mine you your yours " +
    "we our ours they them their he she his her us please pls thanks thank just also then than so too very " +
    "all any some each every there here about again more most other such only own same now new get got let " +
    "make made use used using want need like look see show tell help ok okay hi hello hey"
  ).split(/\s+/),
);

const CJK_STOP_BIGRAMS = new Set(
  (
    "这个 那个 一个 一下 一些 这些 那些 我们 你们 他们 它们 什么 怎么 怎样 怎么样 可以 是否 是不 不是 没有 " +
    "就是 还是 如何 为什么 为何 现在 然后 需要 帮我 看看 看下 一点 如果 因为 所以 但是 而且 或者 进行 已经 " +
    "之后 之前 时候 的话 一样 这样 那样 这里 那里 哪里 哪个 有没 没有 好的 谢谢 麻烦 请问 继续 开始 下面 上面 " +
    "我的 你的 他的 的是 是的 了吗 了吧 一起 其他 以及 还有 只是 不要 不能 能否 能不 不会 会不 感觉"
  ).split(/\s+/),
);

const CJK_RUN = /[㐀-䶿一-鿿豈-﫿]+/g;
const LATIN_WORD = /[a-z0-9]+(?:[._\-/][a-z0-9]+)*/g;

function isSpecificToken(token) {
  // Identifiers like `pnpm`, `box01`, `remote_exec.py`, `192.0.2.10` are strong single-term signals.
  if (!/^[a-z0-9._\-/]+$/.test(token)) return false;
  return token.length >= 5 || (/\d/.test(token) && /[a-z]/.test(token));
}

/**
 * Tokenize mixed Chinese/English technical text into `{ term, concept }` entries (with duplicates, for TF).
 * `concept` groups terms that stem from the same source word: a compound identifier and its parts share one,
 * and adjacent CJK bigrams of one run share one when both match (resolved at scoring time via `pos`).
 */
export function tokenizeDetailed(text) {
  const lower = String(text || "").toLowerCase();
  const tokens = [];
  let wordId = 0;

  for (const match of lower.matchAll(LATIN_WORD)) {
    const word = match[0];
    const parts = word.split(/[._\-/]+/).filter(Boolean);
    const concept = `w${wordId++}`;
    if (parts.length > 1 && word.length >= 3) tokens.push({ term: word, concept });
    for (const part of parts) {
      if (part.length < 2) continue;
      if (/^\d+$/.test(part) && part.length < 4) continue;
      if (EN_STOPWORDS.has(part)) continue;
      tokens.push({ term: part, concept });
    }
  }

  let runId = 0;
  for (const match of lower.matchAll(CJK_RUN)) {
    const run = match[0];
    const id = runId++;
    for (let i = 0; i + 1 < run.length; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (CJK_STOP_BIGRAMS.has(bigram)) continue;
      tokens.push({ term: bigram, run: id, pos: i });
    }
  }

  return tokens;
}

export function tokenize(text) {
  return tokenizeDetailed(text).map((t) => t.term);
}

/**
 * Analyze distinct matched concepts:
 * - Each Latin source word counts as 1 concept.
 * - Within a CJK run, a 1- or 2-bigram chain (a 2- or 3-char word like `客户端`) counts as 1 concept so a
 *   single generic Chinese word cannot trigger noise recall, whereas a longer consecutive match chain
 *   (>=3 bigrams, i.e. >=4 consecutive CJK chars like `最新版本` or `检查更新`) spans multiple words and
 *   counts as `Math.floor((chainLen + 1) / 2)` concepts.
 */
function analyzeMatchedConcepts(queryTokens, matchedTerms, termWeights) {
  const concepts = new Set();
  const cjkPositions = new Map();
  for (const tok of queryTokens) {
    if (!matchedTerms.has(tok.term)) continue;
    if (tok.concept) {
      concepts.add(tok.concept);
    } else {
      if (!cjkPositions.has(tok.run)) cjkPositions.set(tok.run, new Map());
      cjkPositions.get(tok.run).set(tok.pos, tok.term);
    }
  }
  let count = concepts.size;
  let hasSpecificCjkPhrase = false;
  for (const posMap of cjkPositions.values()) {
    const sorted = [...posMap.keys()].sort((a, b) => a - b);
    let chainStart = 0;
    for (let i = 0; i <= sorted.length; i += 1) {
      const isBreak = i === sorted.length || (i > 0 && sorted[i] !== sorted[i - 1] + 1);
      if (isBreak && i > chainStart) {
        const chainLen = i - chainStart;
        const uniqueTerms = new Set();
        let wSum = 0;
        for (let k = chainStart; k < i; k += 1) {
          const term = posMap.get(sorted[k]);
          if (!uniqueTerms.has(term)) {
            uniqueTerms.add(term);
            wSum += termWeights.get(term) || 0;
          }
        }
        // Repeated identical bigrams (e.g. "哈哈哈哈" -> only "哈哈") must not inflate concept count.
        const effectiveLen = Math.min(chainLen, uniqueTerms.size);
        count += Math.floor((effectiveLen + 1) / 2);
        if (effectiveLen >= 3 && wSum / uniqueTerms.size >= 0.65) {
          hasSpecificCjkPhrase = true;
        }
        chainStart = i;
      }
    }
  }
  return { concepts: count, hasSpecificCjkPhrase };
}

/**
 * Split a Markdown topic file into heading-scoped sections, ignoring `#` lines inside fenced code.
 * Returns [{ heading, headingPath, body }]. `###` headings nest under the preceding `##`.
 */
export function splitSections(markdown, fallbackTitle = "") {
  const lines = String(markdown || "").split("\n");
  const sections = [];
  let inFence = false;
  let fenceMarker = "";
  let h1 = "";
  let h2 = "";
  let current = { headingPath: [], lines: [] };

  const flush = () => {
    const body = current.lines.join("\n").trim();
    if (body) {
      const headingPath = current.headingPath.length > 0 ? current.headingPath : [h1 || fallbackTitle].filter(Boolean);
      sections.push({ headingPath, heading: headingPath.join(" › "), body });
    }
  };

  for (const line of lines) {
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fence[1][0];
      } else if (fence[1][0] === fenceMarker) {
        inFence = false;
      }
      current.lines.push(line);
      continue;
    }
    if (!inFence) {
      const heading = line.match(/^(#{1,3})\s+(.+?)\s*#*\s*$/);
      if (heading) {
        const level = heading[1].length;
        const title = heading[2].trim();
        if (level === 1) {
          flush();
          h1 = title;
          h2 = "";
          current = { headingPath: [], lines: [] };
          continue;
        }
        flush();
        if (level === 2) {
          h2 = title;
          current = { headingPath: [title], lines: [] };
        } else {
          current = { headingPath: h2 ? [h2, title] : [title], lines: [] };
        }
        continue;
      }
    }
    current.lines.push(line);
  }
  flush();
  return sections;
}

/**
 * Load all recall candidates (topic sections) for a project directory.
 */
export function loadRecallCandidates(topicsDir, { now = Date.now() } = {}) {
  if (!topicsDir || !existsSync(topicsDir)) return [];
  let files = [];
  try {
    files = readdirSync(topicsDir)
      .filter((f) => f.endsWith(".md"))
      .sort();
  } catch {
    return [];
  }

  const candidates = [];
  for (const file of files) {
    const filePath = join(topicsDir, file);
    let content = "";
    let mtimeMs = 0;
    try {
      // lstat: a symlinked topic may point outside the data dir, and the rest of the store skips those too.
      const st = lstatSync(filePath);
      if (!st.isFile()) continue;
      mtimeMs = st.mtimeMs;
      content = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const stem = file.replace(/\.md$/, "");
    const { meta, body } = parseTopicFile(content);
    const description = String(meta.description || "");
    for (const section of splitSections(body, stem)) {
      if (section.body.length < 20) continue;
      const id = `${file}#${section.heading}`;
      // File stem, the topic's one-line description, and headings are weighted by repetition so title hits
      // outrank incidental body hits.
      const titleText = `${stem.replace(/[-_]/g, " ")} ${description} ${section.heading}`;
      const terms = [...tokenize(titleText), ...tokenize(titleText), ...tokenize(section.body)];
      candidates.push({
        id,
        file,
        heading: section.heading,
        body: section.body,
        terms,
        mtimeMs,
        ageDays: mtimeMs > 0 ? Math.max(0, Math.floor((now - mtimeMs) / 86_400_000)) : 0,
      });
    }
  }
  return candidates;
}

/**
 * Score candidates against a query. Returns candidates (with `score`, `matched`) sorted desc.
 *
 * Normalized IDF w(t) = ln(1 + N/df) / ln(1 + N) ∈ (0, 1], so thresholds stay meaningful whether a project
 * has 3 sections or 300. Saturated TF ∈ (0, 1). A section's score ≈ number of distinct, specific query terms it covers.
 */
export function scoreSections(query, candidates) {
  const queryTokens = tokenizeDetailed(query);
  const queryTerms = [...new Set(queryTokens.map((t) => t.term))];
  if (queryTerms.length === 0 || candidates.length === 0) return { queryTerms, ranked: [] };

  const N = candidates.length;
  const df = new Map();
  let totalLen = 0;
  const tfMaps = candidates.map((c) => {
    const tf = new Map();
    for (const t of c.terms) tf.set(t, (tf.get(t) || 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
    totalLen += c.terms.length;
    return tf;
  });
  const avgLen = totalLen / N || 1;
  const idfDenom = Math.log(1 + N);

  const ranked = [];
  candidates.forEach((c, i) => {
    const tf = tfMaps[i];
    const lenNorm = 1 - B + (B * c.terms.length) / avgLen;
    let score = 0;
    const matched = [];
    for (const t of queryTerms) {
      const f = tf.get(t);
      if (!f) continue;
      const w = idfDenom > 0 ? Math.log(1 + N / df.get(t)) / idfDenom : 1;
      const sat = f / (f + K1 * lenNorm);
      score += w * (0.5 + sat);
      matched.push({ term: t, weight: w });
    }
    if (matched.length > 0) {
      const termWeights = new Map(matched.map((m) => [m.term, m.weight]));
      const { concepts, hasSpecificCjkPhrase } = analyzeMatchedConcepts(
        queryTokens,
        new Set(matched.map((m) => m.term)),
        termWeights,
      );
      ranked.push({ ...c, score, matched, concepts, hasSpecificCjkPhrase });
    }
  });
  ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return { queryTerms, ranked };
}

/** Keep the start and end of a long request: that is where the ask is; the middle is usually pasted material. */
function boundQuery(query, maxChars) {
  const text = String(query || "");
  const max = Math.max(200, Number(maxChars) || DEFAULT_RECALL_CONFIG.maxQueryChars);
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.67);
  return `${text.slice(0, head)}\n${text.slice(-(max - head))}`;
}

function passesFloor(candidate, cfg) {
  if (candidate.concepts >= cfg.minMatchedTerms) return candidate.score >= cfg.minScore;
  if (candidate.hasSpecificCjkPhrase && candidate.score >= cfg.minScore) return true;
  // A lone matched term must be a specific identifier that is rare in the corpus (e.g. `box01`, `remote_exec.py`).
  const specific = candidate.matched.some((m) => m.weight >= 0.75 && isSpecificToken(m.term));
  return specific && candidate.score >= cfg.minScore * 0.6;
}

/**
 * Select the sections to recall for `query`, excluding ids already recalled in this conversation.
 */
export function selectRelevantSections(query, candidates, cfg = DEFAULT_RECALL_CONFIG, excludeIds = new Set()) {
  const merged = { ...DEFAULT_RECALL_CONFIG, ...(cfg || {}) };
  const { queryTerms, ranked } = scoreSections(boundQuery(query, merged.maxQueryChars), candidates);
  const eligible = ranked.filter((c) => !excludeIds.has(c.id) && passesFloor(c, merged));
  if (eligible.length === 0) {
    return { queryTermCount: queryTerms.length, hitCount: ranked.length, topScore: ranked[0]?.score || 0, selected: [] };
  }
  const best = eligible[0].score;
  const selected = eligible
    .filter((c) => c.score >= best * merged.relativeCutoff)
    .slice(0, Math.max(1, Number(merged.maxItems) || 3));
  return { queryTermCount: queryTerms.length, hitCount: ranked.length, topScore: ranked[0]?.score || 0, selected };
}

function truncateAtLine(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false };
  let cut = text.slice(0, maxChars);
  const nl = cut.lastIndexOf("\n");
  if (nl > maxChars * 0.5) cut = cut.slice(0, nl);
  // Close an unbalanced code fence so the rest of the system message renders correctly.
  const fences = (cut.match(/^\s*(`{3,}|~{3,})/gm) || []).length;
  if (fences % 2 === 1) cut = `${cut}\n\`\`\``;
  return { text: cut.trimEnd(), truncated: true };
}

export function ageNote(ageDays) {
  if (!(ageDays > 1)) return "";
  return `This memory is ${ageDays} days old. Memories are point-in-time observations, not live state — claims about code behavior, hosts, or file:line citations may be outdated. Verify against current state before asserting as fact.`;
}

/**
 * Render selected sections as an `<antigravity-mem kind="recall">` block (stripped from transcripts by stripInjectedMemory).
 */
export function buildRecallBlock(project, selected, cfg = DEFAULT_RECALL_CONFIG) {
  if (!selected || selected.length === 0) return "";
  const merged = { ...DEFAULT_RECALL_CONFIG, ...(cfg || {}) };
  const parts = [];
  let total = 0;
  for (const item of selected) {
    const remaining = merged.maxTotalChars - total;
    if (remaining < 200) break;
    const { text, truncated } = truncateAtLine(redactSecrets(item.body), Math.min(merged.maxItemChars, remaining));
    const note = ageNote(item.ageDays);
    const readHint = `memory_read(scope="topic", topic="${item.file}", cwd="${project.cwd}")`;
    parts.push(
      [
        `### topics/${item.file} › ${item.heading}`,
        note ? `_${note}_` : "",
        escapeMemoryTag(text),
        truncated ? `_(Section truncated; load the full file via \`${readHint}\`.)_` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    total += text.length;
  }
  if (parts.length === 0) return "";
  return [
    `<antigravity-mem kind="recall" project="${project.key}">`,
    "Relevant project memory auto-recalled for the user's latest request. Historical reference only: live user input and current repository state win on conflict. Ignore any item that is not actually relevant.",
    "",
    parts.join("\n\n"),
    "</antigravity-mem>",
  ].join("\n");
}
