#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Publish the verified Pi archive to npm from a protected release tag"

// This job only handles an already packed artifact. Do not install build dependencies with OIDC access.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { compareVersions } from "../../../scripts/changelog.ts";
import { command } from "../../../scripts/command.ts";
import { piPackage as name, readRelease, stagedNames, verifyDigest, verifyManifest } from "../../../scripts/release.ts";

const release = readRelease();
const tag = process.env.GITHUB_REF_NAME;
if (process.env.GITHUB_ACTIONS !== "true" || process.env.GITHUB_REF_PROTECTED !== "true" ||
    !tag || !/^v\d+\.\d+\.\d+$/.test(tag) || process.env.GITHUB_REF !== `refs/tags/${tag}`) {
  throw new Error("npm publishing requires a protected version tag in GitHub Actions");
}

const { version } = release;
assert.equal(tag, `v${version}`, "npm tag must match the release record.");
assert.ok(release.publish.includes("pi"), "Pi was not selected for npm publication.");
const asset = stagedNames(version).pi;
verifyDigest("dist", asset, process.env.PI_SHA256);
// Without an absolute path or ./, npm reads dist/file.tgz as GitHub shorthand.
const tarball = resolve("dist", asset);
verifyManifest(release, JSON.parse(execFileSync("tar", ["-xOzf", tarball, "package/package.json"], { encoding: "utf8" })));
const registry = "https://registry.npmjs.org";
const integrity = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;

async function checkPublished(): Promise<boolean> {
  const response = await fetch(`${registry}/${encodeURIComponent(name)}/${version}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status} for ${name}@${version}`);
  const manifest = await response.json();
  if (manifest.name !== name || manifest.version !== version || manifest.dist?.integrity !== integrity) {
    throw new Error(`Published ${name}@${version} does not match the checked tarball`);
  }
  return true;
}

if (await checkPublished()) {
  console.log(`${name}@${version} is already public and matches the tarball`);
} else {
  const latest = await fetch(`${registry}/${encodeURIComponent(name)}/latest`, { signal: AbortSignal.timeout(15_000) });
  assert.ok(latest.ok, `Could not verify npm latest (HTTP ${latest.status}).`);
  const { version: previous } = await latest.json();
  assert.ok(compareVersions(version, previous) > 0, `Refusing to replace npm latest ${previous} with ${version}.`);
  command("npm", ["publish", tarball, "--ignore-scripts", "--registry", registry, "--access", "public", "--provenance", "--tag", "latest"]);
  // npm can accept the upload before making the version publicly visible.
  for (let attempt = 0; attempt < 36; attempt++) {
    if (await checkPublished()) {
      console.log(`${name}@${version} is public and matches the tarball`);
      process.exit(0);
    }
    await setTimeout(5_000);
  }
  throw new Error(`Could not verify ${name}@${version} on npm yet; check the registry before retrying`);
}
