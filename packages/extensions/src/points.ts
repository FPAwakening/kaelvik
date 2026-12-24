import type { ExtensionType } from "@kaelvik/protocol";
import type { ExtensionManifest, HeroCardContent, ThemeContent } from "./manifest.js";

/**
 * Where an extension plugs in. Every point is declarative: the host reads the
 * package's data and renders it with its own code, so installing an extension
 * never runs code from the market.
 */
export interface ExtensionPointInfo {
  type: ExtensionType;
  available: boolean;
}

// What a point is called and what using one does is interface text: the renderer
// translates it (ext.point.*), so this data carries none of it.
export const EXTENSION_POINTS: Record<ExtensionType, ExtensionPointInfo> = {
  "hero-card": { type: "hero-card", available: true },
  theme: { type: "theme", available: true },
  skill: { type: "skill", available: true },
  mcp: { type: "mcp", available: true },
  integration: { type: "integration", available: true },
  sop: { type: "sop", available: true },
  hook: { type: "hook", available: true },
  subagent: { type: "subagent", available: true },
};

/** What an active extension hands its point: its manifest, its parsed entry and a verified reader for its files. */
export interface Contribution<T> {
  manifest: ExtensionManifest;
  content: T;
  read(path: string): Promise<Buffer>;
}

/** A host-side implementation of one point. */
export interface ExtensionPoint<T, R> {
  type: ExtensionType;
  /** Turns a verified contribution into what the host uses. */
  load(contribution: Contribution<T>): Promise<R>;
}

export type HeroCardContribution = Contribution<HeroCardContent>;
export type ThemeContribution = Contribution<ThemeContent>;

export interface SkillContribution {
  name: string;
  description: string;
  body: string;
}
export interface McpReferenceEntry {
  serverId: string;
  tools: string[];
}
export interface ProcedureReferenceEntry {
  procedureId: string;
}

export interface MarketHookEntry {
  event: "before_tool";
  tools: string[];
  effect: "deny";
  reason: string;
}

export interface ReadOnlyAgentEntry {
  name: string;
  description: string;
  instructions: string;
  tools: string[];
}

/** The same decision is used for live calls and synthetic developer fixtures. */
export function evaluateMarketHook(
  entry: MarketHookEntry,
  event: { event: "before_tool"; tool: string },
): "deny" | "pass" {
  const tool = event.tool.startsWith("mcp__") ? "mcp" : event.tool;
  return entry.event === event.event && entry.effect === "deny" && entry.tools.includes(tool)
    ? "deny"
    : "pass";
}
