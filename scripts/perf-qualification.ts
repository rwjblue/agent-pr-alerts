import { budgets, cases, summarize, type Arm, type Case, type Sample } from "./perf-results.ts";

const trials = 40;
const required: Case[] = ["startup", "warm-add", "same-schema", "next-schema"];
type Source = { commit: string; dirty: boolean; sha256: Record<string, string> };
export type Evidence = {
  version: number; fixture: string; started: string; platform: string; node: string; rust: string;
  host: { name: string; kernel: string; image: string | null; os: string; cpu: string };
  runs: number; warmups: number; positiveControl: boolean;
  builds: { candidate: Source; baseline: Source | null };
  error: string | null; samples: Sample[];
  actual: { from: string; to: string; schema: { from: number; to: number } } | null;
};
type Result = { status: "PASS" | "FAIL" | "INCONCLUSIVE"; reasons: string[] };
const result = (status: Result["status"], ...reasons: string[]): Result => ({ status, reasons });
const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const sha256 = /^[a-f0-9]{64}$/;

export function checkSamples(samples: Sample[], arm: Arm, names: Case[], count = trials, headroom = false): Result {
  const failures: string[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const rows = samples.filter(row => row.case === name && row.arm === arm);
    if (rows.some(row => row.outcome === "error" || !Number.isFinite(row.elapsedMs) || row.elapsedMs < 0)) {
      failures.push(`${arm} ${name}: at least one invalid or unsuccessful attempt`);
      continue;
    }
    if (rows.length !== count || new Set(rows.map(row => row.trial)).size !== count ||
      rows.some(row => !Number.isSafeInteger(row.trial) || row.trial < 1 || row.trial > count)) {
      missing.push(`${arm} ${name}: expected exactly one valid sample for each of trials 1–${count}`);
      continue;
    }
    const { p95Ms } = summarize(name, arm, rows);
    const limit = budgets[name] * (headroom ? .7 : 1);
    if (p95Ms === null || (headroom ? p95Ms > limit : p95Ms >= limit)) {
      failures.push(`${arm} ${name}: p95 ${p95Ms} ms misses ${headroom ? "qualification" : "performance"} budget ${limit} ms`);
    }
  }
  if (failures.length) return result("FAIL", ...failures, ...missing);
  return missing.length ? result("INCONCLUSIVE", ...missing) : result("PASS");
}

function environment(report: Evidence) {
  const h = report.host;
  return [report.platform, report.fixture, report.node, report.rust, h?.name, h?.kernel, h?.image, h?.os, h?.cpu];
}

function eligible(report: Evidence) {
  const source = report.builds?.candidate;
  return report.version === 1 && report.fixture === "happy-path-v1" && report.platform === "linux-x64" &&
    report.runs === trials && report.warmups === 0 && report.positiveControl === false &&
    Number.isFinite(Date.parse(report.started)) && environment(report).every(x => x === null || typeof x === "string" && !!x) &&
    source && fullSha.test(source.commit) && source.dirty === false &&
    ["a", "b", "c", "add"].every(name => sha256.test(source.sha256?.[name])) &&
    Array.isArray(report.samples) && report.samples.every(row => row && cases.includes(row.case) &&
      (row.arm === "candidate" || row.arm === "baseline") && (row.outcome === "ok" || row.outcome === "error"));
}

export function checkRelease(candidate: Evidence, qualification: Evidence[], commit: string, requireMigration = false): Result {
  if (!fullSha.test(commit) || !eligible(candidate) || candidate.builds.candidate.commit !== commit) {
    return result("INCONCLUSIVE", "Need a clean, non-control Linux x64 report for the exact candidate with 40 attempts per case");
  }
  if (candidate.samples.some(row => row.outcome === "error")) {
    return result("FAIL", "The candidate report contains an unsuccessful attempt; see its raw samples");
  }
  if (candidate.error !== null) return result("INCONCLUSIVE", "The candidate benchmark could not complete");
  const actual = candidate.actual;
  if ((requireMigration || actual) && (!actual || !sha256.test(actual.from) || !sha256.test(actual.to) ||
      !Number.isSafeInteger(actual.schema?.from) || !Number.isSafeInteger(actual.schema?.to) ||
      actual.schema.from < 2 || actual.schema.to <= actual.schema.from)) {
    return result("INCONCLUSIVE", "Missing evidence for the actual managed-schema migration");
  }
  const checked = checkSamples(candidate.samples, "candidate", actual ? [...required, "actual-migration"] : required);
  if (checked.status !== "PASS") return checked;

  const times = new Set<number>();
  const dates = new Set<string>();
  for (const block of qualification) {
    if (!eligible(block) || block.error !== null || JSON.stringify(environment(block)) !== JSON.stringify(environment(candidate))) {
      return result("INCONCLUSIVE", "Qualification and candidate must use the same clean Linux host, toolchain and fixture version");
    }
    const base = block.builds.baseline;
    const source = block.builds.candidate;
    if (base?.commit !== source.commit || base.dirty !== false ||
      !Object.keys(source.sha256).every(name => source.sha256[name] === base.sha256?.[name])) {
      return result("INCONCLUSIVE", "Qualification blocks must pair the same binary in both arms (--baseline .)");
    }
    if (block.samples.some(row => row.outcome === "error")) return result("INCONCLUSIVE", "Qualification contains an unsuccessful attempt");
    for (const arm of ["candidate", "baseline"] as const) {
      const headroom = checkSamples(block.samples, arm, required, trials, true);
      if (headroom.status !== "PASS") return result("INCONCLUSIVE", "Reference host has not qualified", ...headroom.reasons);
    }
    const time = Date.parse(block.started);
    if (time >= Date.parse(candidate.started) || times.has(time)) {
      return result("INCONCLUSIVE", "Each distinct qualification block must predate the candidate run");
    }
    times.add(time);
    dates.add(new Date(time).toISOString().slice(0, 10));
  }
  if (times.size < 5 || dates.size < 3) {
    return result("INCONCLUSIVE", "Reference host needs five clean A/A blocks over at least three UTC dates");
  }
  return result("PASS", "Candidate meets the absolute budgets on the qualified reference environment");
}
