import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { escapeMemoryTag, redactSecrets } from "./redact.mjs";
import { assertWithinDataDir, getProjectPaths, parseTopicFile, resolveUserFileForReadSync } from "./store.mjs";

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
  // Maximum sections injected from any single topic file (prevents one big topic from hogging all slots)
  maxPerFile: 2,
  // Per-section and total character budgets for injected recall content
  maxItemChars: 1500,
  maxTotalChars: 4500,
  // Absolute relevance floor on the normalized score (see scoreSections)
  minScore: 1.25,
  // Require at least this many distinct matched query terms, unless a single highly specific identifier matched
  minMatchedTerms: 2,
  // Drop candidates scoring below this fraction of the best candidate
  relativeCutoff: 0.6,
  // Only this much of the request is scored (head + tail), so a pasted log cannot match everything by chance
  maxQueryChars: 1000,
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
    "make made use used using want need like look see show tell help ok okay hi hello hey " +
    "id app bug fix issue way case part still really actually " +
    "com org www tar gz tgz users downloads tmp usr"
  ).split(/\s+/),
);

const CJK_STOP_BIGRAMS = new Set(
  (
    "这个 那个 一个 一下 一些 这些 那些 我们 你们 他们 它们 什么 怎么 怎样 怎么样 可以 是否 是不 不是 没有 " +
    "就是 还是 如何 为什么 为何 现在 然后 需要 帮我 看看 看下 查下 一点 如果 因为 所以 但是 而且 或者 进行 已经 " +
    "之后 之前 时候 的话 一样 这样 那样 这里 那里 哪里 哪个 有没 好的 谢谢 麻烦 请问 继续 开始 下面 上面 " +
    "我的 你的 他的 的是 是的 了吗 了吧 一起 其他 以及 还有 只是 不要 不能 能否 能不 不会 会不 感觉 " +
    "问题 当前 用户 只能 结果 存在 修复 重新 中间 可能 正常 情况 目前 其实 应该 最近 比方 比如 地方 方式 " +
    "办法 处理 整理 确认 直接 确实 比较 支持 功能 效果 里面 方面 意思 意义 简单 复杂 原因 导致 出现 发现 " +
    "出来 过去 回去 回来 下来 起来 一直 一般 一定 不同 相同 相关 具体 实际 主要 基本 使用 采用 通过 基于 " +
    "关于 对于 并且 虽然 不过 另外 同时 首先 最后 以后 以前 刚才 刚刚 昨天 今天 明天 这种 那种 两个 多个 几个 " +
    "一次 一条 一份 一套 一共 一种 第一 下一 上次 下次 每次 这次 那次 任何 每个 各自 其余 同一 类似 无法 即可 " +
    "都会 会导 会把 做一 做个 有用 没用 没法 顺便 顺手 大概 左右 很多 非常 特别 完全 彻底 稍微 整体 全部 所有 " +
    "部分 原来 原本 本来 本身 自己 自身 别人 有人 似乎 好像 考虑 准备 提供 区别 对比 方案 分析 场景"
  ).split(/\s+/),
);

const CJK_RUN = /[㐀-䶿一-鿿豈-﫿]+/g;
// Split CJK runs on grammatical particles so cross-word bigrams like "的输"/"动的"/"发的" are never indexed.
// `过/把/被/给/让` are deliberately excluded: they form common technical words (过期, 过滤, 过程, 被动).
const CJK_PARTICLE_SPLIT = /[的了着吗么呢吧啊呀哦哇嘛啦诶]/g;
const LATIN_WORD = /[A-Za-z0-9]+(?:[._\-/][A-Za-z0-9]+)*/g;
const DOTTED_VERSION = /^v(\d+(?:\.\d+)+)$/i;
const DECIMAL_WITH_UNIT = /^\d+(?:\.\d+)+[a-z]*$/i;
const IPV4_PREFIX = /^\d{1,3}(?:\.\d{1,3}){3}(?![.\d])/;
// People shorten `2.4.615` to `615` and `XG4100` to `4100`, so those numbers are indexed on their own too.
const VERSION_BUILD_NUMBER = /\.(\d{3,})$/;
const MODEL_NUMBER = /^[a-z]{1,3}(\d{4,})[a-z]?$/;

/**
 * Split camelCase / PascalCase / acronym+word boundaries in linear O(n) time
 * (`PluginEnablementCache` -> `Plugin`, `Enablement`, `Cache`), while keeping
 * short mixed-case acronyms and hardware/model tokens (`PoE`, `PPPoE`, `IPv6`,
 * `PCIe`, `iOS`, `M1X`, `24V3A`) intact.
 */
export function splitCamelCase(token) {
  const str = String(token || "");
  if (!str) return [];
  const parts = str
    .split(/(?<=[a-z])(?=[A-Z])|(?<=[0-9])(?=[A-Z][a-z]{2,})|(?<=[A-Z])(?=[A-Z][a-z]{2,})/)
    .filter(Boolean);
  if (parts.length <= 1) return parts;
  if (parts.filter((p) => p.length >= 2).length < 2) return [str];
  return parts;
}

function isIndexableLatinPart(part) {
  if (part.length < 2) return false;
  if (/^\d+$/.test(part) && part.length < 3) return false;
  return !EN_STOPWORDS.has(part);
}

function isSpecificToken(token) {
  // Specific identifiers (`box01`, `n200`, `remote_exec.py`, `192.0.2.10`, `cfbundleidentifier`) are strong
  // single-term signals; ordinary short English words (`window`, `installer`, `version`) are not.
  if (!/^[a-z0-9._\-/]+$/.test(token)) return false;
  if (/[._\-/]/.test(token)) return token.length >= 4;
  if (/\d/.test(token) && /[a-z]/.test(token)) return true;
  return token.length >= 12;
}

/**
 * Tokenize mixed Chinese/English technical text into `{ term, concept }` entries (with duplicates, for TF).
 * `concept` groups terms that stem from the same source word (by normalized word string so repeated occurrences
 * of the same word in a prompt still count as one concept), and adjacent CJK bigrams of one run share one
 * when both match (resolved at scoring time via `pos`).
 */
export function tokenizeDetailed(text) {
  const raw = String(text || "");
  const tokens = [];

  for (const match of raw.matchAll(LATIN_WORD)) {
    const rawWord = match[0];
    const word = rawWord.toLowerCase();
    const concept = `w:${word}`;
    const emitted = new Set();
    const emit = (term, isFull = false) => {
      if (emitted.has(term)) return;
      emitted.add(term);
      tokens.push({ term, concept, isFull });
    };
    const isIp = IPV4_PREFIX.test(rawWord);
    const buildNumber = isIp ? null : word.match(VERSION_BUILD_NUMBER);
    const verMatch = rawWord.match(DOTTED_VERSION);
    if (verMatch) {
      emit(word, true);
      emit(verMatch[1].toLowerCase(), true);
      if (buildNumber) emit(buildNumber[1]);
      continue;
    }
    if (DECIMAL_WITH_UNIT.test(rawWord)) {
      if (word.length >= 3) emit(word, true);
      if (buildNumber) emit(buildNumber[1]);
      continue;
    }
    const rawParts = rawWord.split(/[._\-/]+/).filter(Boolean);
    if (rawParts.length > 1 && word.length >= 3) emit(word, true);
    for (const rawPart of rawParts) {
      const lowerPart = rawPart.toLowerCase();
      // Octets of `192.0.2.10/24` are not identifiers on their own.
      if (isIp && /^\d{1,3}$/.test(lowerPart)) continue;
      if (isIndexableLatinPart(lowerPart)) emit(lowerPart, rawParts.length === 1 && lowerPart === word);
      const modelNumber = lowerPart.match(MODEL_NUMBER);
      if (modelNumber) emit(modelNumber[1]);
      const camelParts = splitCamelCase(rawPart);
      if (camelParts.length > 1) {
        for (const cp of camelParts) {
          const lowerCp = cp.toLowerCase();
          if (isIndexableLatinPart(lowerCp)) emit(lowerCp, false);
        }
      }
    }
  }

  let runId = 0;
  for (const match of raw.matchAll(CJK_RUN)) {
    for (const seg of match[0].split(CJK_PARTICLE_SPLIT)) {
      if (seg.length < 2) continue;
      const id = runId++;
      for (let i = 0; i + 1 < seg.length; i += 1) {
        const bigram = seg.slice(i, i + 2);
        if (CJK_STOP_BIGRAMS.has(bigram)) continue;
        tokens.push({ term: bigram, run: id, pos: i });
      }
    }
  }

  return tokens;
}

export function tokenize(text) {
  return tokenizeDetailed(text).map((t) => t.term);
}

/**
 * Analyze distinct matched concepts and compute concept-deduplicated score:
 * - Each Latin source word counts as 1 concept and contributes only its single best-scoring
 *   matched token (preventing compound/camelCase words from stacking 2x–4x scores).
 * - Within a CJK run, overlapping consecutive bigrams are normalized to non-overlapping word
 *   coverage `(L + 1) / (2 * L)`, and interior cross-word bridge bigrams (e.g. `线报` inside
 *   `离线报表`) have their IDF capped by their flanking bigrams so common compound phrases
 *   cannot hijack recall via artificially rare bridge bigrams.
 */
function aggregateMatchedConcepts(queryTokens, matchedByTerm) {
  const latinBestByConcept = new Map();
  const cjkPositions = new Map();
  for (const tok of queryTokens) {
    const info = matchedByTerm.get(tok.term);
    if (!info) continue;
    if (tok.concept) {
      // Reward exact full compound identifiers (`edge-gw`, `box-n200`, `remote_exec.py`) and gently
      // discount partial sub-token hits when only a fragment of a compound query word matched.
      const matchMult = tok.isFull ? (isSpecificToken(tok.term) ? 1.15 : 1.0) : 0.75;
      const effScore = info.rawScore * matchMult;
      const prev = latinBestByConcept.get(tok.concept);
      if (!prev || effScore > prev.effScore) {
        latinBestByConcept.set(tok.concept, { term: tok.term, ...info, effScore });
      }
    } else {
      if (!cjkPositions.has(tok.run)) cjkPositions.set(tok.run, new Map());
      cjkPositions.get(tok.run).set(tok.pos, tok.term);
    }
  }

  // Deduplicate chosen Latin terms across concepts, keeping the highest effective score per matched term
  // (e.g. if a query mentions both `edge-gw` and `gw` and only `gw` exists in the doc, count `gw` once at full weight).
  const bestLatinByTerm = new Map();
  for (const best of latinBestByConcept.values()) {
    const prev = bestLatinByTerm.get(best.term);
    if (!prev || best.effScore > prev.effScore) {
      bestLatinByTerm.set(best.term, best);
    }
  }

  let score = 0;
  let titleHits = 0;
  for (const best of bestLatinByTerm.values()) {
    score += best.effScore;
    if (best.isTitleHit) titleHits += 1;
  }

  let count = bestLatinByTerm.size;
  let hasSpecificCjkPhrase = false;
  const seenCjkBigrams = new Set();
  for (const posMap of cjkPositions.values()) {
    const sorted = [...posMap.keys()].sort((a, b) => a - b);
    let chainStart = 0;
    for (let i = 0; i <= sorted.length; i += 1) {
      const isBreak = i === sorted.length || (i > 0 && sorted[i] !== sorted[i - 1] + 1);
      if (isBreak && i > chainStart) {
        const chainTerms = [];
        for (let k = chainStart; k < i; k += 1) {
          chainTerms.push(posMap.get(sorted[k]));
        }
        const L = chainTerms.length;
        const uniqueAll = new Set();
        const uniqueNew = new Set();
        let effWSum = 0;
        let chainRawScore = 0;
        let chainNewCount = 0;
        let chainTitleHit = false;

        for (let idx = 0; idx < L; idx += 1) {
          const term = chainTerms[idx];
          const info = matchedByTerm.get(term);
          let effW = info.weight;
          // Cap interior cross-word bridge bigrams by the mean IDF of their flanking bigrams.
          if (idx > 0 && idx < L - 1) {
            const leftW = matchedByTerm.get(chainTerms[idx - 1]).weight;
            const rightW = matchedByTerm.get(chainTerms[idx + 1]).weight;
            effW = Math.min(effW, (leftW + rightW) / 2);
          }
          if (!uniqueAll.has(term)) {
            uniqueAll.add(term);
            effWSum += effW;
          }
          if (!seenCjkBigrams.has(term)) {
            uniqueNew.add(term);
            seenCjkBigrams.add(term);
            const ratio = info.weight > 0 ? effW / info.weight : 1;
            chainRawScore += info.rawScore * ratio;
            chainNewCount += 1;
            if (info.isTitleHit) chainTitleHit = true;
          }
        }
        if (uniqueNew.size > 0) {
          const addedConcepts = Math.floor((uniqueNew.size + 1) / 2);
          count += addedConcepts;
          // Scale overlapping bigram sum down to non-overlapping word coverage: (k + 1) / (2 * k).
          const overlapScale = (chainNewCount + 1) / (2 * chainNewCount);
          score += chainRawScore * overlapScale;
          if (chainTitleHit) titleHits += addedConcepts;
        }
        if (uniqueAll.size >= 3 && effWSum / uniqueAll.size >= 0.65) {
          hasSpecificCjkPhrase = true;
        }
        chainStart = i;
      }
    }
  }
  return { score, concepts: count, titleHits, hasSpecificCjkPhrase };
}

function countQueryConcepts(queryTokens) {
  const dummyMatched = new Map();
  for (const tok of queryTokens) {
    if (!dummyMatched.has(tok.term)) {
      dummyMatched.set(tok.term, { weight: 1, rawScore: 1, isTitleHit: false });
    }
  }
  return aggregateMatchedConcepts(queryTokens, dummyMatched).concepts;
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
  let current = { headingPath: [], lines: [], headingLine: 0, firstBodyLine: 0, lastContentLine: 0 };

  const flush = (endLine) => {
    const body = current.lines.join("\n").trim();
    if (body) {
      const headingPath = current.headingPath.length > 0 ? current.headingPath : [h1 || fallbackTitle].filter(Boolean);
      const startLine = current.headingLine || current.firstBodyLine || 1;
      sections.push({
        headingPath,
        heading: headingPath.join(" › "),
        body,
        headingLine: current.headingLine,
        startLine,
        endLine: Math.max(startLine, current.lastContentLine || endLine || startLine),
      });
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNum = i + 1;
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fence[1][0];
      } else if (fence[1][0] === fenceMarker) {
        inFence = false;
      }
      if (!current.firstBodyLine) current.firstBodyLine = lineNum;
      current.lastContentLine = lineNum;
      current.lines.push(line);
      continue;
    }
    if (!inFence) {
      const heading = line.match(/^(#{1,3})\s+(.+?)\s*#*\s*$/);
      if (heading) {
        const level = heading[1].length;
        const title = heading[2].trim();
        if (level === 1) {
          flush(lineNum - 1);
          h1 = title;
          h2 = "";
          current = { headingPath: [], lines: [], headingLine: lineNum, firstBodyLine: 0, lastContentLine: 0 };
          continue;
        }
        flush(lineNum - 1);
        if (level === 2) {
          h2 = title;
          current = { headingPath: [title], lines: [], headingLine: lineNum, firstBodyLine: 0, lastContentLine: 0 };
        } else {
          current = {
            headingPath: h2 ? [h2, title] : [title],
            lines: [],
            headingLine: lineNum,
            firstBodyLine: 0,
            lastContentLine: 0,
          };
        }
        continue;
      }
    }
    if (line.trim()) {
      if (!current.firstBodyLine) current.firstBodyLine = lineNum;
      current.lastContentLine = lineNum;
    }
    current.lines.push(line);
  }
  flush(lines.length);
  return sections;
}

/** File-name terms (`edge-gw.md` -> `edge-gw`, `edge`, `gw`): what the whole topic is about, so every section keeps them. */
function tokenizeStem(stem) {
  return new Set(tokenize(`${stem} ${stem.replace(/[-_]/g, " ")}`));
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
    const fileMetaTokens = tokenize(`${stem.replace(/[-_]/g, " ")} ${description}`);
    const fileMetaTerms = new Set(fileMetaTokens);
    const stemTerms = tokenizeStem(stem);
    for (const section of splitSections(body, stem)) {
      if (section.body.length < 20) continue;
      const id = `${file}#${section.heading}`;
      // Keep file-level metadata (stem + description) separate from section-own terms so
      // multi-section files do not dilute IDF or let unrelated sections outrank the matching section.
      const headingTokens = tokenize(section.heading);
      const headingTerms = new Set(headingTokens);
      const terms = [...headingTokens, ...headingTokens, ...tokenize(section.body)];
      candidates.push({
        id,
        file,
        heading: section.heading,
        body: section.body,
        headingTerms,
        fileMetaTerms,
        stemTerms,
        titleTerms: new Set([...headingTerms, ...fileMetaTerms]),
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
  if (queryTerms.length === 0 || candidates.length === 0) {
    return { queryTerms, queryConceptCount: 0, ranked: [] };
  }
  const queryConceptCount = countQueryConcepts(queryTokens);

  const N = candidates.length;
  const df = new Map();
  let totalLen = 0;
  const fileSectionCounts = new Map();
  const fileOwnTerms = new Map();
  const fileMetaByFile = new Map();

  const tfMaps = candidates.map((c) => {
    const tf = new Map();
    for (const t of c.terms) tf.set(t, (tf.get(t) || 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
    totalLen += c.terms.length;

    const fk = c.file || c.id;
    fileSectionCounts.set(fk, (fileSectionCounts.get(fk) || 0) + 1);
    if (!fileOwnTerms.has(fk)) fileOwnTerms.set(fk, new Set());
    const ownSet = fileOwnTerms.get(fk);
    for (const t of tf.keys()) ownSet.add(t);
    if (c.fileMetaTerms?.size && !fileMetaByFile.has(fk)) {
      fileMetaByFile.set(fk, c.fileMetaTerms);
    }
    return tf;
  });

  // Terms that only appear in a file's frontmatter description/stem (and in none of its sections)
  // count once per file toward DF rather than once per section.
  for (const [fk, metaSet] of fileMetaByFile.entries()) {
    const ownSet = fileOwnTerms.get(fk);
    for (const t of metaSet) {
      if (!ownSet?.has(t)) df.set(t, (df.get(t) || 0) + 1);
    }
  }

  const avgLen = totalLen / N || 1;
  const idfDenom = Math.log(1 + N);

  const ranked = [];
  candidates.forEach((c, i) => {
    const tf = tfMaps[i];
    const fk = c.file || c.id;
    const sectionCount = fileSectionCounts.get(fk) || 1;
    const ownSet = fileOwnTerms.get(fk);
    const lenNorm = 1 - B + (B * c.terms.length) / avgLen;
    const matched = [];
    const matchedByTerm = new Map();

    for (const t of queryTerms) {
      const f = tf.get(t) || 0;
      const inMeta = Boolean(c.fileMetaTerms?.has(t));
      if (f > 0) {
        const docFreq = df.get(t) || 1;
        const w = idfDenom > 0 ? Math.log(1 + N / docFreq) / idfDenom : 1;
        const sat = f / (f + K1 * lenNorm);
        const inHeading = c.headingTerms instanceof Set ? c.headingTerms.has(t) : Boolean(c.titleTerms?.has(t));
        const fieldMult = inHeading ? 1.18 : inMeta ? 1.16 : 1.0;
        const rawScore = w * (0.5 + sat) * fieldMult;
        const isTitleHit = inHeading || (sectionCount === 1 && inMeta) || Boolean(c.stemTerms?.has(t));
        matched.push({ term: t, weight: w });
        matchedByTerm.set(t, { weight: w, rawScore, isTitleHit });
      } else if (inMeta) {
        // Multi-section files inherit file-name terms in every section, but a description term only when NO
        // sibling section owns it directly.
        if (sectionCount === 1) {
          const docFreq = df.get(t) || 1;
          const w = idfDenom > 0 ? Math.log(1 + N / docFreq) / idfDenom : 1;
          const sat = 1 / (1 + K1 * lenNorm);
          const rawScore = w * (0.5 + sat) * 1.16;
          matched.push({ term: t, weight: w });
          matchedByTerm.set(t, { weight: w, rawScore, isTitleHit: true });
        } else if (c.stemTerms?.has(t) || !ownSet?.has(t)) {
          const docFreq = df.get(t) || 1;
          const w = idfDenom > 0 ? Math.log(1 + N / docFreq) / idfDenom : 1;
          const rawScore = w * 0.85;
          matched.push({ term: t, weight: w });
          matchedByTerm.set(t, { weight: w, rawScore, isTitleHit: true });
        }
      }
    }

    if (matched.length > 0) {
      const { score, concepts, titleHits, hasSpecificCjkPhrase } = aggregateMatchedConcepts(queryTokens, matchedByTerm);
      if (score > 0) {
        ranked.push({ ...c, score, matched, concepts, hasSpecificCjkPhrase, titleHits });
      }
    }
  });
  ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return { queryTerms, queryConceptCount, ranked };
}

/**
 * Strip local home-directory prefixes and Antigravity `@[...]` attachment wrappers from recall queries
 * so boilerplate paths/usernames never match unrelated topics.
 */
function cleanRecallQuery(query) {
  let text = String(query || "");
  // Unwrap @[conversation:"Title"] to just its inner title.
  text = text.replace(/@\[conversation:\s*"([^"]*)"\]/g, " $1 ");
  // Replace filesystem path mentions like @[/Users/alice/Downloads/app.tar.gz] with just the basename.
  text = text.replace(/@\[((?:\/|[A-Za-z]:\\|~\/)[^\]]+)\]/g, (_, inner) => {
    const parts = String(inner).trim().split(/[/\\]+/).filter(Boolean);
    return parts.length > 0 ? ` ${parts[parts.length - 1]} ` : " ";
  });
  // Scrub bare local user home prefixes outside @[...] as well.
  text = text.replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^/\s\\\]"']+[/\\]/g, " ");
  return text;
}

/** Keep the start and end of a long request: that is where the ask is; the middle is usually pasted material. */
function boundQuery(query, maxChars) {
  const text = String(query || "");
  const max = Math.max(200, Number(maxChars) || DEFAULT_RECALL_CONFIG.maxQueryChars);
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.67);
  return `${text.slice(0, head)}\n${text.slice(-(max - head))}`;
}

function passesFloor(candidate, cfg, queryConceptCount = 0) {
  const longScale = queryConceptCount <= 18 ? 1 : Math.pow(queryConceptCount / 18, 0.6);
  const scaledMinScore = cfg.minScore * longScale;
  // Require a steeper score when none of the matched terms appear in the section heading/title,
  // especially on long queries where incidental body overlap accumulates rapidly.
  const hasTitleInfo = candidate.headingTerms instanceof Set || candidate.titleTerms instanceof Set;
  const bodyOnlyMult = 1.35 + Math.max(0, longScale - 1) * 0.35;
  const floor = !hasTitleInfo || candidate.titleHits > 0 ? scaledMinScore : scaledMinScore * bodyOnlyMult;
  const minConcepts =
    queryConceptCount <= 22
      ? cfg.minMatchedTerms
      : Math.max(cfg.minMatchedTerms, Math.round(cfg.minMatchedTerms * Math.sqrt(queryConceptCount / 22)));

  if (candidate.concepts >= minConcepts) return candidate.score >= floor;
  if (candidate.hasSpecificCjkPhrase && candidate.score >= floor) return true;
  // A lone matched term must be a specific identifier that is rare in the corpus (e.g. `box01`, `remote_exec.py`).
  const specific = candidate.matched.some((m) => m.weight >= 0.75 && isSpecificToken(m.term));
  return specific && candidate.score >= scaledMinScore * 0.75;
}

/**
 * Select the sections to recall for `query`, excluding ids already recalled and topic files
 * already read/written in the current compaction epoch.
 */
export function selectRelevantSections(
  query,
  candidates,
  cfg = DEFAULT_RECALL_CONFIG,
  excludeIds = new Set(),
  excludeFiles = new Set(),
) {
  const merged = { ...DEFAULT_RECALL_CONFIG, ...(cfg || {}) };
  const cleaned = cleanRecallQuery(boundQuery(query, merged.maxQueryChars));
  const { queryTerms, queryConceptCount, ranked } = scoreSections(cleaned, candidates);
  const bestPassing = ranked.find((c) => passesFloor(c, merged, queryConceptCount));
  const eligible = ranked.filter(
    (c) => !excludeIds.has(c.id) && !excludeFiles.has(c.file) && passesFloor(c, merged, queryConceptCount),
  );
  if (eligible.length === 0) {
    return { queryTermCount: queryTerms.length, hitCount: ranked.length, topScore: ranked[0]?.score || 0, selected: [] };
  }
  // Anchor relativeCutoff on the globally best passing match (even if already recalled or suppressed in
  // this epoch) so excluding the active main topic does not fall back to low-scoring incidental noise.
  const best = bestPassing ? Math.max(bestPassing.score, eligible[0].score) : eligible[0].score;
  const maxItems = Math.max(1, Number(merged.maxItems) || 3);
  const maxPerFile = Math.max(1, Number(merged.maxPerFile) || 2);
  const perFileCount = new Map();
  const selected = [];
  for (const c of eligible) {
    if (c.score < best * merged.relativeCutoff) break;
    const seen = perFileCount.get(c.file) || 0;
    if (seen >= maxPerFile) continue;
    perFileCount.set(c.file, seen + 1);
    selected.push(c);
    if (selected.length >= maxItems) break;
  }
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

function locateBestSnippet(fileLines, startIdx, endIdx, lowerQuery, matchedTermSet, descLineIdx = -1) {
  let bestIdx = startIdx;
  let bestRank = -1;
  for (let i = startIdx; i < endIdx; i += 1) {
    const line = fileLines[i] || "";
    const lower = line.toLowerCase();
    let rank = 0;
    if (lowerQuery && lower.includes(lowerQuery)) rank += 100;
    if (matchedTermSet.size > 0) {
      const lineTerms = new Set(tokenize(line));
      for (const t of matchedTermSet) {
        if (lineTerms.has(t)) rank += 1;
      }
    }
    if (rank > bestRank) {
      bestRank = rank;
      bestIdx = i;
    }
  }
  // If the match came solely from the frontmatter description line, point to that line instead of an unrelated body line.
  if (bestRank <= 0 && descLineIdx >= 0 && descLineIdx < fileLines.length) {
    const descLine = fileLines[descLineIdx] || "";
    const descLower = descLine.toLowerCase();
    const descHit =
      (lowerQuery && descLower.includes(lowerQuery)) ||
      [...matchedTermSet].some((t) => new Set(tokenize(descLine)).has(t));
    if (descHit) {
      return { line: descLineIdx + 1, snippet: descLine };
    }
  }
  const s = Math.max(startIdx, bestIdx - 1);
  const e = Math.min(endIdx, bestIdx + 2);
  return { line: bestIdx + 1, snippet: fileLines.slice(s, e).join("\n") };
}

function collectStandaloneH1Headings(body) {
  const lines = String(body || "").split("\n");
  const found = [];
  let inFence = false;
  let fenceMarker = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fence[1][0];
      } else if (fence[1][0] === fenceMarker) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    const h1 = line.match(/^#\s+(.+?)\s*#*\s*$/);
    if (h1) found.push({ title: h1[1].trim(), lineNum: i + 1 });
  }
  return found;
}

/**
 * Search across USER.md, current project MEMORY.md & topics/*.md (or all projects).
 * Reuses the CJK-bigram + camelCase + BM25 recall engine alongside exact-substring boosts,
 * with a per-file cap so one large file cannot dominate all results.
 */
export async function searchMemories(
  paths,
  project,
  query,
  { includeAllProjects = false, limit = 20, maxPerFile = 2 } = {},
) {
  const q = String(query || "").trim();
  if (!q) return [];
  const lowerQuery = q.toLowerCase();

  const targets = [];
  const readableUserFile = resolveUserFileForReadSync(paths);
  if (readableUserFile) {
    try {
      targets.push({ scope: "user", label: "USER.md", filePath: assertWithinDataDir(paths.dataDir, readableUserFile) });
    } catch {
      // Skip unsafe path
    }
  }

  const projectKeys = includeAllProjects
    ? existsSync(paths.projectsDir)
      ? (await readdir(paths.projectsDir).catch(() => [])).sort()
      : []
    : project?.key
      ? [project.key]
      : [];

  for (const key of projectKeys) {
    const proj = getProjectPaths(paths, key);
    if (existsSync(proj.memoryFile)) {
      try {
        targets.push({
          scope: "project",
          projectKey: key,
          label: `${key}/MEMORY.md`,
          filePath: assertWithinDataDir(paths.dataDir, proj.memoryFile),
        });
      } catch {
        // Skip unsafe path
      }
    }
    if (existsSync(proj.topicsDir)) {
      try {
        const safeDir = assertWithinDataDir(paths.dataDir, proj.topicsDir);
        const files = (await readdir(safeDir).catch(() => [])).filter((f) => f.endsWith(".md")).sort();
        for (const file of files) {
          try {
            targets.push({
              scope: "topic",
              projectKey: key,
              topic: file,
              label: `${key}/topics/${file}`,
              filePath: assertWithinDataDir(paths.dataDir, join(safeDir, file)),
            });
          } catch {
            // Skip symlinked/escaping topic
          }
        }
      } catch {
        // Skip unsafe topicsDir
      }
    }
  }

  const candidates = [];
  for (const target of targets) {
    const content = await readFile(target.filePath, "utf8").catch(() => "");
    if (!content.trim()) continue;
    const fileLines = content.split("\n");
    const isTopic = target.scope === "topic";
    const { meta, body } = isTopic ? parseTopicFile(content) : { meta: {}, body: content };
    const description = String(meta.description || "");
    const prefix = content.slice(0, content.length - body.length);
    const bodyOffsetLines = prefix ? (prefix.match(/\n/g) || []).length : 0;
    const descLineIdx =
      isTopic && bodyOffsetLines > 0
        ? fileLines.slice(0, bodyOffsetLines).findIndex((l) => /^description\s*:/i.test(l))
        : -1;
    const stem = isTopic ? target.topic.replace(/\.md$/, "") : target.label;

    let sections = splitSections(body, stem);
    if (sections.length === 0) {
      sections = [{ headingPath: [stem], heading: stem, body: content.trim(), startLine: 1, endLine: fileLines.length }];
    }

    const coveredLines = new Set();
    const fileMetaTokens = isTopic ? tokenize(`${stem.replace(/[-_]/g, " ")} ${description}`) : [];
    const fileMetaTerms = new Set(fileMetaTokens);
    const stemTerms = isTopic ? tokenizeStem(stem) : new Set();
    for (let sIdx = 0; sIdx < sections.length; sIdx += 1) {
      const section = sections[sIdx];
      const startIdx = Math.max(0, Math.min(fileLines.length - 1, bodyOffsetLines + (section.startLine || 1) - 1));
      const endIdx = Math.max(
        startIdx + 1,
        Math.min(fileLines.length, bodyOffsetLines + (section.endLine || section.startLine || 1)),
      );
      for (let li = startIdx; li < endIdx; li += 1) coveredLines.add(li);
      const headingTokens = tokenize(section.heading);
      const headingTerms = new Set(headingTokens);
      const terms = [...headingTokens, ...headingTokens, ...tokenize(section.body)];
      candidates.push({
        id: `${target.label}#${sIdx}:${section.heading}`,
        file: target.label,
        target,
        heading: section.heading,
        description,
        body: section.body,
        headingTerms,
        fileMetaTerms,
        stemTerms,
        titleTerms: new Set([...headingTerms, ...fileMetaTerms]),
        terms,
        fileLines,
        startIdx,
        endIdx,
        descLineIdx,
      });
    }

    // Preserve file-level `# H1` lines that had no standalone body before the first `##` section.
    for (const h1 of collectStandaloneH1Headings(body)) {
      const lineIdx = bodyOffsetLines + h1.lineNum - 1;
      if (lineIdx < 0 || lineIdx >= fileLines.length || coveredLines.has(lineIdx)) continue;
      const headingTokens = tokenize(h1.title);
      const headingTerms = new Set(headingTokens);
      candidates.push({
        id: `${target.label}#h1:${h1.lineNum}:${h1.title}`,
        file: target.label,
        target,
        heading: h1.title,
        description: "",
        body: fileLines[lineIdx],
        headingTerms,
        fileMetaTerms: new Set(),
        titleTerms: headingTerms,
        terms: [...headingTokens, ...headingTokens],
        fileLines,
        startIdx: lineIdx,
        endIdx: lineIdx + 1,
        descLineIdx: -1,
      });
    }
  }

  if (candidates.length === 0) return [];

  const { ranked } = scoreSections(q, candidates);
  const scoredById = new Map();
  for (const item of ranked) {
    scoredById.set(item.id, item);
  }

  for (const c of candidates) {
    const exactMatch =
      c.body.toLowerCase().includes(lowerQuery) ||
      c.heading.toLowerCase().includes(lowerQuery) ||
      c.description.toLowerCase().includes(lowerQuery);
    if (!exactMatch) continue;
    const existing = scoredById.get(c.id);
    if (existing) {
      existing.score += 3;
    } else {
      scoredById.set(c.id, { ...c, score: 3, matched: [] });
    }
  }

  const ordered = [...scoredById.values()]
    .map((item) =>
      // Auto-generated `## Topic Index` lines in MEMORY.md merely mirror topic descriptions;
      // gently discount them so the actual topic files outrank their one-line index pointers.
      item.target.scope === "project" && item.heading === "Topic Index"
        ? { ...item, score: item.score * 0.6 }
        : item,
    )
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.target.label.localeCompare(b.target.label) ||
        a.startIdx - b.startIdx,
    );

  const maxLimit = Math.max(1, Math.min(50, Number(limit) || 20));
  const perFileCap = Math.max(1, Number(maxPerFile) || 2);
  const perFileCount = new Map();
  const hits = [];

  for (const item of ordered) {
    const seen = perFileCount.get(item.file) || 0;
    if (seen >= perFileCap) continue;
    perFileCount.set(item.file, seen + 1);
    const matchedTermSet = new Set((item.matched || []).map((m) => m.term));
    const { line, snippet } = locateBestSnippet(
      item.fileLines,
      item.startIdx,
      item.endIdx,
      lowerQuery,
      matchedTermSet,
      item.descLineIdx,
    );
    hits.push({
      ...item.target,
      heading: item.heading,
      line,
      score: Math.round(item.score * 100) / 100,
      snippet,
    });
    if (hits.length >= maxLimit) break;
  }

  return hits;
}
