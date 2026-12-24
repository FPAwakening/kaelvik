# Agent stability benchmark

The stability benchmark runs the built desktop application against isolated temporary projects and scripted loopback model fixtures. It measures the correctness of the local agent/runtime and user-visible recovery paths, not the intelligence, pricing, availability or latency of an external model service. It requires no model credentials.

## Run

Install the locked workspace dependencies and the normal native desktop prerequisites first. On Linux, supply a desktop session or the same virtual-display setup used for desktop E2E. A fresh checkout must have a working Rust toolchain.

From the repository root:

```sh
node scripts/bench/stability.mjs --list
pnpm bench:stability --profile p0 --out stability-p0.json
pnpm bench:stability --profile p0 --suite group-chat,spending --repeat 3 --out stability-repeat.json
pnpm bench:stability --profile extended --out stability-extended.json
```

The package command builds the desktop and native Core before measuring. For an already-built checkout, run `node scripts/bench/stability.mjs` with the same options; the report fingerprints the actual desktop bundle and Core executable. The output must be a new file in an existing directory, and the runner never overwrites earlier results. On a fresh Linux/CI environment use `xvfb-run -a pnpm bench:stability ...` when there is no display. The development fixture key is not a production credential-storage acceptance test.

## Profiles

| P0 suite    | Assertions exercised by real desktop test entry points                                                                                                                                                                                                                       |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| group-chat  | Stable member identity, explicit targets and structured suggestions, no unauthorized dispatch, write isolation, budget reservation/settlement, disconnects and crash/restart with no replay, scoped audit and history, version-bound dependencies, confirmed meeting minutes |
| verify      | Actual failing/passing project verification, bounded repair, independently reviewed writable subagent outcomes                                                                                                                                                               |
| spending    | Selected model routing, fallback and accounting, cost and token limits                                                                                                                                                                                                       |
| persistence | Queue/pause/interruption, process recovery, durable conversation output, failed transport and interrupted validation                                                                                                                                                         |
| security    | Actual authorization, project isolation, outbound redaction and the locally simulated organization's policy                                                                                                                                                                  |
| market      | Third-party author/consumer round trip, trusted package lifecycle and runtime authorization                                                                                                                                                                                  |
| context     | Context clipping/compaction evidence, controlled context extension and long encrypted histories                                                                                                                                                                              |

The extended profile also exercises meetings, parallel projects, change review, hooks and memory, extension development, memory synchronization, attachments and the embedded browser.

Each workload runs in its own child process. The environment is restricted to fixture/system necessities, external model configuration is not inherited, and test requests and file operations target temporary projects and local services. The benchmark does not install public market packages, act on the user's real project, or publish a build.

## Interpret the report

The JSON includes the selected profile, repeat count, build fingerprints, per-file completion and pass/fail/skip counts, per-test durations, repeat stability and p50/p95 elapsed times. Instrumented loopback fixtures record numeric request count, response completion/interruption, HTTP errors, reported fixture token counts and fixture time-to-first-event/duration. A fixture that is not instrumented is explicitly identified; missing observations are not counted as zero. A scripted usage number tests the application's accounting, not an external provider's bill. Intentional fixture delays and fresh credential-store setup affect measurements, so compare only like-for-like profiles, artifact versions and host conditions.

Zero tests, failed assertions, skips, cancelled tests, incomplete reports, invalid measurements, process errors, timeouts or a changed build fingerprint cause a nonzero exit. The runner's own regression tests validate these negative paths. Every mandatory workload must pass; a fast failure must never produce a successful gate.

Use repeated runs for an empirical stability signal; a single successful fixture run is evidence for its tested conditions only. Keep the normal repository check/test/E2E gates for broader regressions. No claim about external model semantic quality or live network/provider reliability follows from this benchmark.
