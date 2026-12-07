#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Pack the Pi workspace and smoke-test the tarball in Pi"
//[MISE] depends=["setup"]
//[USAGE] flag "--behavior" help="Also run integration tests against the already built debug CLI"

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { command } from "../../../scripts/command.ts";
import { installPi, runPiFixtures } from "../../../scripts/pi-fixtures.ts";
import { piChangelog, stagedNames } from "../../../scripts/release.ts";

const { version } = JSON.parse(readFileSync("packages/pi/package.json", "utf8"));
if (process.env.GITHUB_REF_TYPE === "tag" && process.env.GITHUB_REF_NAME !== `v${version}`) {
  throw new Error("Release ref does not match the Pi package version");
}
const dist = resolve("dist");
const tarball = join(dist, stagedNames(version).pi);
mkdirSync(dist, { recursive: true });
command("npm", ["pack", "--workspace", "packages/pi", "--pack-destination", dist]);

const scratch = mkdtempSync(join(tmpdir(), "agent-pr-alerts-pi-"));
try {
  const installed = installPi(tarball, scratch);
  const { pi } = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  if (readFileSync(join(installed, pi.changelogPath), "utf8") !== readFileSync(piChangelog, "utf8")) {
    throw new Error("Packed Pi changelog does not match the release changelog");
  }
  const output = execFileSync(process.execPath, [
    resolve("node_modules/.bin/pi"),
    "--mode", "rpc", "--no-session", "-e", installed,
  ], {
    cwd: scratch,
    env: { ...process.env, HOME: scratch, PI_CODING_AGENT_DIR: join(scratch, "agent"), PI_OFFLINE: "1" },
    input: '{"type":"get_commands"}\n',
    encoding: "utf8",
    timeout: 30_000,
  });
  const response = output.trim().split("\n").map(line => JSON.parse(line))
    .find(item => item.type === "response" && item.command === "get_commands" && item.success);
  const commands: { name: string; source: string; sourceInfo: { path: string } }[] = response?.data.commands ?? [];
  for (const [name, source] of [["agent-pr-alerts", "extension"], ["skill:agent-pr-alerts", "skill"]]) {
    if (!commands.some(item => item.name === name && item.source === source && item.sourceInfo.path.startsWith(installed + "/"))) {
      throw new Error(`Packed Pi package did not load ${name}: ${output}`);
    }
  }
  console.log("Pi loaded the extension and skill from the installed tarball");
  if (process.env.usage_behavior === "true") {
    runPiFixtures(installed, resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug", "agent-pr-alerts"), "all");
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
