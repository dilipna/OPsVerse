// "Ask the project": retrieval over RYPE's own documentation, run in the browser.
// The build script (scripts/build-ask.mjs) and the page import this same file, so the
// evaluation numbers shown on the site are measured on exactly this ranking code.

const STOP = new Set(
  (
    "a about after all also an and any are as at be been but by can could did do does " +
    "for from had has have how i if in into is it its me my no not of on or our should so " +
    "than that the their them then there these they this those to too used using via was " +
    "we were what when where which while who why will with would you your"
  ).split(" "),
);

/** Very light stemmer: enough to match "injections" with "injection". */
export function stem(t) {
  if (t.length > 5 && t.endsWith("ing")) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith("ies")) return `${t.slice(0, -3)}y`;
  if (t.length > 4 && t.endsWith("ed")) return t.slice(0, -2);
  if (t.length > 4 && /(ch|sh|x|z|ss)es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  return t;
}

export function tokenize(text) {
  return (
    String(text)
      .toLowerCase()
      .match(/[a-z0-9]+(?:[-][a-z0-9]+)*/g) || []
  )
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map(stem);
}

/** Split Markdown into heading-scoped passages of at most `max` characters. */
export function chunkMarkdown(path, markdown, max = 900) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const chunks = [];
  const trail = [];
  let title = path;
  let buffer = [];
  let inFence = false;
  const flush = () => {
    const text = buffer
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    buffer = [];
    if (text.replace(/[^a-zA-Z]/g, "").length < 60) return;
    const paragraphs = text.split(/\n\n+/).flatMap((p) => splitLong(p, max));
    let part = "";
    for (const p of paragraphs) {
      if (part && part.length + p.length + 2 > max) {
        chunks.push({ path, title, heading: trail.join(" › "), text: part });
        part = "";
      }
      part = part ? `${part}\n\n${p}` : p;
    }
    if (part) chunks.push({ path, title, heading: trail.join(" › "), text: part });
  };
  for (const line of lines) {
    if (/^```/.test(line)) inFence = !inFence;
    const h = !inFence && line.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      flush();
      const level = h[1].length;
      const name = h[2].replace(/[`*_]/g, "").trim();
      if (level === 1) {
        title = name;
        trail.length = 0;
      } else {
        trail.length = Math.max(0, level - 2);
        trail.push(name);
      }
      continue;
    }
    buffer.push(line);
  }
  flush();
  return chunks.map((c, i) => ({ id: `${path}#${i}`, ...c, text: cleanMarkdown(c.text) }));
}

/** Break an over-long block at line ends; a table keeps its header row on every piece. */
function splitLong(block, max) {
  if (block.length <= max) return [block];
  const lines = block.split("\n");
  const isTable = lines[0].startsWith("|") && /^\|[\s:|-]+\|$/.test(lines[1] ?? "");
  const header = isTable ? `${lines[0]}\n${lines[1]}\n` : "";
  const body = isTable ? lines.slice(2) : lines;
  const pieces = [];
  let piece = "";
  for (const line of body) {
    if (piece && header.length + piece.length + line.length + 1 > max) {
      pieces.push(header + piece);
      piece = "";
    }
    piece = piece ? `${piece}\n${line}` : line;
  }
  if (piece) pieces.push(header + piece);
  return pieces;
}

export function cleanMarkdown(text) {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/\*\*|__/g, "")
    .replace(/(^|[\s(])\*([^*\n]+?)\*(?=$|[\s).,;:])/gm, "$1$2")
    .replace(/`/g, "")
    .replace(/^>\s?/gm, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

/** Precompute term statistics once per corpus. */
export function buildIndex(chunks) {
  const docs = chunks.map((c) => {
    const tf = new Map();
    for (const t of tokenize(c.text)) tf.set(t, (tf.get(t) || 0) + 1);
    // Titles and headings say what a passage is about; count them three times.
    for (const t of tokenize(`${c.title} ${c.heading}`)) tf.set(t, (tf.get(t) || 0) + 3);
    let length = 0;
    for (const n of tf.values()) length += n;
    return { tf, length };
  });
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  const avg = docs.reduce((n, d) => n + d.length, 0) / (docs.length || 1);
  return { chunks, docs, df, avg };
}

const validQuestion = (q) => typeof q === "string" && q.trim().length > 0 && q.length <= 300;

/** BM25 (k1 = 1.2, b = 0.75) score of every passage, or null when nothing is searchable. */
export function bm25Scores(index, question) {
  if (!validQuestion(question)) return null;
  const q = [...new Set(tokenize(question))];
  if (!q.length) return null;
  const n = index.docs.length;
  const scores = new Float64Array(n);
  const matched = new Uint16Array(n);
  index.docs.forEach((d, i) => {
    for (const t of q) {
      const tf = d.tf.get(t);
      if (!tf) continue;
      matched[i] += 1;
      const df = index.df.get(t) || 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      scores[i] += (idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * d.length) / index.avg));
    }
  });
  return { scores, matched };
}

// One passage per file keeps an answer from repeating a single document.
function topPerFile(entries, k) {
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    if (seen.has(e.chunk.path)) continue;
    seen.add(e.chunk.path);
    out.push(e);
    if (out.length === k) break;
  }
  return out;
}

const byScore = (a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id);

/** Keyword search: BM25 over passages, best passage per file. */
export function ask(index, question, k = 4) {
  const bm = bm25Scores(index, question);
  if (!bm) return [];
  const scored = [];
  index.chunks.forEach((chunk, i) => {
    if (bm.matched[i]) scored.push({ chunk, score: bm.scores[i], matched: bm.matched[i] });
  });
  return topPerFile(scored.sort(byScore), k);
}

/** 1-based rank of each passage under `score`; passages with `keep` false get no rank. */
function ranks(index, score, keep) {
  const order = index.chunks
    .map((chunk, i) => ({ chunk, i, score: score[i] }))
    .filter((e) => keep(e.i))
    .sort(byScore);
  const r = new Map();
  order.forEach((e, j) => r.set(e.i, j + 1));
  return r;
}

/**
 * Hybrid search: reciprocal rank fusion (k = 60) of the BM25 ranking and a dense
 * (embedding) ranking. `dense` holds one similarity per passage, aligned with
 * index.chunks. Only passages that match a question term get a keyword rank, so a
 * question with no keyword overlap is answered by the embeddings alone.
 */
export function askHybrid(index, question, dense, k = 4, rrfK = 60) {
  if (!validQuestion(question) || !dense || dense.length !== index.chunks.length) return [];
  const bm = bm25Scores(index, question);
  const kw = bm ? ranks(index, bm.scores, (i) => bm.matched[i] > 0) : new Map();
  const sem = ranks(index, dense, () => true);
  const fused = index.chunks.map((chunk, i) => {
    const keywordRank = kw.get(i) ?? null;
    const semanticRank = sem.get(i);
    const score = (keywordRank ? 1 / (rrfK + keywordRank) : 0) + 1 / (rrfK + semanticRank);
    return { chunk, score, keywordRank, semanticRank };
  });
  return topPerFile(fused.sort(byScore), k);
}

/** Candidate answer sentences of a passage (whitespace-joined, 30-400 characters). */
export function splitSentences(text) {
  return text
    .replace(/\n+/g, " ")
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .filter((s) => s.length > 30 && s.length < 400);
}

/** The sentence of a passage that shares the most question terms: the extractive answer. */
export function bestSentence(text, question) {
  const q = new Set(tokenize(question));
  const sentences = splitSentences(text);
  let best = sentences[0] ?? text.slice(0, 240);
  let bestScore = -1;
  for (const s of sentences) {
    const hits = new Set(tokenize(s).filter((t) => q.has(t))).size;
    if (hits > bestScore) {
      bestScore = hits;
      best = s;
    }
  }
  return best;
}

/**
 * hit@k over questions with one or more acceptable source files. `rank(q, k)` returns
 * ranked hits ({chunk}); it defaults to keyword search.
 */
export function evaluate(index, questions, k = 3, rank = (q, n) => ask(index, q, n)) {
  const rows = questions.map(({ q, expect }) => {
    const got = rank(q, k).map((r) => r.chunk.path);
    const at = got.findIndex((p) => expect.includes(p));
    return { q, expect, got, rank: at === -1 ? null : at + 1 };
  });
  const hit = (n) => rows.filter((r) => r.rank !== null && r.rank <= n).length;
  return { n: rows.length, hit1: hit(1), hitk: hit(k), k, rows };
}
