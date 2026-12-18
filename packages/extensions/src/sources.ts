import {
  type ExtensionPolicy,
  type ExtensionType,
  type MarketSourceSpec,
  parseMarketSource,
} from "@kaelvik/protocol";
import { et } from "./text.js";

/** The key the Kaelvik project signs its own market's packages with. */
export const OFFICIAL_KEYS: Readonly<Record<string, string>> = {
  "kaelvik-official-2026": "4c086aa865dbd038ee629898a246db93fd89c165d3d234bb9224ebaf96fdc0cd",
  // The same key under the id packages were signed with before the rename (ADR 0023);
  // published packages keep that id until they are signed again.
  "cirqua-official-2026": "4c086aa865dbd038ee629898a246db93fd89c165d3d234bb9224ebaf96fdc0cd",
};

/**
 * The built-in market: the public kaelvik-market repository.
 * Organizations point their desktops elsewhere (an intranet mirror) through
 * policy; a person can add sources of their own.
 */
export const OFFICIAL_SOURCE: MarketSourceSpec = {
  id: "official",
  name: "Kaelvik 官方市场",
  url: "https://raw.githubusercontent.com/FPAwakening/kaelvik-market/main/index.json",
};

export type SourceOrigin = "built-in" | "environment" | "personal" | "policy";

export interface MarketSource extends MarketSourceSpec {
  origin: SourceOrigin;
  /** Every key whose signatures are accepted for this source: the built-in ones and its own. */
  trusted: Record<string, string>;
}

/** What decides the market right now. */
export interface MarketRules {
  /** Set while the organization has switched the market off. */
  disabled: boolean;
  /** The kinds that may be installed and used; all of them unless policy narrows it. */
  types: readonly ExtensionType[] | undefined;
  /** Set while the organization's policy decides the sources. */
  managed: boolean;
  sources: MarketSource[];
}

/**
 * Reads `KAELVIK_MARKET_SOURCES`: a JSON list of sources that replaces the
 * built-in market, for a deployment that ships with its mirror configured.
 * Malformed entries are skipped.
 */
export function sourcesFromEnvironment(text: string | undefined): MarketSourceSpec[] | undefined {
  if (text === undefined || text.trim() === "") return undefined;
  try {
    const listed: unknown = JSON.parse(text);
    if (!Array.isArray(listed)) return undefined;
    return listed
      .map((item) => parseMarketSource(item))
      .filter((item): item is MarketSourceSpec => typeof item !== "string");
  } catch {
    return undefined;
  }
}

function withTrust(spec: MarketSourceSpec, origin: SourceOrigin): MarketSource {
  // A mirror may carry official packages unchanged. A source can extend that
  // trust, but it cannot reassign an official signing identity to its own key.
  return { ...spec, origin, trusted: { ...(spec.keys ?? {}), ...OFFICIAL_KEYS } };
}

/**
 * The sources in force. A signed policy that lists sources replaces every
 * other; otherwise the built-in market (or the deployment's) comes first and
 * the person's own follow. Later duplicates of an id are dropped.
 */
export function resolveSources(options: {
  policy?: ExtensionPolicy | undefined;
  personal?: readonly MarketSourceSpec[];
  environment?: readonly MarketSourceSpec[] | undefined;
}): MarketRules {
  const policy = options.policy;
  const types = policy?.types;
  if (policy?.sources !== undefined) {
    return {
      disabled: policy.disabled === true,
      types,
      managed: true,
      sources: policy.sources.map((spec) => withTrust(spec, "policy")),
    };
  }
  const listed: MarketSource[] = [
    ...(options.environment === undefined
      ? [{ ...withTrust(OFFICIAL_SOURCE, "built-in"), name: et("ext.market.official") }]
      : options.environment.map((spec) => withTrust(spec, "environment"))),
    ...(options.personal ?? []).map((spec) => withTrust(spec, "personal")),
  ];
  const seen = new Set<string>();
  return {
    disabled: policy?.disabled === true,
    types,
    managed: false,
    sources: listed.filter((source) => !seen.has(source.id) && seen.add(source.id)),
  };
}

/** Where a path named in an index or manifest lives, relative to the document that named it. */
export function resolveUrl(base: string, path: string): string {
  return new URL(path, base).toString();
}
