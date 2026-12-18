# 45. Tools on demand

Date: 2026-04-28

## Status

Accepted

## Context

Every model request carried the JSON schema of every tool the host could
provide: file and shell tools, language-server tools, repository and semantic
indexes, browser control, web access, subagents, skills, memory, the task list
and every MCP tool. Most turns use only a few of them. The unused schemas cost
input tokens on every model turn, make the important instructions easier to
miss, and grow without bound as MCP servers are added.

Hiding tools cannot be a permission decision. The security core still decides
what may run, and a hidden tool that is invoked must not become a secret back
door around policy. The problem is only what the model is shown.

## Decision

The runtime wraps the host tool chain in a deferring gateway. The everyday
coding tools remain visible: project file tools, `shell_run`, `git_submit`,
`todo_write`, the already-advertised `skill` reader and `tool_search`. Everything
else starts deferred. Deferred
tools are not sent to the model, but the underlying host chain can still
invoke them once activated, and every invocation passes the same hooks,
permissions, approvals, sandbox and audit path as before.

`tool_search` is always visible. It accepts a natural-language query and, when
precision matters, explicit tool names. It activates the matching deferred
tools for the conversation; because the engine asks the gateway for the tool
list at the start of every model turn, activated tools are offered in the next
model request. The result is deliberately compact and does not duplicate the
schema: the schema is present in the next request's tool list.

The deferring gateway keeps the authoritative catalog complete inside the host:
an inactive entry is present with `deferred: true`, while the engine removes
those entries from the tool list sent to the model. This distinction matters.
Policy wrappers outside the deferring gateway still see and filter the real
catalog; the engine can still reject a genuinely unknown name and can still
enforce the vision capability of a hidden image-producing tool. Only the
model's schema list is smaller.

A small activation budget applies. When it is exceeded, the least recently
activated deferred tools fall out of the offered list again. Activation is a
context-management hint, not a security boundary. Exact use of a real deferred
tool may pass through the same hooks, permissions, approvals, sandbox and
audit path, and activates that family so its schema is present on later turns.
A name outside the catalog — or one the current mode, step or role has filtered
out — is refused as unknown. Tools producing images remain unavailable to a
model declared unable to read images, however the call arrives. Capability
families that are useful together activate together: browser control,
language-server navigation, background-command inspection, and the writable
subagent merge/discard triad.

`tool_search` itself only reads the local tool catalog. It is a harmless host
tool for core policy purposes, is included in the read-only tool inventory and
console labels, and can run in parallel with other read-only calls. MCP tools
remain individually named and individually subject to the existing MCP
approval rules; activating one never approves it.

## Consequences

Ordinary coding turns keep the tools they need while browser, language-server,
subagent, web, indexing and MCP schemas stop occupying every request. A model
that needs one of those capabilities first spends one small `tool_search`
call. The standing instructions tell it to do so.

The system prompt cannot list deferred tools dynamically because it is stable
for prompt caching. Discovery therefore depends on the `tool_search`
description and activated tools' own descriptions. Search quality is lexical
rather than semantic; explicit names are the precise escape hatch.

Subagents deliberately keep their existing narrowed view of the underlying
gateway. Their context is already constrained by their role-specific tool
lists; making them perform a second discovery step would cost turns without a
corresponding safety benefit.
