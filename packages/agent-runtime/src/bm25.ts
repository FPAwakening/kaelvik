/**
 * Keyword ranking for the code search: identifier-aware tokens and Okapi
 * BM25. It is the part that always works — no model, nothing leaves the
 * machine — and the whole search when no embedding model is configured.
 */

const STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "are",
  "was",
  "is",
  "of",
  "to",
  "in",
  "on",
  "or",
  "an",
  "a",
  "it",
  "be",
  "by",
  "as",
  "at",
  "if",
  "do",
  "does",
  "how",
  "what",
  "where",
  "which",
  "when",
  "who",
  "why",
  "code",
  "const",
  "let",
  "var",
  "return",
  "import",
  "export",
  "function",
  "async",
  "await",
  "new",
  "pub",
  "fn",
  "use",
  "self",
  "true",
  "false",
  "null",
  "undefined",
  "void",
  "string",
  "number",
  "type",
  "interface",
  "class",
  "else",
  "then",
]);

/** A light suffix strip so "sessions", "session" and "sessioned" meet; applied to documents and queries alike. */
export function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed") && !word.endsWith("eed")) return word.slice(0, -2);
  if (word.length > 4 && /(ss|x|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

const HAN = /\p{Script=Han}/u;

/**
 * Tokens of text or code: identifiers whole and split at camelCase,
 * snake_case and digits, lower-cased and stemmed; Chinese as character
 * bigrams (and single characters for one-character runs).
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const run of text.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    if (HAN.test(run)) {
      // Mixed runs: the Han part as bigrams, the rest as words.
      for (const part of run.split(/(\p{Script=Han}+)/u)) {
        if (part === "") continue;
        if (HAN.test(part)) {
          const chars = [...part];
          if (chars.length === 1) out.push(part);
          for (let i = 0; i + 1 < chars.length; i += 1) out.push(`${chars[i]}${chars[i + 1]}`);
        } else {
          out.push(...words(part));
        }
      }
      continue;
    }
    out.push(...words(run));
  }
  return out;
}

function words(run: string): string[] {
  const out: string[] = [];
  const whole = run.toLowerCase().replace(/^_+|_+$/g, "");
  const parts = run
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_]+|(?<=\D)(?=\d)|(?<=\d)(?=\D)/)
    .map((part) => part.toLowerCase())
    .filter((part) => part.length >= 2 && !/^\d+$/.test(part) && !STOP.has(part));
  for (const part of parts) out.push(stem(part));
  // The identifier whole too, so an exact name outranks its pieces scattered about.
  if (parts.length > 1 && whole.length >= 3 && whole.length <= 64) out.push(whole);
  return out;
}

export type TermCounts = Record<string, number>;

/** Term counts keyed by token. Prototype-free: a token such as "constructor" is just a word. */
export function countTerms(
  tokens: readonly string[],
  weight = 1,
  into: TermCounts = Object.create(null) as TermCounts,
): TermCounts {
  for (const token of tokens) into[token] = (into[token] ?? 0) + weight;
  return into;
}

export interface Bm25Doc {
  terms: TermCounts;
  length: number;
}

/** An inverted index over documents numbered 0..n-1. */
export class Bm25 {
  readonly #postings = new Map<string, [number, number][]>();
  readonly #lengths: number[] = [];
  #average = 1;

  constructor(docs: readonly Bm25Doc[]) {
    let total = 0;
    docs.forEach((doc, id) => {
      this.#lengths.push(doc.length);
      total += doc.length;
      for (const [term, count] of Object.entries(doc.terms)) {
        let list = this.#postings.get(term);
        if (list === undefined) {
          list = [];
          this.#postings.set(term, list);
        }
        list.push([id, count]);
      }
    });
    this.#average = docs.length === 0 ? 1 : Math.max(1, total / docs.length);
  }

  /** Document scores for `query`'s terms; documents with none of them are absent. */
  score(query: readonly string[], k1 = 1.2, b = 0.75): Map<number, number> {
    const n = this.#lengths.length;
    const scores = new Map<number, number>();
    for (const term of new Set(query)) {
      const list = this.#postings.get(term);
      if (list === undefined) continue;
      const idf = Math.log(1 + (n - list.length + 0.5) / (list.length + 0.5));
      for (const [doc, tf] of list) {
        const length = this.#lengths[doc] ?? this.#average;
        const part = (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * length) / this.#average));
        scores.set(doc, (scores.get(doc) ?? 0) + idf * part);
      }
    }
    return scores;
  }
}
