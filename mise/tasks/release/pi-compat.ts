#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Check packed Pi and CLI compatibility against published versions"
//[MISE] depends=["build"]

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compareVersions, stable } from "../../../scripts/changelog.ts";
import { command } from "../../../scripts/command.ts";
import { installPi, runPiFixtures } from "../../../scripts/pi-fixtures.ts";
import { piPackage, readRelease, stagedNames } from "../../../scripts/release.ts";
import { minimumCommitWatchCli } from "../../../packages/pi/client.ts";

const registry = "https://registry.npmjs.org";
const repo = process.env.GITHUB_REPOSITORY ?? "rwjblue/agent-pr-alerts";
const floor = "0.1.2"; // Tested baseline for numbered PR/issue watches.
const scratch = mkdtempSync(join(tmpdir(), "agent-pr-alerts-compat-"));
const checkoutDebug = resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug", "agent-pr-alerts");

async function metadata(url: string, headers?: HeadersInit) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  assert.ok(response.ok, `HTTP ${response.status} from ${url}`);
  return response.json();
}

try {
  const published = await metadata(`${registry}/${encodeURIComponent(piPackage)}/latest`);
  assert.equal(published.name, piPackage);
  assert.match(published.version, stable);
  assert.equal(new URL(published.dist.tarball).origin, registry, "Expected an npm registry tarball.");
  const response = await fetch(published.dist.tarball, { signal: AbortSignal.timeout(30_000) });
  assert.ok(response.ok, `Could not download npm Pi ${published.version}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(`sha512-${createHash("sha512").update(bytes).digest("base64")}`, published.dist.integrity,
    "Published Pi archive did not match registry integrity.");
  const oldPi = join(scratch, "published-pi.tgz");
  writeFileSync(oldPi, bytes);
  const publishedDir = join(scratch, "published");
  const candidateDir = join(scratch, "candidate");
  mkdirSync(publishedDir);
  mkdirSync(candidateDir);
  console.log(`Published Pi ${published.version} + candidate CLI`);
  runPiFixtures(installPi(oldPi, publishedDir), checkoutDebug, "numbered");

  const latest = await metadata(`https://api.github.com/repos/${repo}/releases/latest`,
    process.env.GH_TOKEN ? { Authorization: `Bearer ${process.env.GH_TOKEN}` } : undefined);
  const tag = latest.tag_name;
  assert.ok(typeof tag === "string" && tag.startsWith("v") && stable.test(tag.slice(1)), "Expected a stable published CLI tag.");
  const candidate = installPi(resolve("dist", stagedNames(readRelease().version).pi), candidateDir);
  const target = join(scratch, "target");
  for (const version of new Set([floor, tag.slice(1)])) {
    const source = join(scratch, `cli-${version}`);
    const history = join(scratch, `cli-${version}.tar`);
    mkdirSync(source);
    execFileSync("git", ["archive", "--format=tar", "--output", history, `refs/tags/v${version}`]);
    command("tar", ["-xf", history, "-C", source]);
    // Compile the historical source with the same debug-only fixture hooks, not a production binary.
    command("cargo", ["build", "--locked", "--manifest-path", join(source, "Cargo.toml"), "--target-dir", target]);
    console.log(`Candidate Pi + published CLI ${version} (debug behavioral check)`);
    runPiFixtures(candidate, join(target, "debug", "agent-pr-alerts"),
      compareVersions(version, minimumCommitWatchCli) < 0 ? "older-cli" : "historical");
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
