import { addUsage, emptyUsage, type ModelClient, type Usage } from "@kaelvik/engine";

/** The per-million prices a running model carries. */
export interface ModelPrices {
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  cacheWritePrice?: number;
}

/**
 * What `usage` costs at `prices`, in the currency the per-million prices were
 * entered in. Cache-read and cache-write tokens bill at their own price when
 * set, at the input price otherwise; the plain input price covers whatever is
 * left (negative only on a provider's inconsistent counts, floored at zero).
 */
export function costOf(usage: Usage, prices: ModelPrices | undefined): number {
  const input = prices?.inputPrice ?? 0;
  const cached = usage.cachedInputTokens;
  const written = usage.cachedWriteTokens ?? 0;
  const plain = Math.max(0, usage.inputTokens - cached - written);
  return (
    (plain * input +
      cached * (prices?.cacheReadPrice ?? input) +
      written * (prices?.cacheWritePrice ?? input) +
      usage.outputTokens * (prices?.outputPrice ?? 0)) /
    1_000_000
  );
}

/** Whether any of the model's prices is entered — the run then gets a cost. */
function isPriced(prices: ModelPrices | undefined): boolean {
  return (
    (prices?.inputPrice ?? 0) > 0 ||
    (prices?.outputPrice ?? 0) > 0 ||
    (prices?.cacheReadPrice ?? 0) > 0 ||
    (prices?.cacheWritePrice ?? 0) > 0
  );
}

export interface Charge {
  cost?: number;
  partial?: boolean;
}

export interface ModelCharge extends Charge {
  model: string;
  usage: Usage;
}

/** Record only finished responses. A retry without a usage report costs no invented tokens. */
export class RunSpend {
  onCharge?: () => void;
  readonly #models = new Map<string, ModelCharge>();
  usage = emptyUsage();
  calls = 0;
  cost: number | undefined;
  #unpriced = false;
  #last: string | undefined;

  track(inner: ModelClient, rates: (ModelPrices & { name: string }) | undefined): ModelClient {
    const record = (usage: Usage) => {
      this.calls++;
      this.usage = addUsage(this.usage, usage);
      const model = rates?.name ?? inner.name ?? "";
      this.#last = model;
      const row: ModelCharge = this.#models.get(model) ?? { model, usage: emptyUsage() };
      if (isPriced(rates)) {
        const cost = costOf(usage, rates);
        this.cost = (this.cost ?? 0) + cost;
        if (row.cost === undefined && this.#models.has(model)) row.partial = true;
        row.cost = (row.cost ?? 0) + cost;
      } else {
        this.#unpriced = true;
        if (row.cost !== undefined) row.partial = true;
      }
      row.usage = addUsage(row.usage, usage);
      this.#models.set(model, row);
      this.onCharge?.();
    };
    return {
      ...(inner.name === undefined ? {} : { name: inner.name }),
      ...(inner.vision === undefined ? {} : { vision: inner.vision }),
      async *stream(request, signal) {
        for await (const event of inner.stream(request, signal)) {
          if (event.type === "finish") record(event.usage);
          yield event;
        }
      },
    };
  }

  detail() {
    return {
      ...(this.#last === undefined ? {} : { model: this.#last }),
      ...(this.#models.size > 1 ? { byModel: [...this.#models.values()] } : {}),
      ...(this.cost === undefined ? {} : { cost: this.cost }),
      ...(this.#unpriced && this.cost !== undefined ? { partial: true } : {}),
    };
  }
}
