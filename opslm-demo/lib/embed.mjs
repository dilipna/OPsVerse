// Embedding model for "Ask the project", shared by the build script (Node) and the
// browser, so document vectors and query vectors come from the same model files.
//
// Supply chain: the model is pinned to one Hugging Face commit, and every file the
// library downloads is checked against a SHA-256 below before it is used. A changed,
// missing or unexpected file is refused (fail closed). This mirrors the server-side
// model hash pinning in registry/model-pins.json.

export const EMBED_MODEL = {
  id: "Xenova/bge-small-en-v1.5",
  revision: "ea104dacec62c0de699686887e3f920caeb4f3e3",
  dtype: "q8",
  dim: 384,
  bytes: 34014426, // onnx/model_quantized.onnx, shown to visitors before they download it
  // BGE v1.5 retrieval instruction for short queries (from the model card).
  queryPrefix: "Represent this sentence for searching relevant passages: ",
  // Path inside the repository at `revision` -> SHA-256 of its bytes.
  files: {
    "config.json": "fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350",
    "tokenizer.json": "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
    "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
    "onnx/model_quantized.onnx": "6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4",
  },
};

const REPO_PREFIX = `https://huggingface.co/${EMBED_MODEL.id}/resolve/`;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(buffer) {
  return hex(await globalThis.crypto.subtle.digest("SHA-256", buffer));
}

const isProbe = (init) => {
  if (init?.method && init.method.toUpperCase() === "HEAD") return true;
  const h = init?.headers;
  if (!h) return false;
  if (typeof h.get === "function") return h.has("range");
  return Object.keys(h).some((k) => k.toLowerCase() === "range");
};

/**
 * Wrap a fetch so every request for the pinned model is forced to the pinned commit
 * (some library code paths ask for `main`), only pinned files are fetched, and each
 * full download must match its SHA-256. Range or HEAD probes for pinned files pass
 * through, since their bytes are never used as model data. Other hosts are untouched.
 */
export function pinnedFetch(baseFetch, files = EMBED_MODEL.files, onFile = () => {}) {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (!url.startsWith(REPO_PREFIX)) return baseFetch(input, init);
    const rest = url.slice(REPO_PREFIX.length).split("?")[0];
    const path = decodeURIComponent(rest.slice(rest.indexOf("/") + 1));
    if (!(path in files)) throw new Error(`Refusing unpinned model file: ${path}`);
    const pinnedUrl = `${REPO_PREFIX}${EMBED_MODEL.revision}/${path}`;
    if (isProbe(init)) return baseFetch(pinnedUrl, init);
    const response = await baseFetch(pinnedUrl, init);
    if (!response.ok) return response;
    const body = await response.arrayBuffer();
    const digest = await sha256Hex(body);
    if (digest !== files[path])
      throw new Error(`Model file ${path} failed its SHA-256 check (got ${digest})`);
    onFile(path, body.byteLength);
    return new Response(body, { status: 200, headers: response.headers });
  };
}

/**
 * Load the feature-extraction pipeline with pinned, verified files.
 * In the browser the ONNX runtime is served by this site (/ort), not a CDN.
 */
export async function loadEmbedder({ onFile, browser = typeof window !== "undefined" } = {}) {
  const { env, pipeline } = await import("@huggingface/transformers");
  env.allowLocalModels = false;
  env.fetch = pinnedFetch(globalThis.fetch.bind(globalThis), EMBED_MODEL.files, onFile);
  if (browser && env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = {
      mjs: "/ort/ort-wasm-simd-threaded.mjs",
      wasm: "/ort/ort-wasm-simd-threaded.wasm",
    };
    env.backends.onnx.wasm.numThreads = 1;
  }
  return pipeline("feature-extraction", EMBED_MODEL.id, {
    revision: EMBED_MODEL.revision,
    dtype: EMBED_MODEL.dtype,
    device: browser ? "wasm" : "cpu",
  });
}

/** Embed texts with CLS pooling and L2 normalisation, as BGE expects. */
export async function embed(extractor, texts, { query = false } = {}) {
  const input = query ? texts.map((t) => EMBED_MODEL.queryPrefix + t) : texts;
  const out = await extractor(input, { pooling: "cls", normalize: true });
  const rows = [];
  for (let i = 0; i < input.length; i++)
    rows.push(Float32Array.from(out.data.subarray(i * EMBED_MODEL.dim, (i + 1) * EMBED_MODEL.dim)));
  return rows;
}

// Document vectors ship as int8 with one float scale per vector (about 4x smaller than
// float32); queries stay float32. Cosine similarity is preserved closely enough for ranking.
export function quantize(vectors) {
  const dim = EMBED_MODEL.dim;
  const data = new Int8Array(vectors.length * dim);
  const scales = new Float32Array(vectors.length);
  vectors.forEach((v, i) => {
    let max = 0;
    for (const x of v) max = Math.max(max, Math.abs(x));
    const scale = max / 127 || 1;
    scales[i] = scale;
    for (let j = 0; j < dim; j++) data[i * dim + j] = Math.round(v[j] / scale);
  });
  return { data, scales };
}

/** Cosine similarity of one float query against every int8 document vector. */
export function denseScores({ data, scales }, query) {
  const dim = EMBED_MODEL.dim;
  const n = scales.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let dot = 0;
    let norm = 0;
    const base = i * dim;
    for (let j = 0; j < dim; j++) {
      const x = data[base + j];
      dot += x * query[j];
      norm += x * x;
    }
    out[i] = norm ? dot / Math.sqrt(norm) : 0;
  }
  return out;
}

export const toBase64 = (typed) => {
  const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

export const fromBase64 = (b64, Type) => {
  const bin =
    typeof Buffer !== "undefined"
      ? Buffer.from(b64, "base64")
      : Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const bytes = new Uint8Array(bin.length);
  bytes.set(bin);
  return new Type(bytes.buffer);
};
