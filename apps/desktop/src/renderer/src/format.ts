/** Small pieces of text shared by the conversation's rows and the page itself. */
import type { Translate } from "@kaelvik/i18n";
import type { AppInfo } from "../../shared.js";
import { tNow } from "./i18n.js";

/** 1234 -> "1.2K", small numbers stay as they are. */
export function compact(tokens: number): string {
  if (tokens < 1000) return `${tokens}`;
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(1)}K`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

/** 1234567 -> "1.2M", small numbers stay as they are. */
export const formatTokens = (tokens: number) =>
  tokens >= 1_000_000
    ? `${Math.round(tokens / 100_000) / 10}M`
    : `${Math.round(tokens / 100) / 10}K`;

/** A length of time in the interface language; never less than a second. */
export function duration(ms: number, t: Translate = tNow): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return t("duration.s", { s: seconds });
  if (seconds < 3600) return t("duration.ms", { m: Math.floor(seconds / 60), s: seconds % 60 });
  return t("duration.hm", { h: Math.floor(seconds / 3600), m: Math.floor((seconds % 3600) / 60) });
}

/** Compact clock for a row, with the exact date left to the tooltip. */
export function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** The models a turn ran on, for pricing: the routed pick's name, else the configured model's id. */
function priceOf(models: AppInfo["models"], key: string) {
  const found =
    models.find((model) => model.name === key) ?? models.find((model) => model.id === key);
  if (found === undefined || ((found.inputPrice ?? 0) <= 0 && (found.outputPrice ?? 0) <= 0)) {
    return undefined;
  }
  return found;
}

/** What one turn's usage cost, in the currency the prices were entered in, when the model is priced. */
export function costOf(
  usage: { input: number; output: number; cost?: number | null },
  models: AppInfo["models"],
  key: string,
): number | undefined {
  // Never reprice a finished run after switching profiles or editing their rates.
  if (usage.cost !== undefined) return usage.cost ?? undefined;
  const found = priceOf(models, key);
  return found === undefined
    ? undefined
    : (usage.input * (found.inputPrice ?? 0) + usage.output * (found.outputPrice ?? 0)) / 1_000_000;
}

export function money(amount: number): string {
  return amount < 0.001
    ? amount.toPrecision(2)
    : amount.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}
