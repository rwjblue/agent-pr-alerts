#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Promote Unreleased and bump the CLI and Pi package versions"
//[MISE] depends=["setup"]
//[USAGE] arg "<version>" help="Next stable release version (X.Y.Z)"

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { parseChangelog, promote } from "../../../scripts/changelog.ts";
import { command } from "../../../scripts/command.ts";

const version = process.env.usage_version;
assert.ok(version, "Usage: mise run release:prepare X.Y.Z");
const changelog = readFileSync("CHANGELOG.md", "utf8");
const next = promote(changelog, version);
const previous = parseChangelog(changelog).entries[1]?.version;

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
assert.equal(pi.version, previous, "The Pi package must match the latest changelog release.");

command("npm", ["version", version, "--workspace", "packages/pi", "--no-git-tag-version", "--ignore-scripts"]);
writeFileSync("Cargo.toml", cargo);
writeFileSync("Cargo.lock", cargoLock);
writeFileSync("CHANGELOG.md", next);
