#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Build and smoke-test a native release archive"
//[MISE] depends=["setup"]

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { command } from "../../../scripts/command.ts";
import { nativeBinary, nativePlatform, packNativeArchive } from "../../../scripts/native-archive.ts";
import { verifySkill } from "../../../scripts/verify-skill.ts";

const platform = nativePlatform();
command("cargo", ["build", "--locked", "--release"]);
const target = resolve(process.env.CARGO_TARGET_DIR || "target", "release");
const version = execFileSync(join(target, nativeBinary), ["--version"], { encoding: "utf8" }).trim().split(" ").at(-1);
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a stable CLI version");
if (process.env.GITHUB_REF_TYPE === "tag" && process.env.GITHUB_REF_NAME !== `v${version}`) {
  throw new Error("Release ref does not match the CLI version");
}
mkdirSync("dist", { recursive: true });
const archive = resolve(`dist/${nativeBinary}-v${version}-${platform}.tar.gz`);
packNativeArchive(join(target, nativeBinary), archive);
const scratch = mkdtempSync(join(tmpdir(), "agent-pr-alerts-stage-"));
try {
  command("tar", ["-xzf", archive, "-C", scratch]);
  const binary = join(scratch, nativeBinary);
  command(binary, ["--version"]);
  command(binary, ["watch", "add", "--help"]);
  verifySkill((...args) => execFileSync(binary, args, { cwd: scratch, encoding: "utf8" }), join(scratch, "skills"));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
