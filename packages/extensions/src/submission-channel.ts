import type { ExtensionType } from "@kaelvik/protocol";

export type SubmissionChannel = "stable" | "runtime-v1";

/** The extension type determines the public catalog; a submission never chooses it. */
export function submissionChannel(type: ExtensionType): SubmissionChannel | undefined {
  switch (type) {
    case "skill":
    case "theme":
    case "hero-card":
      return "stable";
    case "mcp":
    case "hook":
    case "subagent":
    case "sop":
      return "runtime-v1";
    default:
      return undefined;
  }
}
