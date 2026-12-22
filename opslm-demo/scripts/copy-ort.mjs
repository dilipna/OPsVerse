// Serve the ONNX Runtime WebAssembly files from this site instead of a CDN. Runs before
// `next build` and `next dev`; the copies come from the pinned npm package and are
// gitignored. The plain SIMD build is enough for a small CPU embedding model.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const site = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
// Resolve from transformers itself, so the files match the runtime version it loads.
const transformers = path.dirname(require.resolve("@huggingface/transformers", { paths: [site] }));
const dist = path.dirname(require.resolve("onnxruntime-web/wasm", { paths: [transformers] }));
const out = path.join(site, "public/ort");
fs.mkdirSync(out, { recursive: true });
for (const f of ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]) {
  fs.copyFileSync(path.join(dist, f), path.join(out, f));
}
console.log(`ONNX Runtime web files copied to public/ort from ${path.relative(site, dist)}`);
