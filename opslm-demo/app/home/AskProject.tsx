"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ask, askHybrid, bestSentence, buildIndex, tokenize } from "../../lib/ask.mjs";
import { EMBED_MODEL, denseScores, embed, fromBase64, loadEmbedder } from "../../lib/embed.mjs";

const BLOB = "https://github.com/dilipna/OPsVerse/blob/main";
const SUGGESTIONS = [
  "How do you stop prompt injection?",
  "What happens if the classifier errors?",
  "Why hybrid search instead of dense only?",
  "How was the LLM judge validated?",
  "What can the agent not do?",
  "Why Qdrant over pgvector?",
  "What are the known limitations?",
  "Was continuous batching faster?",
];

type Chunk = { id: string; path: string; title: string; heading: string; text: string };
type Split = { n: number; hit1: number; hit3: number; misses: string[] };
type Mode = { dev: Split; heldout: Split };
type Corpus = {
  files: number;
  chunks: Chunk[];
  evaluation: { keyword: Mode; hybrid: Mode; fusion: string };
};
type Hit = {
  chunk: Chunk;
  score: number;
  matched?: number;
  keywordRank?: number | null;
  semanticRank?: number;
};
type Vectors = { data: Int8Array; scales: Float32Array };
type Extractor = Awaited<ReturnType<typeof loadEmbedder>>;
type Semantic = "idle" | "loading" | "ready" | "failed";

const MODEL_MB = Math.round(EMBED_MODEL.bytes / 1e6);

const slug = (h: string) =>
  h
    .split(" › ")
    .pop()!
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, "")
    .trim()
    .replace(/\s+/g, "-");

/** Wraps question terms in <mark>; matching is on stems, like the keyword ranker. */
function highlight(text: string, question: string): ReactNode[] {
  const q = new Set(tokenize(question));
  return text
    .split(/(\b[\w-]+\b)/)
    .map((part, i) =>
      /\w/.test(part) && tokenize(part).some((t) => q.has(t)) ? <mark key={i}>{part}</mark> : part,
    );
}

const snippet = (text: string, max = 300) =>
  text.length > max ? `${text.slice(0, max).replace(/\s+\S*$/, "")} …` : text;

export default function AskProject() {
  const [corpus, setCorpus] = useState<Corpus | null>(null);
  const [failed, setFailed] = useState(false);
  const [question, setQuestion] = useState("");
  const [asked, setAsked] = useState("");
  const [result, setResult] = useState<{
    hits: Hit[];
    ms: number;
    hybrid: boolean;
    answer: string;
  } | null>(null);
  const [semantic, setSemantic] = useState<Semantic>("idle");
  const [verified, setVerified] = useState(0);
  const [preferHybrid, setPreferHybrid] = useState(true);
  const root = useRef<HTMLDivElement>(null);
  const model = useRef<{ extractor: Extractor; vectors: Vectors } | null>(null);
  const latest = useRef("");

  // Load the passages only when the section approaches the viewport.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let started = false;
    const load = () => {
      if (started) return;
      started = true;
      fetch("/ask.json")
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then(setCorpus)
        .catch(() => setFailed(true));
    };
    if (!("IntersectionObserver" in window)) return load();
    const io = new IntersectionObserver((e) => e[0].isIntersecting && load(), {
      rootMargin: "600px",
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const index = useMemo(() => (corpus ? buildIndex(corpus.chunks) : null), [corpus]);

  // The embedding model downloads only once a visitor starts using Ask, never on page load.
  function startSemantic() {
    if (semantic !== "idle") return;
    setSemantic("loading");
    Promise.all([
      fetch("/ask-vectors.json").then((r) => (r.ok ? r.json() : Promise.reject())),
      loadEmbedder({ onFile: () => setVerified((n) => n + 1) }),
    ])
      .then(([v, extractor]) => {
        model.current = {
          extractor,
          vectors: {
            data: fromBase64(v.data, Int8Array),
            scales: fromBase64(v.scales, Float32Array),
          },
        };
        setSemantic("ready");
      })
      .catch((e) => {
        console.warn("Semantic search unavailable; keyword search still works.", e);
        setSemantic("failed");
      });
  }

  async function rank(text: string, hybrid: boolean) {
    const t0 = performance.now();
    if (hybrid && model.current && index) {
      const { extractor, vectors } = model.current;
      const [q] = await embed(extractor, [text], { query: true });
      const hits = askHybrid(index, text, denseScores(vectors, q), 4) as Hit[];
      const answer = hits[0] ? bestSentence(hits[0].chunk.text, text) : "";
      return { hits, ms: performance.now() - t0, hybrid: true, answer };
    }
    const hits = ask(index!, text, 4) as Hit[];
    const answer = hits[0] ? bestSentence(hits[0].chunk.text, text) : "";
    return { hits, ms: performance.now() - t0, hybrid: false, answer };
  }

  async function run(q: string, hybrid = preferHybrid) {
    const text = q.trim();
    setQuestion(text);
    startSemantic();
    if (!index || !text) return;
    latest.current = text;
    const r = await rank(text, hybrid && semantic === "ready");
    if (latest.current !== text) return; // a newer question won
    setResult(r);
    setAsked(text);
  }

  // When the model finishes loading, upgrade the answer already on screen.
  useEffect(() => {
    if (semantic === "ready" && preferHybrid && asked && result && !result.hybrid) {
      void rank(asked, true).then((r) => latest.current === asked && setResult(r));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [semantic]);

  function switchMode(hybrid: boolean) {
    setPreferHybrid(hybrid);
    if (asked) void rank(asked, hybrid && semantic === "ready").then(setResult);
  }

  const top = result?.hits[0];
  const ev = corpus?.evaluation;
  const total = Object.keys(EMBED_MODEL.files).length;
  const status =
    semantic === "ready"
      ? "Hybrid search ready: keyword + embeddings"
      : semantic === "loading"
        ? `Loading the embedding model (${MODEL_MB} MB, once), ${verified}/${total} files verified…`
        : semantic === "failed"
          ? "Embedding model unavailable here; using keyword search"
          : "Keyword search now; the embedding model loads when you ask";

  return (
    <div className="ask" ref={root}>
      <form
        className="ask-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(question);
        }}
      >
        <label htmlFor="ask-input" className="sr-only">
          Ask a question about RYPE
        </label>
        <input
          id="ask-input"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onFocus={startSemantic}
          placeholder={index ? "Ask anything about how RYPE was built…" : "Loading the docs…"}
          maxLength={300}
          autoComplete="off"
        />
        <button type="submit" disabled={!index}>
          Ask
        </button>
      </form>
      <div className="ask-suggest" aria-label="Example questions">
        {SUGGESTIONS.map((s) => (
          <button key={s} type="button" onClick={() => void run(s)} disabled={!index}>
            {s}
          </button>
        ))}
      </div>
      <div className="ask-mode">
        <span className={`ask-status ${semantic}`} role="status">
          <i aria-hidden="true" /> {status}
        </span>
        <span className="ask-toggle" role="group" aria-label="Retrieval mode">
          <button
            type="button"
            aria-pressed={preferHybrid}
            onClick={() => switchMode(true)}
            disabled={semantic === "failed"}
          >
            Hybrid
          </button>
          <button type="button" aria-pressed={!preferHybrid} onClick={() => switchMode(false)}>
            Keyword only
          </button>
        </span>
      </div>
      {failed && <p className="ask-empty">The documentation index could not load. Please retry.</p>}

      <div aria-live="polite">
        {result && !top && (
          <p className="ask-empty">
            No passage shares a word with that question. Keyword search needs at least one term the
            documentation uses; hybrid search will answer once the embedding model has loaded.
          </p>
        )}
        {top && (
          <div className="ask-result" key={`${asked}-${result!.hybrid}`}>
            <div className="ask-answer">
              <small>MOST RELEVANT SENTENCE · {result!.hybrid ? "HYBRID" : "KEYWORD"}</small>
              <p>{highlight(result!.answer, asked)}</p>
              <span>
                from {top.chunk.title}
                {top.chunk.heading ? ` › ${top.chunk.heading}` : ""}
              </span>
            </div>
            <ol className="ask-sources">
              {result!.hits.map((h, i) => (
                <li key={h.chunk.id} style={{ animationDelay: `${i * 70}ms` }}>
                  <a
                    href={`${BLOB}/${h.chunk.path}${h.chunk.heading ? `#${slug(h.chunk.heading)}` : ""}`}
                  >
                    <b>[{i + 1}]</b> {h.chunk.title}
                    {h.chunk.heading && <em> › {h.chunk.heading}</em>} ↗
                  </a>
                  <code>{h.chunk.path}</code>
                  <p>{highlight(snippet(h.chunk.text), asked)}</p>
                  <span className="ask-score">
                    {result!.hybrid
                      ? `keyword ${h.keywordRank ? `#${h.keywordRank}` : "–"} · semantic #${h.semanticRank}`
                      : `BM25 ${h.score.toFixed(2)}`}
                  </span>
                </li>
              ))}
            </ol>
            <p className="ask-meta">
              {result!.hybrid
                ? `Embedded your question and fused two rankings of ${corpus!.chunks.length} passages in ${result!.ms.toFixed(0)} ms.`
                : `Ranked ${corpus!.chunks.length} passages in ${result!.ms.toFixed(1)} ms.`}{" "}
              It all runs in your browser; your question is never sent anywhere. No model wrote this
              answer: every word is quoted from the repository.
            </p>
          </div>
        )}
      </div>

      {ev && (
        <details className="ask-eval">
          <summary>
            Measured, not assumed: held-out hit@3 keyword{" "}
            <b>
              {ev.keyword.heldout.hit3}/{ev.keyword.heldout.n}
            </b>
            , hybrid{" "}
            <b>
              {ev.hybrid.heldout.hit3}/{ev.hybrid.heldout.n}
            </b>
          </summary>
          <table className="ask-eval-table">
            <thead>
              <tr>
                <th>Retrieval</th>
                <th>dev hit@1</th>
                <th>dev hit@3</th>
                <th>held-out hit@1</th>
                <th>held-out hit@3</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ["Keyword (BM25)", ev.keyword],
                  ["Hybrid (BM25 + embeddings)", ev.hybrid],
                ] as const
              ).map(([name, m]) => (
                <tr key={name}>
                  <td>{name}</td>
                  <td>
                    {m.dev.hit1}/{m.dev.n}
                  </td>
                  <td>
                    {m.dev.hit3}/{m.dev.n}
                  </td>
                  <td>
                    {m.heldout.hit1}/{m.heldout.n}
                  </td>
                  <td>
                    {m.heldout.hit3}/{m.heldout.n}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>
            Retrieval over {corpus!.files} files ({corpus!.chunks.length} passages) is scored on{" "}
            <a href={`${BLOB}/evalsets/ask-v1.json`}>
              {ev.keyword.dev.n + ev.keyword.heldout.n} questions
            </a>{" "}
            written before the retriever first ran, each labelled with the files that answer it. The
            dev half was used to fix a chunking bug and a stemming gap in keyword search; the
            held-out half was never used for tuning. Hybrid search is one configuration chosen in
            advance ({EMBED_MODEL.id}, 8-bit, {ev.fusion}), not tuned on either half.
          </p>
          <p>
            Supply chain: the model is pinned to one Hugging Face commit and every file is checked
            against a SHA-256 in your browser before use; the ONNX runtime is served by this site,
            not a CDN. CI recomputes all of these numbers with this exact code.
          </p>
          {ev.keyword.dev.misses.length + ev.keyword.heldout.misses.length > 0 && (
            <>
              <p>
                Questions keyword search missed (no labelled file in its top 3). Try them both ways:
              </p>
              <ul>
                {[
                  ...ev.keyword.heldout.misses.map((q) => [q, "held-out"]),
                  ...ev.keyword.dev.misses.map((q) => [q, "dev"]),
                ].map(([q, s]) => (
                  <li key={q}>
                    <button type="button" onClick={() => void run(q)} disabled={!index}>
                      {q}
                    </button>{" "}
                    <small>{s}</small>
                  </li>
                ))}
              </ul>
            </>
          )}
        </details>
      )}
    </div>
  );
}
