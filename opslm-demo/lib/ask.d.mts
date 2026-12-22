export type AskChunk = { id: string; path: string; title: string; heading: string; text: string };
export type AskIndex = { chunks: AskChunk[] };
export type AskHit = { chunk: AskChunk; score: number };
export function stem(t: string): string;
export function tokenize(text: string): string[];
export function chunkMarkdown(path: string, markdown: string, max?: number): AskChunk[];
export function cleanMarkdown(text: string): string;
export function buildIndex(chunks: AskChunk[]): AskIndex;
export function bm25Scores(
  index: AskIndex,
  question: string,
): { scores: Float64Array; matched: Uint16Array } | null;
export function ask(
  index: AskIndex,
  question: string,
  k?: number,
): (AskHit & { matched: number })[];
export function askHybrid(
  index: AskIndex,
  question: string,
  dense: Float64Array,
  k?: number,
  rrfK?: number,
): (AskHit & { keywordRank: number | null; semanticRank: number })[];
export function splitSentences(text: string): string[];
export function bestSentence(text: string, question: string): string;
export function evaluate(
  index: AskIndex,
  questions: { q: string; expect: string[] }[],
  k?: number,
  rank?: (q: string, k: number) => { chunk: AskChunk }[],
): { n: number; hit1: number; hitk: number; k: number; rows: unknown[] };
