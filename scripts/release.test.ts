import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promote } from "./changelog.ts";
import { missingAssets, parseRelease, piChangelog, piPackage, renderReleaseNotes, sha256, stagedNames, verifyDigest, verifyManifest } from "./release.ts";

const version = "0.1.3";
const fixture = (note?: string) => `# Changelog

## [Unreleased]
${note ? `\n### Added\n\n- ${note} ([#2](https://github.com/example/pi/pull/2))\n` : ""}
## [0.1.2] - 2026-12-06

### Added

- Previous notes. ([#1](https://github.com/example/pi/pull/1))

[unreleased]: https://github.com/example/pi/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/example/pi/tree/v0.1.2
`;
const pi = fixture("Pi change.");
const preparedRoot = promote(fixture("CLI change."), version);
const preparedPi = promote(pi, version);

test("the same complete GitHub bundle is required with or without npm", () => {
  const plain = renderReleaseNotes(parseRelease({ version, publish: [] }), preparedRoot, preparedPi);
  const selected = renderReleaseNotes(parseRelease({ version, publish: ["pi"] }), preparedRoot, preparedPi);
  for (const text of [plain, selected]) {
    for (const name of Object.values(stagedNames(version))) assert.ok(text.includes(name));
    assert.match(text, /## Pi package\n\n### Added\n\n- Pi change\./);
    assert.doesNotMatch(text, /Previous notes/);
  }
  assert.match(plain, /No external publication is selected/);
  assert.match(selected, /selected for npm publication after native install verification/);
  assert.throws(() => renderReleaseNotes({ version, publish: [] }, preparedRoot, pi), /Pi Unreleased notes/);
  assert.doesNotMatch(renderReleaseNotes({ version, publish: [] }, preparedRoot, fixture()), /## Pi package/);
});

test("rejects unknown, duplicate and mismatched publish selections or packages", () => {
  for (const publish of [["cli"], ["pi", "pi"], "pi", null]) {
    assert.throws(() => parseRelease({ version, publish }), /External publish targets/);
  }
  assert.throws(() => parseRelease({ version, publish: [], target: "npm" }), /Unknown release record fields/);
  assert.throws(() => parseRelease({ version: "0.01.3", publish: [] }), /stable release version/);
  assert.throws(() => verifyManifest({ version, publish: ["pi"] }, { name: piPackage, version: "0.1.2" }), /must match/);
  assert.throws(() => verifyManifest({ version, publish: ["pi"] }, { name: "not-pi", version }), /name/);
});

test("resume only from exact checked assets; never replace a mismatch", t => {
  const scratch = mkdtempSync(join(tmpdir(), "apa-digests-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const { linux, pi } = stagedNames(version);
  const staged = join(scratch, linux);
  writeFileSync(staged, "original checked bytes");
  const digest = sha256(staged);
  const expected = new Map([[linux, digest], [pi, "other-digest"]]);
  assert.doesNotThrow(() => verifyDigest(scratch, linux, digest));
  assert.deepEqual(missingAssets([{ name: linux, digest: `sha256:${digest}` }], expected), [pi]);
  assert.throws(() => missingAssets([{ name: linux, digest: null }], expected), /does not match/);
  assert.throws(() => missingAssets([{ name: "surprise.tgz", digest: `sha256:${digest}` }], expected), /does not match/);
  writeFileSync(staged, "different bytes");
  assert.throws(() => verifyDigest(scratch, linux, digest), /does not match/);
  assert.throws(() => verifyDigest(scratch, linux, undefined), /Missing or invalid/);
});

test("release preflight routes protected tag creations in a disposable repo", t => {
  const scratch = mkdtempSync(join(tmpdir(), "apa-release-ref-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: scratch, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  for (const path of ["scripts", "packages/pi", "bin"]) mkdirSync(join(scratch, path), { recursive: true });
  for (const path of ["scripts/check-release.sh", "scripts/changelog.ts", "scripts/release.ts"]) {
    copyFileSync(resolve(path), join(scratch, path));
  }
  const put = (path: string, text: string) => writeFileSync(join(scratch, path), text);
  put("CHANGELOG.md", preparedRoot);
  put(piChangelog, preparedPi);
  put("packages/pi/package.json", JSON.stringify({ name: piPackage, version }));
  const metadata = JSON.stringify({ packages: [{ name: "agent-pr-alerts", version }] });
  writeFileSync(join(scratch, "bin/cargo"), `#!/bin/sh\nprintf '%s\n' '${metadata}'\n`, { mode: 0o755 });
  git("init", "-q");
  git("config", "user.name", "Release fixture");
  git("config", "user.email", "fixture@example.com");
  git("add", ".");
  git("commit", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  const ref = `refs/tags/v${version}`, event = { ref, created: true, deleted: false, forced: false };
  const env = { ...process.env, PATH: [join(scratch, "bin"), dirname(process.execPath), process.env.PATH].join(":"),
    GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: join(scratch, "event.json"),
    GITHUB_REF: ref, GITHUB_REF_TYPE: "tag", GITHUB_REF_PROTECTED: "true" };
  const run = (cmd: string, args: string[], overrides: NodeJS.ProcessEnv = {}) =>
    spawnSync(cmd, args, { cwd: scratch, encoding: "utf8", env: { ...env, GITHUB_SHA: git("rev-parse", "HEAD"), ...overrides } });
  const preflight = (overrides?: NodeJS.ProcessEnv) => run("bash", ["scripts/check-release.sh"], overrides);
  for (const publish of [[], ["pi"]]) {
    put("release.json", JSON.stringify({ version, publish }));
    git("add", "release.json");
    git("commit", "-qm", "Prepare");
    git("tag", "-f", "-a", `v${version}`, "-m", "Release fixture");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    put("event.json", JSON.stringify(event));
    const result = preflight();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Downloads/);
    assert.equal(run("node", ["scripts/release.ts", "publish-pi"]).stdout, String(publish.length === 1));
  }
  for (const overrides of [{ GITHUB_REF_PROTECTED: "false" }, { GITHUB_REF: "refs/tags/pi-v0.1.3" }, { GITHUB_SHA: base }]) {
    assert.notEqual(preflight(overrides).status, 0);
  }
  for (const mutation of [{ created: false }, { deleted: true }, { forced: true }]) {
    put("event.json", JSON.stringify({ ...event, ...mutation }));
    assert.notEqual(preflight().status, 0);
  }
  put("event.json", JSON.stringify(event));
  git("update-ref", "refs/remotes/origin/main", base);
  assert.match(preflight().stderr, /tagged commit from main/);
});
