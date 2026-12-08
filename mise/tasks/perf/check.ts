#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Check trusted performance evidence for a qualified release candidate (manual)"

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkRelease, type Evidence } from "../../../scripts/perf-qualification.ts";

const { values } = parseArgs({ options: { report: { type: "string" }, commit: { type: "string" },
  qualification: { type: "string", multiple: true }, "require-migration": { type: "boolean" } } });
assert(values.report && values.commit,
  "Usage: mise run perf:check --report report.json --commit FULL_SHA --qualification aa-1.json [--qualification …] [--require-migration]");
try {
  const read = (file: string): Evidence => JSON.parse(readFileSync(file, "utf8"));
  const verdict = checkRelease(read(values.report), (values.qualification ?? []).map(read), values.commit, values["require-migration"]);
  console.log(`${verdict.status}: ${verdict.reasons.join("; ")}`);
  process.exitCode = verdict.status === "PASS" ? 0 : verdict.status === "FAIL" ? 1 : 2;
} catch (error) {
  console.error(`INCONCLUSIVE: Could not read performance evidence: ${error}`);
  process.exitCode = 2;
}
