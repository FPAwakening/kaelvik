export interface Seat {
  id: string;
  name: string;
  model: string;
  duty: string;
  output: string;
  locked: boolean;
}
export interface MeetingDraft {
  automatic?: boolean;
  title: string;
  scene: string;
  host: string;
  seats: Seat[];
  /** MIN_ROUNDS to MAX_ROUNDS; see roundKind. */
  rounds: number;
  budget: number;
  blind: boolean;
  material: string;
}
export interface Speech {
  sequence?: number;
  at?: number;
  answers?: number[];
  id: number;
  round: number;
  seat: string;
  model: string;
  text: string;
  refs: number[];
  kind: string;
  stance?: {
    kind: "retain" | "revise" | "withdraw";
    /** Statements by other seats named as the reason. */
    basis: number[];
    /** The reason named was something the person said. */
    user?: true;
  };
}
/** What the host lists beside the minutes. Every entry points at statements that were made. */
export interface Findings {
  conclusion: string;
  disputes: { topic: string; positions: { view: string; refs: number[] }[]; settle: string }[];
  minority: { view: string; reason: string; refs: number[] }[];
  overturn: string;
  /** Entries left out because they cited no valid statement. */
  dropped: number;
}
export interface MeetingTask {
  modelId?: string;
  id: string;
  title: string;
  text: string;
  refs: number[];
  mode: "save" | "read" | "write" | "plan" | "execute";
  dependsOn: string;
  branch: boolean;
  status: "draft" | "running" | "review" | "done" | "failed" | "unknown";
  sessionId?: string;
  result?: string;
  accepted?: boolean;
}
export interface MeetingStream {
  seat: string;
  started: number;
  thinking: boolean;
  writing?: boolean;
  retrying?: boolean;
  text: string;
}
export interface Intervention {
  id: number;
  round: number;
  at: number;
  text: string;
  quote: number;
  targets: string[];
  remaining: string[];
  skipped: string[];
}
export interface Meeting extends MeetingDraft {
  groupLink?: { group: string; topic: string; returned?: string };
  /** The discussion starts by itself once the main model has arranged the roles. */
  direct?: boolean;
  interventions?: Intervention[];
  responding?: number[];
  fragments?: { round: number; seat: string; text: string; sequence: number }[];
  composing?: boolean;
  unsent?: string;
  closing?: boolean;
  live?: MeetingStream[];
  failures?: { seat: string; reason: string; draft: string }[];
  id: string;
  revision: number;
  updated: number;
  status: "draft" | "running" | "paused" | "waiting" | "finished";
  phase: "recommend" | "round" | "follow" | "summary" | "idle" | "answer";
  round: number;
  speeches: Speech[];
  pending: string[];
  skipped: string[];
  notes: { round: number; target: string; text: string }[];
  summary: string;
  findings?: Findings;
  tasks: MeetingTask[];
  tokens: number;
  calls: number;
  error: string;
}
export interface MeetingTarget {
  branch: string;
  approval: "auto" | "ask";
  policy: number;
  child: string;
}
export interface MeetingView {
  target: MeetingTarget;
  models: { id: string; name: string }[];
  main: string;
  childModel: string;
  writable: boolean;
  meetings: Meeting[];
}
export type MeetingAction =
  | { type: "mode"; automatic: boolean }
  | { type: "compose"; text: string }
  | { type: "interject"; text: string; target: string; quote: number; immediate: boolean }
  | { type: "save"; draft: MeetingDraft }
  | { type: "recommend"; draft: MeetingDraft; fill: boolean; start?: boolean }
  | { type: "round" | "pause" | "retry" | "summary" }
  | { type: "follow"; targets: string[]; text: string }
  | { type: "skip"; seat: string }
  | { type: "change"; seat: string; model: string }
  | { type: "budget"; budget: number }
  | { type: "note"; target: string; text: string }
  | { type: "removeNote"; index: number }
  | { type: "tasks"; tasks: MeetingTask[] }
  | { type: "dispatch"; task: string; target: MeetingTarget }
  | { type: "accept"; task: string }
  | { type: "delete" };
export type MeetingRequest = MeetingAction & {
  project: string;
  id: string;
  revision: number;
  /** Only accepted when creating a new meeting from an explicitly confirmed group excerpt. */
  groupSource?: { group: string; topic: string };
};
export interface GroupMeetingReturn {
  group: string;
  topic: string;
  message: string;
  already: boolean;
}
export interface GroupMeetingLink {
  id: string;
  title: string;
  topic: string;
  status: Meeting["status"];
  returned?: string;
}

/** An excerpt of a conversation, masked, for the person to check before a meeting sees it. */
export interface MeetingContext {
  text: string;
  /** Turns the excerpt covers, and earlier ones that did not fit. */
  turns: number;
  omitted: number;
  masked: number;
}

/** Two or more seats that all speak through one model. */
export function sameModel(rows: readonly { model: string }[]): boolean {
  return rows.length > 1 && !!rows[0]?.model && rows.every((row) => row.model === rows[0]?.model);
}

export const MIN_ROUNDS = 2;
export const MAX_ROUNDS = 6;
/**
 * Round one proposes; after it the rounds alternate between challenging the
 * previous round and answering what was asked of you, so every objection has a
 * round to be answered in. Rounds past the plan are follow-ups.
 */
export function roundKind(
  round: number,
  rounds: number,
): "proposal" | "critique" | "response" | "follow" {
  if (round > rounds) return "follow";
  if (round <= 1) return "proposal";
  return round % 2 === 0 ? "critique" : "response";
}

export const BASE_BUDGET = 60_000;
/** The default ceiling for a three-round meeting, scaled by the rounds asked for. The excerpt goes out with every request, so the ceiling grows with it too. */
export function budgetFor(material: string, rounds = 3): number {
  const three = BASE_BUDGET + Math.ceil((material.length * 12) / 10_000) * 10_000;
  return Math.min(2_000_000, Math.ceil((three * rounds) / 3 / 10_000) * 10_000);
}

/** A title for a meeting nobody named: the first sentence of its scene. */
export function titleOf(scene: string): string {
  const text = scene.trim();
  const first = text.split(/[\n。！？!?；;]|\.\s/).find((part) => part.trim());
  const chars = [...(first ?? text).trim()];
  return chars.length > 36 ? `${chars.slice(0, 36).join("")}…` : chars.join("");
}
