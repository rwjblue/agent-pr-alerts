#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Verify GitHub build provenance and publish the tagged archives"

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareVersions, stable } from "../../../scripts/changelog.ts";
import { command } from "../../../scripts/command.ts";
import { missingAssets, readRelease, sha256, stagedNames, verifyDigest } from "../../../scripts/release.ts";

const { version } = readRelease();
const tag = `v${version}`;
const repo = process.env.GITHUB_REPOSITORY;
assert.ok(repo && process.env.GITHUB_REF === `refs/tags/${tag}` && process.env.GITHUB_REF_PROTECTED === "true",
  "Run this task from the protected GitHub release tag.");
const { linux, macos, pi } = stagedNames(version);
const assets = [[linux, process.env.LINUX_SHA256], [macos, process.env.MACOS_SHA256], [pi, process.env.PI_SHA256]] as const;
verifyDigest("dist", "release-notes.md", process.env.NOTES_SHA256);
const files = new Map<string, string>();
for (const [name, digest] of assets) {
  verifyDigest("dist", name, digest);
  command("gh", ["attestation", "verify", join("dist", name), "--repo", repo]);
  files.set(name, digest!);
}
const sums = [...files].sort(([a], [b]) => a.localeCompare(b)).map(([name, digest]) => `${digest}  ${name}\n`).join("");
writeFileSync("dist/SHA256SUMS", sums);
files.set("SHA256SUMS", sha256("dist/SHA256SUMS"));

type HostedRelease = { tag_name: string; draft: boolean; prerelease: boolean; assets: { name: string; digest?: string }[] };
const read = (...args: string[]) => execFileSync("gh", ["api", ...args], { encoding: "utf8" });
const existing = (): HostedRelease | undefined =>
  (JSON.parse(read(`repos/${repo}/releases?per_page=100`, "--paginate", "--slurp")) as HostedRelease[][])
    .flat().find(release => release.tag_name === tag);

let release = existing();
if (release && !release.draft) {
  assert.equal(missingAssets(release.assets, files).length, 0, "Existing public release is incomplete; refusing to modify it.");
  console.log(`${tag} is already public and matches the checked assets`);
} else {
  // This repository already has a native release. Fail closed if GitHub can't tell us which is latest.
  const latest = JSON.parse(read(`repos/${repo}/releases/latest`)) as HostedRelease;
  assert.ok(stable.test(latest.tag_name.slice(1)) && latest.tag_name.startsWith("v") &&
    compareVersions(version, latest.tag_name.slice(1)) > 0, `Refusing to replace native latest ${latest.tag_name} with ${tag}.`);
  if (!release) {
    command("gh", ["release", "create", tag, "--repo", repo, "--verify-tag", "--draft",
      "--title", tag, "--notes-file", "dist/release-notes.md"]);
    release = existing();
  }
  assert.ok(release?.draft && !release.prerelease, `Expected a stable draft for ${tag}.`);
  const missing = missingAssets(release.assets, files);
  if (missing.length) command("gh", ["release", "upload", tag, ...missing.map(name => join("dist", name)), "--repo", repo]);
  release = existing();
  assert.ok(release?.draft && missingAssets(release.assets, files).length === 0, "Draft assets do not match the checked release.");
  command("gh", ["release", "edit", tag, "--repo", repo, "--draft=false", "--latest"]);
}
