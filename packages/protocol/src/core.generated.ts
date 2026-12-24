// Generated from packages/protocol/schema/core-protocol.v1.json by scripts/generate-core-protocol.mjs; do not edit.

export type JsonRpcVersion = "2.0";

export type CoreMethod =
  | "actor.set"
  | "agent.set"
  | "approval.record"
  | "content.untrusted"
  | "extension.record"
  | "git.configure"
  | "index.files"
  | "index.read"
  | "jobs.list"
  | "jobs.output"
  | "jobs.stop"
  | "lsp.configure"
  | "lsp.status"
  | "mcp.record"
  | "mcp.start"
  | "mcp.stop"
  | "mcp.write"
  | "memory.veto"
  | "mode.ask_writes"
  | "mode.set"
  | "network.allow"
  | "network.browser"
  | "network.check"
  | "network.proxy"
  | "network.record"
  | "paths.reads"
  | "policy.get"
  | "policy.load"
  | "protected.preview"
  | "review.rollback"
  | "rules.explain"
  | "rules.get"
  | "rules.set"
  | "session.record"
  | "sessions.append"
  | "sessions.list"
  | "sessions.read"
  | "sessions.remove"
  | "sessions.tail"
  | "sessions.unlock"
  | "subagent.record"
  | "submission.defer"
  | "submit.context"
  | "tools.approve"
  | "tools.cancel"
  | "tools.host"
  | "tools.invoke"
  | "tools.list"
  | "tools.reject"
  | "tools.resume"
  | "verify.record";

export type CoreNotificationMethod = "mcp.exit" | "mcp.output";

export type CoreErrorCode =
  | "invalid_args"
  | "unknown_method"
  | "not_found"
  | "locked"
  | "unavailable"
  | "invalid_rules"
  | "policy_rejected"
  | "network_unavailable"
  | "submission_blocked"
  | "storage"
  | "io"
  | "execution";

export type CoreRpcRequest = {
  jsonrpc: JsonRpcVersion;
  id: unknown;
  method: CoreMethod;
  params?: unknown;
};

export type CoreRpcSuccessResponse = {
  jsonrpc: JsonRpcVersion;
  id: unknown;
  result: unknown;
};

export type CoreRpcErrorData = {
  coreError: CoreErrorCode;
};

export type CoreRpcError = {
  code: number;
  message: string;
  data?: CoreRpcErrorData;
};

export type CoreRpcErrorResponse = {
  jsonrpc: JsonRpcVersion;
  id: unknown;
  error: CoreRpcError;
};

export type CoreRpcResponse = CoreRpcSuccessResponse | CoreRpcErrorResponse;

export type CoreNetworkState = "open" | "enforced" | "advisory";

export type CorePermissionEffect = "allow" | "ask" | "deny";

export type CorePermissionKind = "tool" | "command" | "path" | "mcp";

export type CorePermissionLayer = "org" | "project" | "user";

export type CorePermissionRule = {
  effect: CorePermissionEffect;
  kind: CorePermissionKind;
  pattern: string;
  note?: string;
  layer?: CorePermissionLayer;
};

export type CoreSuggestedPermissionRule = {
  effect: CorePermissionEffect;
  kind: CorePermissionKind;
  pattern: string;
};

export type CoreToolPreviewFile = {
  path: string;
  diff: string;
  added: number;
  removed: number;
};

export type CoreToolPreviewDiff = {
  diff: string;
  added: number;
  removed: number;
  files?: CoreToolPreviewFile[];
};

export type CoreToolPreviewError = {
  error: string;
};

export type CoreToolPreview = CoreToolPreviewDiff | CoreToolPreviewError;

export type CoreSubmission = {
  repo: string;
  branch: string;
  base: string;
  title: string;
  body: string;
  commit?: string;
};

export type CoreToolFileChangeKind = "added" | "modified" | "deleted";

export type CoreToolFileChange = {
  path: string;
  kind: CoreToolFileChangeKind;
};

export type CoreToolReview = {
  snapshot: string;
  path: string;
  created: boolean;
  added: number;
  removed: number;
  diff: string;
};

export type CoreToolCompletedStatus = "completed";

export type CoreToolApprovalRequiredStatus = "approval_required";

export type CoreShellKind = "cmd" | "pwsh" | "sh";

export type CoreToolCredentialRequiredStatus = "credential_required";

export type CoreToolImage = {
  mediaType: string;
  data: string;
};

export type CoreToolCompleted = {
  status: CoreToolCompletedStatus;
  content: string;
  isError: boolean;
  images?: CoreToolImage[];
  review?: CoreToolReview;
  reviews?: CoreToolReview[];
  changed?: CoreToolFileChange[];
  violation?: boolean;
  submitted?: CoreSubmission;
};

export type CoreToolApprovalRequired = {
  status: CoreToolApprovalRequiredStatus;
  ticket: string;
  tool: string;
  target: string;
  shell?: CoreShellKind;
  reason: string;
  confined: boolean;
  network: CoreNetworkState;
  checks?: string[];
  submission?: CoreSubmissionPin;
  preview?: CoreToolPreview;
  forced?: boolean;
  untrusted?: string;
  preapproved?: CorePermissionRule;
  suggestedRule?: CoreSuggestedPermissionRule;
  language?: string;
  options?: string[];
  questions?: CoreAskQuestion[];
};

export type CoreSubmissionPin = {
  repo: string;
  branch: string;
  base: string;
  commit: string;
};

export type CoreAskQuestion = {
  question: string;
  options?: string[];
  default?: string;
};

export type CoreToolCredentialRequired = {
  status: CoreToolCredentialRequiredStatus;
  ticket: string;
  repo: string;
  branch: string;
};

export type CoreToolReply =
  | CoreToolCompleted
  | CoreToolApprovalRequired
  | CoreToolCredentialRequired;
