/**
 * Embedding models for the code search, over the OpenAI-compatible
 * `POST {baseUrl}/embeddings` that vLLM, Ollama, Xinference, TEI and the
 * organization's gateway (`/v1/llm/embeddings`) all speak. Which endpoint
 * is used is the host's decision under policy: a restricted project only
 * ever gets the gateway's internal one, or none.
 */

export interface Embedder {
  /** Identity of the vector space: vectors from another id are never compared with these. */
  readonly id: string;
  /** Where texts go, for the audit record: a host name, never a key. */
  readonly destination: string;
  /** Unit-length vectors, one per text, in order. */
  embed(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]>;
}

export interface OpenAiEmbedderOptions {
  baseUrl: string;
  model: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  /** Texts per request. */
  batch?: number;
  /** Characters per text; longer texts are cut, as most models cap input tokens anyway. */
  maxChars?: number;
  timeoutMs?: number;
}

export function normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (norm > 0) for (let i = 0; i < vector.length; i += 1) vector[i] = (vector[i] as number) / norm;
  return vector;
}

export function createOpenAiEmbedder(options: OpenAiEmbedderOptions): Embedder {
  const base = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const batch = Math.max(1, options.batch ?? 32);
  const maxChars = options.maxChars ?? 6_000;
  let destination = base;
  try {
    destination = new URL(base).host;
  } catch {
    // An unparsable address fails at the first request instead.
  }
  return {
    id: `${base}#${options.model}`,
    destination,
    async embed(texts, signal) {
      const out: Float32Array[] = [];
      for (let at = 0; at < texts.length; at += batch) {
        const input = texts.slice(at, at + batch).map((text) => text.slice(0, maxChars) || " ");
        const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000);
        const response = await doFetch(`${base}/embeddings`, {
          method: "POST",
          headers: { "content-type": "application/json", ...options.headers },
          body: JSON.stringify({ model: options.model, input }),
          signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
        });
        if (!response.ok) {
          const body = (await response.text().catch(() => "")).slice(0, 300);
          throw new Error(
            `embedding endpoint answered ${response.status}${body ? `: ${body}` : ""}`,
          );
        }
        const parsed = (await response.json()) as {
          data?: { index?: number; embedding?: unknown }[];
        };
        const data = Array.isArray(parsed.data) ? [...parsed.data] : [];
        if (data.length !== input.length) {
          throw new Error(
            `embedding endpoint returned ${data.length} vectors for ${input.length} texts`,
          );
        }
        data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        for (const item of data) {
          if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
            throw new Error("embedding endpoint returned a vector that is not a list of numbers");
          }
          out.push(normalize(Float32Array.from(item.embedding as number[])));
        }
      }
      return out;
    },
  };
}

/** Cosine similarity of unit vectors. */
export function dot(a: Float32Array, b: Float32Array, offset = 0): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += (a[i] as number) * (b[offset + i] as number);
  return sum;
}
