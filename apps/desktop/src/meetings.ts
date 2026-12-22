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
  rounds: 2 | 3;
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
export type MeetingRequest = MeetingAction & { project: string; id: string; revision: number };

/** A title for a meeting nobody named: the first sentence of its scene. */
export function titleOf(scene: string): string {
  const text = scene.trim();
  const first = text.split(/[\n。！？!?；;]|\.\s/).find((part) => part.trim());
  const chars = [...(first ?? text).trim()];
  return chars.length > 36 ? `${chars.slice(0, 36).join("")}…` : chars.join("");
}
