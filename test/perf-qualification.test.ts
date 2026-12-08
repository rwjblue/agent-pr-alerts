import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRelease, checkSamples, type Evidence } from "../scripts/perf-qualification.ts";
import { summarize, type Arm, type Case, type Sample } from "../scripts/perf-results.ts";

const commit = "a".repeat(40);
const cases: Case[] = ["startup", "warm-add", "same-schema", "next-schema"];
const samples = (name: Case, arm: Arm = "candidate", tail: number[] = []) =>
  Array.from({ length: 40 }, (_, i): Sample => ({ case: name, arm, trial: i + 1, outcome: "ok", elapsedMs: tail[i - 40 + tail.length] ?? 15, dbBytes: 4096 }));

const report = (day: number, hour: number, paired = false): Evidence => {
  const source = { commit, dirty: false, sha256: Object.fromEntries(["a", "b", "c", "add"].map(k => [k, "d".repeat(64)])) };
  return { version: 1, fixture: "happy-path-v1", started: new Date(Date.UTC(2026, 11, day, hour)).toISOString(),
    platform: "linux-x64", node: "v26.14.0", rust: "rustc fixture", runs: 40, warmups: 0, positiveControl: false,
    host: { name: "bench-host", image: null, kernel: "kernel", os: "test", cpu: "test-cpu" },
    builds: { candidate: source, baseline: paired ? { ...source } : null }, error: null, actual: null,
    samples: cases.flatMap(name => [...samples(name), ...(paired ? samples(name, "baseline") : [])]) };
};
const exercise = () => [report(1, 1, true), report(1, 2, true), report(2, 1, true), report(2, 2, true), report(3, 1, true)];

for (const [name, cap] of [["startup", 100], ["warm-add", 100], ["same-schema", 500], ["next-schema", 500]] as const) {
  test(`${name}: strict p95 keeps slow successes visible without failing on one spike`, () => {
    const oneSlow = samples(name, "candidate", [cap + 20]);
    assert.equal(checkSamples(oneSlow, "candidate", [name]).status, "PASS");
    assert.equal(summarize(name, "candidate", oneSlow).maxMs, cap + 20);
    assert.equal(summarize(name, "candidate", oneSlow).overBudget, 1);
    assert.equal(checkSamples(samples(name, "candidate", [cap - 0.001, cap + 20, cap + 20]), "candidate", [name]).status, "PASS");
    assert.equal(checkSamples(samples(name, "candidate", [cap, cap + 20, cap + 20]), "candidate", [name]).status, "FAIL");
  });
}

test("one failed or timed-out command fails even if p95 would pass", () => {
  const rows = samples("warm-add");
  rows[3] = { case: "warm-add", arm: "candidate", trial: 4, outcome: "error", error: "deadline elapsed" };
  assert.equal(checkSamples(rows, "candidate", ["warm-add"]).status, "FAIL");
  assert.equal(checkSamples([...rows.slice(0, 2), rows[4]], "candidate", ["warm-add"]).status, "INCONCLUSIVE");
});

test("only a qualified matching reference environment can pass an exact release commit", () => {
  const candidate = report(4, 1);
  const calibration = exercise();
  assert.equal(checkRelease(candidate, calibration, commit).status, "PASS");
  assert.equal(checkRelease(candidate, calibration, "b".repeat(40)).status, "INCONCLUSIVE");
  assert.equal(checkRelease({ ...candidate, positiveControl: true }, calibration, commit).status, "INCONCLUSIVE");
  assert.equal(checkRelease({ ...candidate, platform: "macos-arm64" }, calibration, commit).status, "INCONCLUSIVE");
  assert.equal(checkRelease(candidate, calibration.slice(0, 4), commit).status, "INCONCLUSIVE");
  assert.equal(checkRelease(candidate, [...calibration.slice(0, 4), calibration[0]], commit).status, "INCONCLUSIVE");
  const changedHost = structuredClone(candidate);
  changedHost.host.kernel = "new kernel";
  assert.equal(checkRelease(changedHost, calibration, commit).status, "INCONCLUSIVE");
  assert.equal(checkRelease(candidate, calibration, commit, true).status, "INCONCLUSIVE");
  candidate.actual = { from: "f".repeat(64), to: "e".repeat(64), schema: { from: 3, to: 4 } };
  candidate.samples.push(...samples("actual-migration"));
  assert.equal(checkRelease(candidate, calibration, commit, true).status, "PASS");
});

test("SHA-256 Git commits are eligible without accepting abbreviated commit IDs", () => {
  const full = "c".repeat(64);
  const candidate = report(4, 1);
  const calibration = exercise();
  for (const block of [candidate, ...calibration]) {
    block.builds.candidate.commit = full;
    if (block.builds.baseline) block.builds.baseline.commit = full;
  }
  assert.equal(checkRelease(candidate, calibration, full).status, "PASS");
  for (const length of [8, 39, 41, 63]) {
    const abbreviated = full.slice(0, length);
    candidate.builds.candidate.commit = abbreviated;
    assert.equal(checkRelease(candidate, calibration, abbreviated).status, "INCONCLUSIVE");
  }
});

test("qualification requires headroom in both arms, and a valid miss is never a pass", () => {
  const candidate = report(4, 2);
  const calibration = exercise();
  calibration[0].samples = calibration[0].samples.filter(row => !(row.case === "warm-add" && row.arm === "baseline"));
  calibration[0].samples.push(...samples("warm-add", "baseline", [71, 71, 71]));
  assert.equal(checkRelease(candidate, calibration, commit).status, "INCONCLUSIVE");
  candidate.samples = candidate.samples.filter(row => row.case !== "warm-add");
  candidate.samples.push(...samples("warm-add", "candidate", [150, 150, 150]));
  assert.equal(checkRelease(candidate, calibration, commit).status, "FAIL");
});
