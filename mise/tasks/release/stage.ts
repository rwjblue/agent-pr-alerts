#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Build and smoke-test a native release archive"
//[MISE] depends=["setup"]

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { command } from "../../../scripts/command.ts";
import { verifySkill } from "../../../scripts/verify-skill.ts";

const platform = process.platform === "darwin" ? "macos" : process.platform;
const arch = process.arch;
if (!((platform === "macos" && arch === "arm64") || (platform === "linux" && arch === "x64"))) {
  throw new Error("Release staging requires macOS arm64 or Linux x64");
}
command("cargo", ["build", "--locked", "--release"]);
const target = resolve(process.env.CARGO_TARGET_DIR || "target", "release");
const version = execFileSync(join(target, "agent-pr-alerts"), ["--version"], { encoding: "utf8" }).trim().split(" ").at(-1);
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a stable CLI version");
if (process.env.GITHUB_REF_TYPE === "tag" && process.env.GITHUB_REF_NAME !== `v${version}`) {
  throw new Error("Release ref does not match the CLI version");
}
mkdirSync("dist", { recursive: true });
const archive = resolve(`dist/agent-pr-alerts-v${version}-${platform}-${arch}.tar.gz`);
command("tar", ["-czf", archive, "-C", target, "agent-pr-alerts"]);
const scratch = mkdtempSync(join(tmpdir(), "agent-pr-alerts-stage-"));
try {
  command("tar", ["-xzf", archive, "-C", scratch]);
  const binary = join(scratch, "agent-pr-alerts");
  command(binary, ["--version"]);
  command(binary, ["watch", "add", "--help"]);
  verifySkill((...args) => execFileSync(binary, args, { cwd: scratch, encoding: "utf8" }), join(scratch, "skills"));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
