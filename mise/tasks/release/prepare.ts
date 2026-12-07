#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Promote Unreleased and bump the CLI and Pi package versions"
//[MISE] depends=["setup"]
//[USAGE] arg "<version>" help="Next stable release version (X.Y.Z)"
//[USAGE] flag "--publish <package>" help="Also publish pi to npm (default: none)"

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { parseChangelog, promote } from "../../../scripts/changelog.ts";
import { command } from "../../../scripts/command.ts";
import { checkPiNotes, parseRelease, piChangelog, readRelease, releaseRecord, verifyManifest } from "../../../scripts/release.ts";

const version = process.env.usage_version;
assert.ok(version, "Usage: mise run release:prepare X.Y.Z [--publish pi]");
const release = parseRelease({ version, publish: process.env.usage_publish === undefined ? [] : [process.env.usage_publish] });
const prior = readRelease();
const changelog = readFileSync("CHANGELOG.md", "utf8");
const previous = parseChangelog(changelog).entries[1]?.version;
assert.equal(previous, prior.version, "The release record must match the latest GitHub changelog entry.");
const next = promote(changelog, version);
const piNotes = readFileSync(piChangelog, "utf8");
checkPiNotes(piNotes, prior.version);
const nextPi = parseChangelog(piNotes).entries[0].notes ? promote(piNotes, version) : piNotes;

function bumpNativeVersion(file: string, packageVersion: RegExp) {
  const source = readFileSync(file, "utf8");
  const match = source.match(packageVersion);
  assert.ok(match && match[2] === previous, `${file} must match the latest changelog release (${previous}).`);
  return source.replace(packageVersion, (_line, prefix: string) => `${prefix}${version}"`);
}

// Bump only the workspace crate, leaving locked dependencies unchanged.
const cargo = bumpNativeVersion("Cargo.toml", /^(\[package\]\nname = "agent-pr-alerts"\nversion = ")([^"\n]+)"$/m);
const cargoLock = bumpNativeVersion("Cargo.lock", /^(\[\[package\]\]\nname = "agent-pr-alerts"\nversion = ")([^"\n]+)"$/m);
const pi = JSON.parse(readFileSync("packages/pi/package.json", "utf8"));
verifyManifest(prior, pi);

command("npm", ["version", version, "--workspace", "packages/pi", "--no-git-tag-version", "--ignore-scripts"]);
writeFileSync("Cargo.toml", cargo);
writeFileSync("Cargo.lock", cargoLock);
writeFileSync("CHANGELOG.md", next);
writeFileSync(piChangelog, nextPi);
writeFileSync(releaseRecord, JSON.stringify(release, null, 2) + "\n");
