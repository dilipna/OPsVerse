import assert from "node:assert/strict";
import test from "node:test";
import {
  EMBED_MODEL,
  denseScores,
  fromBase64,
  pinnedFetch,
  quantize,
  sha256Hex,
  toBase64,
} from "../lib/embed.mjs";

const REPO = `https://huggingface.co/${EMBED_MODEL.id}/resolve/`;
const bytes = (s) => new TextEncoder().encode(s);

async function pinsFor(contents) {
  const files = {};
  for (const [p, body] of Object.entries(contents)) files[p] = await sha256Hex(bytes(body));
  return files;
}

function fakeHub(contents) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const p = url.split(`/resolve/${EMBED_MODEL.revision}/`)[1];
    if (p === undefined) return new Response("wrong revision", { status: 500 });
    return p in contents ? new Response(contents[p]) : new Response("missing", { status: 404 });
  };
  return { fetch, calls };
}

test("model files are fetched from the pinned commit even when the library asks for main", async () => {
  const contents = { "config.json": '{"a":1}' };
  const hub = fakeHub(contents);
  const f = pinnedFetch(hub.fetch, await pinsFor(contents));
  const r = await f(`${REPO}main/config.json`);
  assert.equal(await r.text(), '{"a":1}');
  assert.equal(hub.calls[0].url, `${REPO}${EMBED_MODEL.revision}/config.json`);
});

test("a file whose bytes do not match its pin is refused", async () => {
  const pins = await pinsFor({ "config.json": "original" });
  const f = pinnedFetch(fakeHub({ "config.json": "tampered" }).fetch, pins);
  await assert.rejects(f(`${REPO}${EMBED_MODEL.revision}/config.json`), /failed its SHA-256 check/);
});

test("files that are not pinned are never fetched", async () => {
  const hub = fakeHub({ "onnx/model.onnx": "x" });
  const f = pinnedFetch(hub.fetch, await pinsFor({ "config.json": "c" }));
  await assert.rejects(f(`${REPO}${EMBED_MODEL.revision}/onnx/model.onnx`), /unpinned model file/);
  assert.equal(hub.calls.length, 0);
});

test("other hosts pass through untouched; range probes are pinned but not hashed", async () => {
  const hub = fakeHub({ "config.json": "full contents" });
  const f = pinnedFetch(hub.fetch, await pinsFor({ "config.json": "full contents" }));
  const seen = [];
  const passthrough = pinnedFetch(async (u) => (seen.push(u), new Response("ok")), {});
  await passthrough("https://example.test/x");
  assert.deepEqual(seen, ["https://example.test/x"]);
  const probe = await f(`${REPO}main/config.json`, { headers: { Range: "bytes=0-0" } });
  assert.equal(probe.status, 200);
  assert.equal(hub.calls.at(-1).url, `${REPO}${EMBED_MODEL.revision}/config.json`);
});

test("the shipped pins cover every file the model needs", () => {
  for (const f of [
    "config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "onnx/model_quantized.onnx",
  ])
    assert.match(EMBED_MODEL.files[f], /^[0-9a-f]{64}$/, f);
  assert.match(EMBED_MODEL.revision, /^[0-9a-f]{40}$/);
});

test("int8 vectors keep cosine ranking and survive base64", () => {
  const dim = EMBED_MODEL.dim;
  const unit = (seed) => {
    const v = Float32Array.from({ length: dim }, (_, i) => Math.sin(seed * 7.3 + i * 0.37));
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  const docs = [unit(1), unit(2), unit(3)];
  const q = unit(2);
  const { data, scales } = quantize(docs);
  const back = {
    data: fromBase64(toBase64(data), Int8Array),
    scales: fromBase64(toBase64(scales), Float32Array),
  };
  const s = denseScores(back, q);
  const exact = docs.map((d) => d.reduce((a, x, i) => a + x * q[i], 0));
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(s[i] - exact[i]) < 0.01, `${s[i]} vs ${exact[i]}`);
  assert.equal(s.indexOf(Math.max(...s)), 1);
});
