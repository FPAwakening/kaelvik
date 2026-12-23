# Kaelvik

<p align="center"><img src="assets/brand/logo-horizontal.svg" alt="Kaelvik" width="400"></p>

<p align="center">
  <a href="https://github.com/FPAwakening/kaelvik/actions/workflows/ci.yml"><img src="https://github.com/FPAwakening/kaelvik/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg" alt="License: AGPL-3.0"></a>
</p>

> An AI agent desktop for a private enterprise network

Kaelvik is a privately deployed agent desktop: people use the agent for coding and everyday work on their machine, and the organization runs a control plane on its own network for identity, policy, procedures, model egress and audit.

[中文](README.zh-CN.md)

![Kaelvik asking before it runs a command](assets/screenshots/poster-en.svg)

## Documents

| Document                                        | Contents                                                                                                       |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [Requirements](docs/01-requirements.md)         | Positioning, roles, scenarios, functional and non-functional requirements, release scope, acceptance (Chinese) |
| [Architecture](docs/02-architecture.md)         | Overall architecture, stack, client and control plane, permissions, data, deployment, milestones (Chinese)     |
| [Development plan](docs/03-development-plan.md) | Engineering rules, environment, validation, work packages, testing and release (Chinese)                       |
| [ADRs](docs/adr/)                               | Accepted architecture decisions (git hosts, sandboxes, runner, replay)                                         |
| [Release readiness](docs/release-readiness.md)  | Items that must be closed before a public release (Chinese)                                                    |

The requirements, architecture and plan documents started as a November 2026 design draft. Some of that design is now implemented, and some of it was later changed. This file, `AGENTS.md` and the ADRs are authoritative; where a draft disagrees with the code, the code wins.

## License

AGPL-3.0, see [LICENSE](LICENSE).

## What runs today

![A finished conversation with its change panel](assets/screenshots/features-en.svg)

- A first-party agent engine (`packages/engine`): the conversation loop, model client and tool protocol.
- The security core (`crates/core`): workspace path limits, encrypted session storage, an audit log, credential scanning before submit. macOS, Windows and Linux each confine commands, to different degrees; `network.state` and the confirmation card report what actually holds. See “Command confinement” below.
- The desktop app (`apps/desktop`): a multi-project workbench, conversations and isolated worktrees, permission prompts, a command palette, an Extension Center with optional Magpie integration, and offline updates.
- The command-line agent (`apps/cli`): the same engine, tools and security core as the desktop, and it can sign in to the control plane.
- The control plane (`apps/server`) and admin console: GitHub / generic OIDC sign-in, device registration and binding, signed policy bundles, project roles, submission review, a model gateway, a hash-chained audit log, the unattended runner, and interactive approvals on Feishu, WeCom and DingTalk.
- Git integration: three review paths — a GitHub App, GitLab project tokens, and short-lived Gitea task tokens ([ADR 0020](docs/adr/0020-gitea-code-host.md)). An optional PR/MR review bot is described in [ADR 0011](docs/adr/0011-automatic-pull-request-review.md).

Performance and capacity figures in the design documents are still uncalibrated targets, not measurements.

## Sub-agents

Sub-agents come in two kinds: the read-only `explore` is always available, and the desktop also has writable sub-agents (`delegate`). Each works in a git worktree of its own, editing files and running commands with the same permissions, approvals and sandbox as the conversation; the audit log names which sub-agent did what, and its changes come back as a summary for the main agent or the person to merge (clashes are reported, never overwritten) or discard. Several can run at once, up to a limit set in Settings (3 by default, at most 8). Each one checks its own work in its worktree with the same verification settings, fixes its own failures first, and reports the outcome to the main agent and the sub-agent panel. The CLI and unattended runner tasks have them too (`--subagents N`, `KAELVIK_RUNNER_SUBAGENTS`), and a named specialist with `writable: true` in its front matter works the same way. See [ADR 0028](docs/adr/0028-writable-subagents.md) and [ADR 0065](docs/adr/0065-subagent-depth.md).

## Command confinement

A command asks for confirmation by default. The security core reports what this machine can actually enforce: `network.state` is `enforced` (the command has no other route out), `advisory` (proxy environment variables are set, but a program that ignores them is not stopped), or `open` (the policy does not restrict the network). The confirmation card also states the write scope and the network posture. None of the platforms is a complete isolation boundary.

| Platform | What is restricted                                                                                                                                                                                                                                                                                                                                                          | What is not, or only when a probe passes                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux    | When the probe passes, the command joins a dedicated user and network namespace and can only leave through the local allowlist proxy. Landlock allows writes only to the workspace, temporary directories and package caches. seccomp closes the pathname Unix-socket bypass.                                                                                               | If the probe fails (for example the distribution blocks unprivileged user namespaces), the network may be advisory only. Landlock does not restrict metadata such as chmod / chown, and does not restrict reading ordinary files outside the workspace (credential paths under the home directory are separately denied for write). See [ADR 0008](docs/adr/0008-linux-network-namespace-landlock.md).                                                |
| macOS    | Under `sandbox-exec` (seatbelt): writes only inside the workspace, temporary directories and common package caches; credential paths under the home directory cannot be read. When the network policy is restricted and the probe passes, the command can only reach this machine (localhost, where the proxy listens).                                                     | Without `sandbox-exec`, or when the probe fails, the corresponding write or network rules do not apply and the command runs with the user's permissions; `network.state` and the confirmation card report that it is not enforced.                                                                                                                                                                                                                    |
| Windows  | When the host supports MXC ProcessContainer: the command can only leave through the local allowlist proxy (`127.0.0.0/8` is allowed); the workspace is writable and the rest of a fixed drive is read-only. If the probe fails, the older low-integrity write path remains and the network is advisory. File edits are performed by the trusted core outside the container. | On a host without ProcessContainer, a program that ignores the proxy settings can leave directly. Removable drives, mapped drives and UNC paths are not marked read-only as a whole volume. Git for Windows' bundled `sh.exe` cannot start inside the container (local-path remotes and hooks fail; HTTPS remotes do not use it). IPv6 `::1` is not allowed by the current rules. See [ADR 0007](docs/adr/0007-windows-process-container-network.md). |

MCP stdio servers are started and owned by the security core and are confined like commands (ADR 0048); remote HTTP MCP servers have no local process. Either way, every call is asked, and the confirmation card says so.

## Running it

Node.js 22.19+, pnpm and a stable Rust toolchain are required. Copy `.env.example` to `.env`, fill in a model endpoint, then:

```bash
pnpm install
pnpm dev
```

Build, test and architectural constraints are in [AGENTS.md](AGENTS.md). Environment variables for the control plane and git hosts are documented in `.env.example`.

## Community

[LINUX DO](https://linux.do/)
