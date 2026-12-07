import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export const stable = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

export function compareVersions(a: string, b: string) {
  assert.match(a, stable);
  assert.match(b, stable);
  const left = a.split(".").map(BigInt), right = b.split(".").map(BigInt);
  const index = left.findIndex((part, i) => part !== right[i]);
  return index < 0 ? 0 : left[index] > right[index] ? 1 : -1;
}
const categories = /^(Added|Changed|Deprecated|Removed|Fixed|Security)$/;

export function parseChangelog(text: string) {
  text = text.replaceAll("\r\n", "\n");
  const footer = text.search(/^\[unreleased\]: /im);
  assert.ok(footer > 0, "Missing the [unreleased] compare link.");
  const body = text.slice(0, footer).trimEnd();
  const links = text.slice(footer).trim();
  const sections = [...body.matchAll(/^## \[(Unreleased|[\d.]+)\](?: - (\d{4}-\d{2}-\d{2})(?: \[YANKED\])?)?$/gm)];
  const first = sections[0];
  assert.ok(first?.[1] === "Unreleased", "Keep [Unreleased] first.");
  assert.ok(sections.slice(1).every(match => match[1] && stable.test(match[1]) && match[2]), "Use stable versions and ISO dates.");
  const entries = sections.map(({ 0: heading, 1: version, index }, i) => {
    assert.ok(version, "Expected a version heading.");
    return { version, notes: body.slice(index + heading.length, sections[i + 1]?.index ?? body.length).trim() };
  });
  assert.equal(new Set(entries.map(({ version }) => version)).size, entries.length, "Duplicate changelog version.");
  return { intro: body.slice(0, first.index), body, links, sections, entries };
}

function checkedNotes(notes: string | undefined) {
  assert.ok(notes && notes.startsWith("### "), "Add user-facing notes under a Keep a Changelog category.");
  for (const [, heading] of notes.matchAll(/^### (.+)$/gm)) {
    assert.ok(heading && categories.test(heading), `Unsupported changelog category: ${heading}`);
  }
  const bullets = notes.match(/^[-*+] \S[^\n]*(?:\n[ \t]+\S[^\n]*)*/gm) ?? [];
  assert.ok(bullets.length, "Add at least one changelog bullet.");
  for (const bullet of bullets) {
    assert.match(bullet, /\[[^\]\n]+\]\(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9][0-9]*\)/,
      "Each changelog bullet needs a full Markdown link to its GitHub PR.");
  }
  return notes;
}

export function checkChangelog(text: string) {
  const { entries } = parseChangelog(text);
  for (const { version, notes } of entries) {
    if (version !== "Unreleased" || notes) checkedNotes(notes);
  }
}

export function promote(text: string, version: string, date = new Date().toISOString().slice(0, 10)) {
  assert.ok(stable.test(version), "Expected a stable version (X.Y.Z).");
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  const { intro, body, links, sections, entries } = parseChangelog(text);
  const previous = entries[1]?.version, previousSection = sections[1];
  assert.ok(previous && previousSection, "Seed the changelog with the previous release.");
  assert.ok(compareVersions(version, previous) > 0, `Release version must be greater than ${previous}.`);
  const notes = checkedNotes(entries[0]?.notes);
  const compare = /^\[unreleased\]: (https:\/\/github\.com\/[^/\s]+\/[^/\s]+)\/compare\/v[^\s]+\.\.\.HEAD$/im;
  const [, repo] = links.match(compare) ?? [];
  assert.ok(repo, "Use a GitHub compare URL for the unreleased link.");
  const refs = links.replace(compare, `[unreleased]: ${repo}/compare/v${version}...HEAD\n[${version}]: ${repo}/compare/v${previous}...v${version}`);
  return `${intro}## [Unreleased]\n\n## [${version}] - ${date}\n\n${notes}\n\n${body.slice(previousSection.index)}\n\n${refs}\n`;
}

export function releaseNotes(text: string, version: string) {
  const { entries, links } = parseChangelog(text);
  assert.equal(entries[1]?.version, version, "The latest dated changelog entry must match the release version.");
  return `${checkedNotes(entries[1]?.notes)}\n\n[Compare changes][${version}]\n\n${links}\n`;
}

if (import.meta.main) {
  const [command, file, version, ...extra] = process.argv.slice(2);
  assert.ok(file && !extra.length && (command === "check" ? !version : (command === "prepare" || command === "notes") && version),
    "Usage: node scripts/changelog.ts check <changelog> or <prepare|notes> <changelog> <version>");
  const text = readFileSync(file, "utf8");
  if (command === "check") {
    checkChangelog(text);
  } else {
    assert.ok(version);
    process.stdout.write(command === "prepare" ? promote(text, version) : releaseNotes(text, version));
  }
}
