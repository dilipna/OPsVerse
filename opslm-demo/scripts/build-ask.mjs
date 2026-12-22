// Builds the data for the "Ask the project" section from the repository's own docs:
//
//   public/ask.json                 passages (chunked by heading) and the evaluation
//   public/ask-vectors.json         one int8 embedding per passage (lib/embed.mjs model)
//   scripts/ask-query-vectors.json  embeddings of the evaluation questions (not shipped)
//
// The evaluation scores keyword search (BM25) and hybrid search (BM25 + embeddings,
// reciprocal rank fusion) with the exact ranking code the page runs (lib/ask.mjs).
//
//   node opslm-demo/scripts/build-ask.mjs           # write (downloads the pinned model)
//   node opslm-demo/scripts/build-ask.mjs --check   # CI: no model, recomputes from stored vectors
//   node opslm-demo/scripts/build-ask.mjs --report  # per-question results for both modes
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { askHybrid, buildIndex, chunkMarkdown, evaluate } from "../lib/ask.mjs";
import {
  EMBED_MODEL,
  denseScores,
  embed,
  fromBase64,
  loadEmbedder,
  quantize,
  toBase64,
} from "../lib/embed.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const list = (dir) =>
  fs
    .readdirSync(path.join(root, dir))
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => `${dir}/${f}`);

// Documents that explain the project. Runbook content (the product's own corpus) and
// historical planning notes are left out so answers describe the system, not Kubernetes.
const EXCLUDE = new Set([
  "docs/demo-runbook.md",
  "docs/opslm-before-after-runbook.md",
  "docs/opslm-before-after-aws-runbook.md",
  "docs/local-research.md",
  "docs/migration-plan.md",
]);
const files = [
  "README.md",
  ...list("docs"),
  ...list("docs/security"),
  ...list("docs/adr"),
  ...list("docs/blog"),
  ...list("docs/reports"),
].filter((f) => !EXCLUDE.has(f));

const OUT = {
  corpus: path.join(root, "opslm-demo/public/ask.json"),
  vectors: path.join(root, "opslm-demo/public/ask-vectors.json"),
  queries: path.join(root, "opslm-demo/scripts/ask-query-vectors.json"),
};
const MODEL = {
  id: EMBED_MODEL.id,
  revision: EMBED_MODEL.revision,
  dtype: EMBED_MODEL.dtype,
  dim: EMBED_MODEL.dim,
};
const check = process.argv.includes("--check");
const report = process.argv.includes("--report");

const chunks = files
  .flatMap((f) => chunkMarkdown(f, read(f)))
  .map(({ id, path: p, title, heading, text }) => ({ id, path: p, title, heading, text }));
const index = buildIndex(chunks);
const questions = JSON.parse(read("evalsets/ask-v1.json"));
const allQuestions = [...questions.dev, ...questions.heldout].map((x) => x.q);
// What the vectors were computed from: passage identity and text, and the model.
const corpusDigest = createHash("sha256")
  .update(JSON.stringify([MODEL, chunks.map((c) => [c.id, c.title, c.heading, c.text])]))
  .digest("hex");
export const passageText = (c) => `${c.title}${c.heading ? ` › ${c.heading}` : ""}\n${c.text}`;

let vectorsDoc;
let queriesDoc;
if (check || report) {
  for (const p of [OUT.vectors, OUT.queries])
    if (!fs.existsSync(p))
      throw new Error(`${path.relative(root, p)} is missing; run build-ask.mjs`);
  vectorsDoc = JSON.parse(fs.readFileSync(OUT.vectors, "utf8"));
  queriesDoc = JSON.parse(fs.readFileSync(OUT.queries, "utf8"));
  if (vectorsDoc.corpus !== corpusDigest || queriesDoc.corpus !== corpusDigest)
    throw new Error(
      "Ask passages changed since the embeddings were computed; run node opslm-demo/scripts/build-ask.mjs",
    );
  const missing = allQuestions.filter((q) => !(q in queriesDoc.questions));
  if (missing.length) throw new Error(`No stored embedding for: ${missing.join(" | ")}`);
} else {
  const extractor = await loadEmbedder({ browser: false });
  const docVectors = [];
  for (let i = 0; i < chunks.length; i += 32)
    docVectors.push(...(await embed(extractor, chunks.slice(i, i + 32).map(passageText))));
  const { data, scales } = quantize(docVectors);
  vectorsDoc = {
    schema: 1,
    generated_by: "node opslm-demo/scripts/build-ask.mjs",
    model: MODEL,
    corpus: corpusDigest,
    count: chunks.length,
    scales: toBase64(scales),
    data: toBase64(data),
  };
  const qv = await embed(extractor, allQuestions, { query: true });
  queriesDoc = {
    schema: 1,
    generated_by: "node opslm-demo/scripts/build-ask.mjs",
    model: MODEL,
    corpus: corpusDigest,
    questions: Object.fromEntries(allQuestions.map((q, i) => [q, toBase64(qv[i])])),
  };
}

const stored = {
  data: fromBase64(vectorsDoc.data, Int8Array),
  scales: fromBase64(vectorsDoc.scales, Float32Array),
};
const hybridRank = (q, k) =>
  askHybrid(index, q, denseScores(stored, fromBase64(queriesDoc.questions[q], Float32Array)), k);
const summarize = (r) => ({
  n: r.n,
  hit1: r.hit1,
  hit3: r.hitk,
  misses: r.rows.filter((x) => !x.rank).map((x) => x.q),
});
const modes = {
  keyword: (split) => evaluate(index, questions[split], 3),
  hybrid: (split) => evaluate(index, questions[split], 3, hybridRank),
};
const evaluation = {
  dataset: "evalsets/ask-v1.json",
  k: 3,
  model: MODEL,
  fusion: "reciprocal rank fusion, k = 60",
  keyword: { dev: summarize(modes.keyword("dev")), heldout: summarize(modes.keyword("heldout")) },
  hybrid: { dev: summarize(modes.hybrid("dev")), heldout: summarize(modes.hybrid("heldout")) },
};

if (report) {
  for (const [mode, run] of Object.entries(modes))
    for (const split of ["dev", "heldout"]) {
      const r = run(split);
      console.log(`\n${mode} ${split}: hit@1 ${r.hit1}/${r.n}, hit@3 ${r.hitk}/${r.n}`);
      for (const row of r.rows)
        console.log(`  ${row.rank ?? "-"}  ${row.q}\n       ${row.got.join("\n       ")}`);
    }
  process.exit(0);
}

const renders = {
  corpus:
    JSON.stringify({
      schema: 2,
      generated_by: "node opslm-demo/scripts/build-ask.mjs",
      files: files.length,
      evaluation,
      chunks,
    }) + "\n",
  vectors: JSON.stringify(vectorsDoc) + "\n",
  queries: JSON.stringify(queriesDoc, null, 1) + "\n",
};
const line = (e) =>
  `held-out hit@3 keyword ${e.keyword.heldout.hit3}/${e.keyword.heldout.n}, hybrid ${e.hybrid.heldout.hit3}/${e.hybrid.heldout.n}`;
if (check) {
  for (const [name, text] of Object.entries(renders))
    if (fs.readFileSync(OUT[name], "utf8") !== text)
      throw new Error(
        `${path.relative(root, OUT[name])} is stale; run node opslm-demo/scripts/build-ask.mjs`,
      );
  console.log(
    `Ask corpus current: ${files.length} files, ${chunks.length} passages; ${line(evaluation)}`,
  );
} else {
  for (const [name, text] of Object.entries(renders)) fs.writeFileSync(OUT[name], text);
  console.log(
    `Ask data written: ${files.length} files, ${chunks.length} passages, vectors ${(renders.vectors.length / 1024).toFixed(0)} KB; ${line(evaluation)}`,
  );
}
