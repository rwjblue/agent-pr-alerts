#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Stage three disposable native archives for upgrade acceptance"
//[MISE] depends=["setup"]

import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { command } from "../../../scripts/command.ts";
import { nativeBinary, nativePlatform, packNativeArchive } from "../../../scripts/native-archive.ts";

const [output, ...extra] = process.argv.slice(2);
assert(output && !extra.length, "Usage: mise run release:stage-upgrade-fixtures <empty-output-dir>");
assert.notEqual(process.env.GITHUB_REF_TYPE, "tag", "Never stage fixture archives in a tag build");
console.log(`Staging managed upgrade fixture archives on ${nativePlatform()}`);
const destination = resolve(output);
mkdirSync(destination, { recursive: true });
assert.equal(readdirSync(destination).length, 0, "Output directory must be empty");

const scratch = mkdtempSync(join(tmpdir(), "apa-native-build-"));
try {
  const source = join(scratch, "source");
  for (const path of ["Cargo.toml", "Cargo.lock", "src", "migrations", "docs/agent-guide.md", "skills"]) {
    const dest = join(source, path);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(path, dest, { recursive: true });
  }
  const manifest = readFileSync(join(source, "Cargo.toml"), "utf8");
  const lock = readFileSync(join(source, "Cargo.lock"), "utf8");
  const registryPath = join(source, "src/store/migrations.rs");
  const registry = readFileSync(registryPath, "utf8");
  const baseline = '    Step::sql(include_str!("../../migrations/0002_managed_baseline.sql")),\n];';
  const target = join(scratch, "target");

  for (const [label, version] of [["a", "0.0.101"], ["b", "0.0.102"], ["c", "0.0.103"]]) {
    writeFileSync(join(source, "Cargo.toml"), replaceOnce(manifest,
      /(?<=^\[package\]\nname = "agent-pr-alerts"\n)version = "[^"]+"$/m, `version = "${version}"`));
    writeFileSync(join(source, "Cargo.lock"), replaceOnce(lock,
      /(?<=^\[\[package\]\]\nname = "agent-pr-alerts"\n)version = "[^"]+"$/m, `version = "${version}"`));
    if (label === "c") {
      const file = "0003_acceptance.sql";
      assert.equal(registry.split(baseline).length, 2, "Expected a schema-2 baseline; update the fixture for the new schema");
      copyFileSync(join("test/fixtures/packaged-upgrade", file), join(source, "migrations", file));
      writeFileSync(registryPath, registry.replace(baseline,
        baseline.slice(0, -2) + `    Step::sql(include_str!("../../migrations/${file}")),\n];`));
    }
    command("cargo", ["build", "--locked", "--release", "--target-dir", target], source);
    packNativeArchive(join(target, "release", nativeBinary), join(destination, `${label}.tar.gz`));
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

function replaceOnce(text: string, match: RegExp, replacement: string) {
  const matches = [...text.matchAll(new RegExp(match.source, "gm"))];
  assert.equal(matches.length, 1, "Expected exactly one root package version");
  return text.replace(match, replacement);
}
