#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Measure successful native startup, warm registration and packaged handoffs"
//[MISE] depends=["setup"]

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, hostname, release, version } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { command } from "../../../scripts/command.ts";
import { nativeBinary, nativePlatform } from "../../../scripts/native-archive.ts";
import { cases, pairedDelta, summarize, type Case, type Sample } from "../../../scripts/perf-results.ts";
import { acceptUpgrade, measureNativeStart, unpackNativeArchive } from "../../../scripts/upgrade-fixture.ts";
import { fixture } from "../../../test/github-fixture.ts";

const { values: opts } = parseArgs({ options: {
  output: { type: "string" }, baseline: { type: "string" }, runs: { type: "string", default: "40" },
  seed: { type: "string", default: "0" }, "allow-dirty": { type: "boolean" }, "slow-add": { type: "boolean" },
  "migration-from": { type: "string" }, "migration-to": { type: "string" }, "migration-schemas": { type: "string" },
} });
assert(opts.output, "Usage: mise run perf:happy-path -- --output report.json [--baseline <checkout>] [--runs 40] [--seed 0]");
assert.notEqual(process.env.GITHUB_REF_TYPE, "tag", "Do not run performance fixtures in a release-tag job");
const output = resolve(opts.output);
assert(!existsSync(output), `Refusing to overwrite ${output}`);
const runs = Number(opts.runs);
const seed = Number(opts.seed);
assert(Number.isSafeInteger(runs) && runs >= 1 && runs <= 200, "--runs must be 1–200");
assert(Number.isSafeInteger(seed) && seed >= 0, "--seed must be a nonnegative integer");
const from = opts["migration-from"];
const to = opts["migration-to"];
const [fromSchema, toSchema] = (opts["migration-schemas"] ?? "").split(":").map(Number);
const actual = from && to && fromSchema >= 2 && toSchema > fromSchema && Number.isSafeInteger(fromSchema) && Number.isSafeInteger(toSchema)
  ? { from: resolve(from), to: resolve(to), schema: { from: fromSchema, to: toSchema } } : null;
assert(actual || !(from || to || opts["migration-schemas"]), "Provide both migration archives and --migration-schemas FROM:TO");

const root = process.cwd();
const baseline = opts.baseline ? resolve(opts.baseline) : undefined;
const stage = fileURLToPath(new URL("../release/stage-upgrade-fixtures.ts", import.meta.url));
const tool = (program: string, args: string[], cwd = root) => execFileSync(program, args, { cwd, encoding: "utf8" }).trim();
const git = (cwd: string) => ({ commit: tool("git", ["rev-parse", "HEAD"], cwd), dirty: !!tool("git", ["status", "--porcelain"], cwd) });
const candidateInfo = git(root);
const baselineInfo = baseline && git(baseline);
assert(opts["allow-dirty"] || !(candidateInfo.dirty || (baselineInfo && baselineInfo.dirty)),
  "Use clean checkouts or pass --allow-dirty for advisory development measurements");

const rust = tool("rustc", ["-Vv"]);
const actualBuilds = actual && { from: digest(actual.from), to: digest(actual.to), schema: actual.schema };
mkdirSync(dirname(output), { recursive: true });
const scratch = mkdtempSync("/tmp/apa-perf-");
const empty = join(scratch, "empty");
mkdirSync(empty, { mode: 0o700 });
const proxy = "http://127.0.0.1:1";
const baseEnv = { PATH: empty, HOME: empty, XDG_CONFIG_HOME: empty, AGENT_PR_ALERTS_TOKEN: "fixture-token",
  http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, no_proxy: "127.0.0.1" };
const exec = promisify(execFile);

async function withFixture<T>(binary: string, run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<T>) {
  const cleanups: Array<() => void | Promise<void>> = [];
  try {
    return await run(await fixture({ after: fn => { cleanups.push(fn); }, diagnostic: console.error }, { binary, baseEnv }));
  } finally {
    for (const clean of cleanups) await clean();
  }
}

function digest(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

async function build(cwd: string, dir: string) {
  const archives = join(dir, "archives");
  const benchTarget = join(dir, "bench-only");
  command(process.execPath, [stage, archives], cwd);
  command("cargo", ["--config", "profile.release.package.agent-pr-alerts.debug-assertions=true", "build", "--locked",
    "--release", "--bin", nativeBinary, "--target-dir", benchTarget], cwd);
  const binary = join(benchTarget, "release", nativeBinary);
  await withFixture(binary, async f => {
    // Fail before any Add can use a build lacking the fixture-only lib code.
    await assert.rejects(exec(binary, ["service", "start", "--json"], {
      env: { ...f.env, AGENT_PR_ALERTS_TEST_API: "http://192.0.2.1:1" }, timeout: 12_000,
    }), /test API must be a loopback HTTP origin/);
  });
  const a = join(archives, "a.tar.gz"), b = join(archives, "b.tar.gz"), c = join(archives, "c.tar.gz");
  const install = join(dir, "native");
  mkdirSync(install, { mode: 0o700 });
  unpackNativeArchive(a, install);
  const native = join(install, nativeBinary);
  const activation = await measureNativeStart(native);
  return { a, b, c, binary, native, activation, schema: activation.schema,
    sha256: { a: digest(a), b: digest(b), c: digest(c), add: digest(binary) } };
}

type Binaries = Awaited<ReturnType<typeof build>>;

async function measureAdd(binary: string, warm: boolean) {
  return await withFixture(binary, async f => {
    await f.cli("service", "start", "--json");
    const before = (await f.waitForDaemonReady()).serving;
    if (warm) {
      await f.add(1, "seed");
      await f.waitForPoll("https://github.com/acme/demo/pull/1");
    }
    const queries = () => f.requestLog.filter(r => r.query === "Identity" || r.query === "Resolve").map(r => r.query);
    assert.deepEqual(queries(), warm ? ["Identity", "Resolve"] : []);
    const release = opts["slow-add"] && warm ? f.holdResolve(3) : undefined;
    const started = performance.now();
    const late = release && delay(150).then(release);
    let stdout: string;
    let elapsedMs: number;
    try {
      ({ stdout } = await exec(binary, ["watch", "add", "acme/demo#3", "--consumer", "measure", "--json"],
        { env: f.env, encoding: "utf8", timeout: 12_000 }));
      elapsedMs = performance.now() - started;
    } finally {
      if (late) await late;
    }
    type Watch = { id: number; target: { number: number }; registered_at: number; expires_at: number };
    const receipt = JSON.parse(stdout) as Watch;
    assert(Number.isSafeInteger(receipt.id) && receipt.id > 0 && receipt.target.number === 3);
    assert.deepEqual(queries(), warm ? ["Identity", "Resolve", "Resolve"] : ["Identity", "Resolve"]);
    assert.equal((await f.serviceStatus()).serving?.instance, before.instance);
    const watches = await f.json<Watch[]>("watch", "list", "--consumer", "measure");
    const registration = (w: Watch) => [w.id, w.target, w.registered_at, w.expires_at];
    // The first poll may already have advanced the watch's coverage.
    assert.deepEqual(watches.map(registration), [registration(receipt)]);
    return { elapsedMs, dbBytes: statSync(join(f.dir, "watch.sqlite3")).size };
  });
}

function measure(name: Case, bins: Binaries, commonSource = bins) {
  switch (name) {
    case "startup": return measureNativeStart(bins.native);
    case "reopen": return measureNativeStart(bins.native, true);
    case "first-add": return measureAdd(bins.binary, false);
    case "warm-add": return measureAdd(bins.binary, true);
    case "same-schema-smoke": return acceptUpgrade(commonSource.a, bins.b, "same-schema");
    case "next-schema-smoke": return acceptUpgrade(commonSource.b, bins.c, "next-schema");
    case "same-schema": return acceptUpgrade(commonSource.a, bins.b, "same-schema", "reference");
    case "next-schema": return acceptUpgrade(commonSource.b, bins.c, "next-schema", "reference");
    case "actual-migration":
      assert(actual);
      return acceptUpgrade(actual.from, actual.to, actual.schema, "reference");
  }
}

const samples: Sample[] = [];
const report = {
  version: 1, started: new Date().toISOString(), platform: nativePlatform(),
  host: { name: hostname(), kernel: release(), image: process.env.ImageVersion ?? null, os: version(), cpu: cpus()[0]?.model },
  node: process.version, rust, runs, warmups: 0, seed, fixture: "happy-path-v1", positiveControl: !!opts["slow-add"],
  actual: actualBuilds, sameUpgradeSource: false, deltas: [] as ReturnType<typeof pairedDelta>[],
  activation: {} as Record<string, Binaries["activation"]>,
  builds: { candidate: candidateInfo, baseline: baselineInfo || null } as Record<string, ReturnType<typeof git> & { sha256?: Binaries["sha256"] } | null>,
  samples, summaries: [] as ReturnType<typeof summarize>[], error: null as string | null,
};

try {
  const candidate = await build(root, join(scratch, "candidate"));
  report.builds.candidate = { ...candidateInfo, sha256: candidate.sha256 };
  report.activation.candidate = candidate.activation;
  const reference = baseline ? baseline === root ? candidate : await build(baseline, join(scratch, "baseline")) : undefined;
  if (reference && baselineInfo) {
    report.builds.baseline = { ...baselineInfo, sha256: reference.sha256 };
    if (reference !== candidate) report.activation.baseline = reference.activation;
  }
  const commonSource = reference?.schema === candidate.schema ? reference : undefined;
  report.sameUpgradeSource = commonSource !== undefined;
  for (const name of cases) {
    if (name === "actual-migration" && !actual) continue;
    for (let trial = 1; trial <= runs; trial++) {
      const order = reference && name !== "actual-migration" ? ["candidate", "baseline"] as const : ["candidate"] as const;
      const arms = (trial % 2) === (seed % 2) ? [...order].reverse() : order;
      for (const arm of arms) {
        try {
          const result = await measure(name, arm === "candidate" ? candidate : reference!, commonSource);
          samples.push({ case: name, arm, trial, ...result, outcome: "ok" });
        } catch (error) {
          samples.push({ case: name, arm, trial, outcome: "error", error: String(error) });
          throw error;
        }
      }
    }
  }
  if (!candidateInfo.dirty) assert.deepEqual(git(root), candidateInfo, "Candidate changed during the run");
  if (baseline && baselineInfo && !baselineInfo.dirty) assert.deepEqual(git(baseline), baselineInfo, "Baseline changed during the run");
} catch (error) {
  report.error = String(error);
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const name of cases) {
    for (const arm of ["candidate", "baseline"] as const) {
      const rows = samples.filter(s => s.case === name && s.arm === arm);
      if (rows.length) report.summaries.push(summarize(name, arm, rows));
    }
    if (!name.includes("schema") || report.sameUpgradeSource) {
      const delta = pairedDelta(name, samples);
      if (delta.pairs) report.deltas.push(delta);
    }
  }
  try {
    writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    console.table(report.summaries);
    console.log(`Advisory only. All samples: ${output}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
