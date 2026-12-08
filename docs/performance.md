# Happy-path performance

Correctness tests wait for state, not a stopwatch. These separate performance
checks measure successful local CLI receipts. Their budgets are not application
deadlines. A slow successful operation is reported; a timeout, bad receipt or
incorrect state is an error even in an advisory run.

## Run the benchmark

Use a clean checkout on macOS arm64 or Linux x64. The task builds native
release fixtures once per checkout, then runs each sample serially using fresh,
disposable alert state. The binaries, including an optimized bench-only Add
fixture, stay in temporary directories. Never publish fixture archives. The
Add fixture uses an inert token and validates the loopback-only test origin at
startup; real GitHub and credential-helper latency are not part of this test.

```sh
out="$(mktemp -d)"
mise run perf:happy-path --output "$out/report.json"
```

The default is 40 attempts per case, with no hidden warmup samples. Each startup
uses a fresh profile and the same installed binary. The install's first
executable activation is reported separately as `activation`; it is not hidden
or used as a sample of ordinary startup. Use `--runs 2` for a smoke run. Use
`--baseline /path/to/trusted/clean/checkout` for alternating baseline/candidate
pairs on the same machine (`--seed 1` reverses the starting order). Use the
same path as the candidate to run A/A on identical binaries. `--allow-dirty`
is for exploration, not release evidence. When schemas match, paired upgrades
share the same source binary. Relative deltas aren't reported for upgrades
with unlike source schemas.

## What the numbers include

| Case | Budget | Stopwatch |
| --- | --- | --- |
| `startup` | <100 ms | From spawning `service start` on fresh state through its ready/resume receipt. `reopen` measures already initialized, stopped state separately. |
| `warm-add` | <100 ms | From spawning `watch add` through the committed receipt for a new PR on the same daemon. Untimed setup warms Identity/HTTP and waits for the seed's first poll. `first-add` includes Identity and a cold HTTP connection on an already-ready daemon. Both resolve a real fixture target and verify the saved watch. |
| `same-schema`, `next-schema` | <500 ms each | From spawning the new binary's first `watch list` through real handoff and its receipt. Includes old-service drain, writer ownership, backup and migration when needed, and verified readiness. Excludes archive extraction and installation. Before timing, the old service is idle with 30 active issue watches, 1,000 mixed acknowledged/unread deliveries, and polls due in the future. `*-smoke` uses the original one-watch profile. |

The same/next-schema archive builds are synthetic; the handoff and backup are
real. If a release changes schema, pass the actual old/new managed archives
and expected versions too, using `--migration-from OLD.tar.gz --migration-to
NEW.tar.gz --migration-schemas FROM:TO`. This runs the real migration as a
separate `actual-migration` case. Use only trusted archives.

`report.json` retains attempts and errors, executable/commit identities, host
and toolchain metadata, and p50, p95, maximum and counts at or over budget.
Coverage, receipts, preserved watches and unread state are checked outside
the stopwatch. A valid over-budget summary is advisory here; this command is
not a release gate. Large databases, busy poll/drain paths, first executable
activation and live GitHub latency do not share these reference budgets.

## Qualify a pre-release reference runner

The on-demand **Happy-path performance (advisory)** workflow records samples
on hosted Ubuntu and macOS. No PR or release workflow requires these timings.
Do not attach a persistent personal runner to untrusted public PRs.

To qualify one trusted Linux x64 reference host, use serial runs on local disk
with no concurrent workloads. Prepare toolchains/dependencies first and make
only loopback networking available during the benchmark. On the same named
host, collect at least five full `--baseline .` A/A reports spanning at least
three UTC dates. Keep all blocks; don't select the best five. Each arm needs
p95 ≤70 ms for `startup` and `warm-add`, and ≤350 ms for `same-schema` and
`next-schema`. The verifier matches the runner, OS, CPU, toolchain, and fixture
version; requalify when they change materially. macOS is advisory until
separately qualified.

After the owner approves activation, run a clean 40-sample candidate report
on that host for the exact reviewed pre-tag commit. Check it with:

```sh
mise run perf:check --report candidate.json --commit FULL_SHA \
  --qualification aa-1.json --qualification aa-2.json --qualification aa-3.json \
  --qualification aa-4.json --qualification aa-5.json
```

Use `--require-migration` for a schema-changing release and provide the actual
old/new archive run in the candidate report. Review the recorded archive
hashes before treating it as evidence for the release. The verifier consumes
trusted reports, not untrusted PR artifacts or a self-declared approval.

The strict budgets apply to the unrounded 38th value of 40 sorted valid
samples. Up to two slow successes can remain visible without failing that
percentile. A lost, timed-out or invalid receipt is **FAIL**, not a discarded
sample. Missing qualification, incomplete evidence, or an independently
documented setup or runner failure is **INCONCLUSIVE**, not PASS. If the
runner actually failed, retain the original report and do at most one full
rerun. Do not rerun a valid budget miss to find a faster answer. Until the
runner and gate are approved, report performance as advisory/not qualified.

For a diagnostic positive control, `perf:happy-path --slow-add` holds the
loopback Resolve response for at least 150 ms from invocation for every
`warm-add` trial. The watches still have to commit and return, and the timing
summary must show the budget misses. The verifier rejects control reports as
release evidence.
