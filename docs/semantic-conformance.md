# Extension conformance gate

Run against a local source build:

```sh
pnpm bench:conformance --out conformance.json --repeat 2
```

The report target must be a new file in an existing directory. A first run can use
the default single repetition; two or more independently isolated repetitions
also verify that each reference and input fingerprint is stable. Exit 0 means all
required observations matched; exit 1 means the gate did not pass; invalid options
or an unusable report destination return exit 2.

## What is exercised

The gate launches the real desktop bridge, runtime and local execution engine in
temporary profiles and projects. It generates temporary signing keys and
controlled extension packages, a loopback tool server, and scripted model
responses. It does not load a person's model account or extensions. All inputs
and allowed effects are deliberately constructed test data.

| Required suite                    | Observable contract                                                                                                                             |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP and Hooks                     | Ordered requests and arguments, tool visibility, results and denial, approval, restrictions, untrusted tool output, revocation                  |
| Named specialists and procedures  | Scoped tools, role and context, effects on files, ordered workflow stages and approval, interruption and revocation                             |
| Context and memory                | Actual model-request coverage, omissions and recovery, explicit local rules and controlled reference selection, invalidated or withdrawn memory |
| Extension and gateway integration | Package authentication, install/update/rollback/revocation, resource mapping, permission and invocation boundaries                              |

Each suite explicitly selects a small JSON projection of the behavior being
checked. In some cases the independent local configuration supplies a reference
for the extension path; in others the fixture specifies an observable
contract (such as no writes or rejected approval). The fixed observation
manifest requires each case exactly once in each run.

The normalizer sorts object keys; arrays **retain their order**. Whitespace,
case, booleans, exact numbers, missing fields and null are not collapsed.
Unsupported types are rejected. Case-specific projections in the fixtures
exclude irrelevant runtime-generated IDs, temporary paths and timing without
discarding the field being checked. Do not normalize away permission,
origin, scope, protocol order, error, or effect. A case should exercise an
actual runtime path and collect observed evidence, not copy the expected
object back as actual. Test assertions outside the projection must still pass.

## Reading the result

The report includes build and fixture file digests, desktop version, the
normalizer version, observation ID, fingerprints of normalized input/reference
and actual data, match status, test counts and bounded mismatch field paths.
Values at differing paths are represented by their types and SHA-256 fingerprints,
not raw output or secrets. These are reproducibility identifiers, not signatures
or a guarantee against modification after report creation. Fixture data is
synthetic; **do not use this harness to record private conversation or account
data**.

An observation mismatch fails even if a test catches the thrown error. Missing,
duplicate, malformed or unexpected observations fail. Test failure, zero
tests, skipped or incomplete tests, timeout, cancellation, build changes and
reference/input drift across repeated runs also fail. When diagnosing a case,
locate its observation ID in the named test file and use the fixed input and
projection to recreate the behavior. A failed field can be identified without
copying a full model request to a report.

## Bounds

This is a contract regression gate for the explicitly fixed cases on the
platform on which it runs. It is not proof of equivalence for all inputs,
unseen package versions, natural-language summaries, model response quality or
real third-party data. Local reference selection and fixed simulated responses
do not establish a provider's answer quality or caching behavior. Run on each
target platform before reporting its results; successful source-build tests
are not an installed or signed release certificate.

The independent stability benchmark measures broader workflow completion and
should continue to run separately; do not add the two sets of test counts as
if they were independent coverage.
