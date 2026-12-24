// Generated from packages/protocol/schema/core-protocol.v1.json by scripts/generate-core-protocol.mjs; do not edit.

// The schema is the contract surface; server handlers adopt domain types incrementally.
#![allow(dead_code)]

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum JsonRpcVersion {
    #[serde(rename = "2.0")]
    V2_0,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CoreMethod {
    #[serde(rename = "actor.set")]
    ActorSet,
    #[serde(rename = "agent.set")]
    AgentSet,
    #[serde(rename = "approval.record")]
    ApprovalRecord,
    #[serde(rename = "content.untrusted")]
    ContentUntrusted,
    #[serde(rename = "extension.record")]
    ExtensionRecord,
    #[serde(rename = "git.configure")]
    GitConfigure,
    #[serde(rename = "index.files")]
    IndexFiles,
    #[serde(rename = "index.read")]
    IndexRead,
    #[serde(rename = "jobs.list")]
    JobsList,
    #[serde(rename = "jobs.output")]
    JobsOutput,
    #[serde(rename = "jobs.stop")]
    JobsStop,
    #[serde(rename = "lsp.configure")]
    LspConfigure,
    #[serde(rename = "lsp.status")]
    LspStatus,
    #[serde(rename = "mcp.record")]
    McpRecord,
    #[serde(rename = "mcp.start")]
    McpStart,
    #[serde(rename = "mcp.stop")]
    McpStop,
    #[serde(rename = "mcp.write")]
    McpWrite,
    #[serde(rename = "memory.veto")]
    MemoryVeto,
    #[serde(rename = "mode.ask_writes")]
    ModeAskWrites,
    #[serde(rename = "mode.set")]
    ModeSet,
    #[serde(rename = "network.allow")]
    NetworkAllow,
    #[serde(rename = "network.browser")]
    NetworkBrowser,
    #[serde(rename = "network.check")]
    NetworkCheck,
    #[serde(rename = "network.proxy")]
    NetworkProxy,
    #[serde(rename = "network.record")]
    NetworkRecord,
    #[serde(rename = "paths.reads")]
    PathsReads,
    #[serde(rename = "policy.get")]
    PolicyGet,
    #[serde(rename = "policy.load")]
    PolicyLoad,
    #[serde(rename = "protected.preview")]
    ProtectedPreview,
    #[serde(rename = "review.rollback")]
    ReviewRollback,
    #[serde(rename = "rules.explain")]
    RulesExplain,
    #[serde(rename = "rules.get")]
    RulesGet,
    #[serde(rename = "rules.set")]
    RulesSet,
    #[serde(rename = "session.record")]
    SessionRecord,
    #[serde(rename = "sessions.append")]
    SessionsAppend,
    #[serde(rename = "sessions.list")]
    SessionsList,
    #[serde(rename = "sessions.read")]
    SessionsRead,
    #[serde(rename = "sessions.remove")]
    SessionsRemove,
    #[serde(rename = "sessions.tail")]
    SessionsTail,
    #[serde(rename = "sessions.unlock")]
    SessionsUnlock,
    #[serde(rename = "subagent.record")]
    SubagentRecord,
    #[serde(rename = "submission.defer")]
    SubmissionDefer,
    #[serde(rename = "submit.context")]
    SubmitContext,
    #[serde(rename = "tools.approve")]
    ToolsApprove,
    #[serde(rename = "tools.cancel")]
    ToolsCancel,
    #[serde(rename = "tools.host")]
    ToolsHost,
    #[serde(rename = "tools.invoke")]
    ToolsInvoke,
    #[serde(rename = "tools.list")]
    ToolsList,
    #[serde(rename = "tools.reject")]
    ToolsReject,
    #[serde(rename = "tools.resume")]
    ToolsResume,
    #[serde(rename = "verify.record")]
    VerifyRecord,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CoreNotificationMethod {
    #[serde(rename = "mcp.exit")]
    McpExit,
    #[serde(rename = "mcp.output")]
    McpOutput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CoreErrorCode {
    #[serde(rename = "invalid_args")]
    InvalidArgs,
    #[serde(rename = "unknown_method")]
    UnknownMethod,
    #[serde(rename = "not_found")]
    NotFound,
    #[serde(rename = "locked")]
    Locked,
    #[serde(rename = "unavailable")]
    Unavailable,
    #[serde(rename = "invalid_rules")]
    InvalidRules,
    #[serde(rename = "policy_rejected")]
    PolicyRejected,
    #[serde(rename = "network_unavailable")]
    NetworkUnavailable,
    #[serde(rename = "submission_blocked")]
    SubmissionBlocked,
    #[serde(rename = "storage")]
    Storage,
    #[serde(rename = "io")]
    Io,
    #[serde(rename = "execution")]
    Execution,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreRpcRequest {
    pub jsonrpc: JsonRpcVersion,
    pub id: serde_json::Value,
    pub method: CoreMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreRpcSuccessResponse {
    pub jsonrpc: JsonRpcVersion,
    pub id: serde_json::Value,
    pub result: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreRpcErrorData {
    #[serde(rename = "coreError")]
    pub core_error: CoreErrorCode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreRpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<CoreRpcErrorData>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreRpcErrorResponse {
    pub jsonrpc: JsonRpcVersion,
    pub id: serde_json::Value,
    pub error: CoreRpcError,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CoreRpcResponse {
    SuccessResponse(CoreRpcSuccessResponse),
    ErrorResponse(CoreRpcErrorResponse),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CoreNetworkState {
    #[serde(rename = "open")]
    Open,
    #[serde(rename = "enforced")]
    Enforced,
    #[serde(rename = "advisory")]
    Advisory,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CorePermissionEffect {
    #[serde(rename = "allow")]
    Allow,
    #[serde(rename = "ask")]
    Ask,
    #[serde(rename = "deny")]
    Deny,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CorePermissionKind {
    #[serde(rename = "tool")]
    Tool,
    #[serde(rename = "command")]
    Command,
    #[serde(rename = "path")]
    Path,
    #[serde(rename = "mcp")]
    Mcp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CorePermissionLayer {
    #[serde(rename = "org")]
    Org,
    #[serde(rename = "project")]
    Project,
    #[serde(rename = "user")]
    User,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CorePermissionRule {
    pub effect: CorePermissionEffect,
    pub kind: CorePermissionKind,
    pub pattern: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer: Option<CorePermissionLayer>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreSuggestedPermissionRule {
    pub effect: CorePermissionEffect,
    pub kind: CorePermissionKind,
    pub pattern: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreToolPreviewFile {
    pub path: String,
    pub diff: String,
    pub added: i64,
    pub removed: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreToolPreviewDiff {
    pub diff: String,
    pub added: i64,
    pub removed: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<CoreToolPreviewFile>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreToolPreviewError {
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CoreToolPreview {
    Diff(CoreToolPreviewDiff),
    Error(CoreToolPreviewError),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreSubmission {
    pub repo: String,
    pub branch: String,
    pub base: String,
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CoreToolFileChangeKind {
    #[serde(rename = "added")]
    Added,
    #[serde(rename = "modified")]
    Modified,
    #[serde(rename = "deleted")]
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreToolFileChange {
    pub path: String,
    pub kind: CoreToolFileChangeKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreToolReview {
    pub snapshot: String,
    pub path: String,
    pub created: bool,
    pub added: i64,
    pub removed: i64,
    pub diff: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CoreToolCompletedStatus {
    #[serde(rename = "completed")]
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CoreToolApprovalRequiredStatus {
    #[serde(rename = "approval_required")]
    ApprovalRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CoreShellKind {
    #[serde(rename = "cmd")]
    Cmd,
    #[serde(rename = "pwsh")]
    Pwsh,
    #[serde(rename = "sh")]
    Sh,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CoreToolCredentialRequiredStatus {
    #[serde(rename = "credential_required")]
    CredentialRequired,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreToolImage {
    #[serde(rename = "mediaType")]
    pub media_type: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreToolCompleted {
    pub status: CoreToolCompletedStatus,
    pub content: String,
    #[serde(rename = "isError")]
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<CoreToolImage>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<CoreToolReview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviews: Option<Vec<CoreToolReview>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed: Option<Vec<CoreToolFileChange>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub violation: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitted: Option<CoreSubmission>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreToolApprovalRequired {
    pub status: CoreToolApprovalRequiredStatus,
    pub ticket: String,
    pub tool: String,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<CoreShellKind>,
    pub reason: String,
    pub confined: bool,
    pub network: CoreNetworkState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submission: Option<CoreSubmissionPin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<CoreToolPreview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forced: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub untrusted: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preapproved: Option<CorePermissionRule>,
    #[serde(
        rename = "suggestedRule",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub suggested_rule: Option<CoreSuggestedPermissionRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<CoreAskQuestion>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreSubmissionPin {
    pub repo: String,
    pub branch: String,
    pub base: String,
    pub commit: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreAskQuestion {
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreToolCredentialRequired {
    pub status: CoreToolCredentialRequiredStatus,
    pub ticket: String,
    pub repo: String,
    pub branch: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CoreToolReply {
    Completed(CoreToolCompleted),
    ApprovalRequired(CoreToolApprovalRequired),
    CredentialRequired(CoreToolCredentialRequired),
}
