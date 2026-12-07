import assert from "node:assert/strict";
import { test } from "node:test";
import { checkChangelog, promote, releaseNotes } from "./changelog.ts";

const firstPr = "[#12](https://github.com/example/pi/pull/12)";
const secondPr = "[#34](https://github.com/example/pi/pull/34)";

const fixture = `# Changelog

## [Unreleased]

### Added

- See pending approvals directly in the board. (${firstPr})

### Fixed

- Reopen the saved worker without starting a new turn.
  If a worker is already open, close the duplicate window first. (${secondPr})

## [0.1.0] - 2026-12-06

### Added

- First release. ([#1](https://github.com/example/pi/pull/1))

[unreleased]: https://github.com/example/pi/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/example/pi/tree/v0.1.0
`;

test("promotes curated notes and updates compare links without rewriting history", () => {
  const changelog = promote(fixture, "0.2.0", "2026-12-07");
  assert.match(changelog, /## \[Unreleased\]\n\n## \[0\.2\.0\] - 2026-12-07/);
  assert.match(changelog, /\[unreleased\]: https:\/\/github\.com\/example\/pi\/compare\/v0\.2\.0\.\.\.HEAD/);
  assert.match(changelog, /\[0\.2\.0\]: https:\/\/github\.com\/example\/pi\/compare\/v0\.1\.0\.\.\.v0\.2\.0/);
  assert.match(changelog, /## \[0\.1\.0\] - 2026-12-06\n\n### Added\n\n- First release\./);
  const notes = releaseNotes(changelog, "0.2.0");
  assert.match(notes, /^### Added\n\n- See pending approvals directly in the board\./);
  assert.match(notes, /### Fixed/);
  assert.ok(notes.includes(firstPr));
  assert.ok(notes.includes(secondPr));
  assert.ok(notes.includes("[Compare changes][0.2.0]"));
  assert.doesNotMatch(notes, /First release\./);
  assert.throws(() => releaseNotes(changelog, "0.1.0"), /latest dated changelog entry/);
});

test("requires a PR link on each bullet, including wrapped bullets", () => {
  assert.doesNotThrow(() => checkChangelog(fixture));
  const promoted = promote(fixture, "0.2.0");
  assert.doesNotThrow(() => checkChangelog(promoted)); // Empty Unreleased.
  assert.throws(() => checkChangelog(fixture.replace(secondPr, "#34")), /link to its GitHub PR/);
  assert.throws(() => promote(fixture.replace(secondPr, ""), "0.2.0"), /link to its GitHub PR/);
  assert.throws(() => releaseNotes(promoted.replace("/pull/34", "/issues/34"), "0.2.0"), /link to its GitHub PR/);
});

test("requires new stable versions and user-facing notes", () => {
  assert.throws(() => promote(fixture, "0.1.0"), /greater/);
  assert.throws(() => promote(fixture, "0.0.9"), /greater/);
  assert.throws(() => promote(fixture, "0.2.0-beta.1"), /stable version/);
  assert.throws(() => promote(fixture.replace("### Added", "### Breaking"), "0.2.0"), /Unsupported/);
  assert.throws(() => promote(fixture.replace(/### Added[\s\S]+?(?=## \[0\.1\.0\])/, ""), "0.2.0"), /user-facing notes/);
});
