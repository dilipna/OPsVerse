export const EMBED_MODEL: {
  id: string;
  revision: string;
  dtype: string;
  dim: number;
  bytes: number;
  queryPrefix: string;
  files: Record<string, string>;
};
export function sha256Hex(buffer: ArrayBuffer | Uint8Array): Promise<string>;
export function pinnedFetch(
  baseFetch: typeof fetch,
  files?: Record<string, string>,
  onFile?: (path: string, bytes: number) => void,
): typeof fetch;
export type Extractor = (
  input: string[],
  options: { pooling: string; normalize: boolean },
) => Promise<{ data: Float32Array }>;
export function loadEmbedder(options?: {
  onFile?: (path: string, bytes: number) => void;
  browser?: boolean;
}): Promise<Extractor>;
export function embed(
  extractor: Extractor,
  texts: string[],
  options?: { query?: boolean },
): Promise<Float32Array[]>;
export function quantize(vectors: Float32Array[]): { data: Int8Array; scales: Float32Array };
export function denseScores(
  vectors: { data: Int8Array; scales: Float32Array },
  query: Float32Array,
): Float64Array;
export function toBase64(typed: ArrayBufferView): string;
export function fromBase64<T>(b64: string, Type: new (buffer: ArrayBuffer) => T): T;
