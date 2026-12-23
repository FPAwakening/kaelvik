import type { ExtensionType } from "@kaelvik/protocol";
import type { ExtensionManifest, HeroCardContent, ThemeContent } from "./manifest.js";

/**
 * Where an extension plugs in. Every point is declarative: the host reads the
 * package's data and renders it with its own code, so installing an extension
 * never runs code from the market. Points marked unavailable accept packages
 * (so markets can list them) but do not use them yet.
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
  mcp: { type: "mcp", available: false },
  integration: { type: "integration", available: true },
  sop: { type: "sop", available: false },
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

/** Reserved shapes for the points that are not active yet. */
export interface SkillContribution {
  name: string;
  description: string;
  body: string;
}
export interface McpContribution {
  name: string;
  command: string;
  description?: string;
}
export interface SopContribution {
  procedures: unknown[];
}
