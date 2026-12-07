import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkChangelog, compareVersions, parseChangelog, releaseNotes, stable } from "./changelog.ts";

export const piPackage = "@rwjblue/pi-agent-pr-alerts";
export const piChangelog = "packages/pi/CHANGELOG.md";
export const releaseRecord = "release.json";

export type Release = { version: string; publish: "pi"[] };

export function parseRelease(value: unknown): Release {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Expected a release record.");
  const { version, publish } = value as Record<string, unknown>;
  assert.deepEqual(Object.keys(value).sort(), ["publish", "version"], "Unknown release record fields.");
  assert.ok(typeof version === "string" && stable.test(version), "Expected a stable release version.");
  assert.ok(Array.isArray(publish) && (publish.length === 0 || (publish.length === 1 && publish[0] === "pi")),
    "External publish targets must be empty or contain only pi once.");
  return { version, publish };
}

export function readRelease(): Release {
  return parseRelease(JSON.parse(readFileSync(releaseRecord, "utf8")));
}

export function verifyManifest(release: Release, pkg: { name?: string; version?: string }) {
  assert.equal(pkg.name, piPackage, "Unexpected Pi package name.");
  assert.equal(pkg.version, release.version, "Pi package must match the release record.");
}

export function stagedNames(version: string) {
  assert.match(version, stable);
  return {
    linux: `agent-pr-alerts-v${version}-linux-x64.tar.gz`,
    macos: `agent-pr-alerts-v${version}-macos-arm64.tar.gz`,
    pi: `rwjblue-pi-agent-pr-alerts-${version}.tgz`,
  };
}

export function sha256(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function verifyDigest(dir: string, name: string, digest: string | undefined) {
  assert.ok(digest && /^[a-f0-9]{64}$/.test(digest), `Missing or invalid checked digest for ${name}.`);
  assert.equal(sha256(join(dir, name)), digest, `Checked artifact does not match: ${name}.`);
}

export function checkPiNotes(changelog: string, version: string, tagged = false) {
  checkChangelog(changelog);
  const { entries } = parseChangelog(changelog);
  assert.ok(entries[1] && compareVersions(entries[1].version, version) <= 0,
    "Pi changelog cannot describe a future version.");
  if (tagged) assert.ok(!entries[0].notes, "Promote the Pi Unreleased notes before tagging.");
}

export function renderReleaseNotes(release: Release, root: string, pi: string) {
  checkPiNotes(pi, release.version, true);
  assert.ok(!parseChangelog(root).entries[0].notes, "Promote the GitHub Unreleased notes before tagging.");
  const notes = releaseNotes(root, release.version);
  const piEntry = parseChangelog(pi).entries[1];
  const piNotes = piEntry.version === release.version ? `\n\n## Pi package\n\n${piEntry.notes}` : "";
  const publish = release.publish.includes("pi")
    ? "The Pi package is selected for npm publication after native install verification."
    : "No external publication is selected. This Pi tarball is available here, not on npm for this version.";
  const assets = Object.values(stagedNames(release.version)).map(name => `- \`${name}\``).join("\n");
  return `${notes}${piNotes}\n\n## Downloads\n\n${assets}\n- \`SHA256SUMS\`\n\n${publish}\n`;
}

export function missingAssets(existing: { name: string; digest?: string | null }[], expected: ReadonlyMap<string, string>) {
  const seen = new Set<string>();
  for (const asset of existing) {
    const digest = expected.get(asset.name);
    assert.ok(digest && asset.digest === `sha256:${digest}` && !seen.has(asset.name),
      `Existing release asset does not match: ${asset.name}.`);
    seen.add(asset.name);
  }
  return [...expected.keys()].filter(name => !seen.has(name));
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const release = readRelease();
  const pkg = JSON.parse(readFileSync("packages/pi/package.json", "utf8"));
  if (command === "guard" && args.length === 1) {
    assert.equal(args[0], release.version, "Release tag must match the release record.");
    verifyManifest(release, pkg);
  } else if (command === "notes" && !args.length) {
    const root = readFileSync("CHANGELOG.md", "utf8");
    const pi = readFileSync(piChangelog, "utf8");
    process.stdout.write(renderReleaseNotes(release, root, pi));
  } else if (command === "check" && !args.length) {
    verifyManifest(release, pkg);
    checkPiNotes(readFileSync(piChangelog, "utf8"), release.version);
  } else if (command === "publish-pi" && !args.length) {
    process.stdout.write(String(release.publish.includes("pi")));
  } else {
    throw new Error("Usage: node scripts/release.ts guard <version>|notes|check|publish-pi");
  }
}
