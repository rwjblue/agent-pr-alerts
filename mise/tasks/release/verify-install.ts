#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Verify installation from the published release in a disposable mise profile"

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifySkill } from "../../../scripts/verify-skill.ts";

const tag = process.env.GITHUB_REF_NAME;
const repo = process.env.GITHUB_REPOSITORY;
if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag) || !repo) {
  throw new Error("Set GITHUB_REF_NAME to a published tag and GITHUB_REPOSITORY to owner/repo");
}
const tool = `github:${repo}`;
const scratch = mkdtempSync(join(tmpdir(), "agent-pr-alerts-install-"));
const env = {
  ...process.env,
  MISE_CONFIG_DIR: join(scratch, "config"),
  MISE_DATA_DIR: join(scratch, "data"),
  MISE_CACHE_DIR: join(scratch, "cache"),
  MISE_STATE_DIR: join(scratch, "state"),
  MISE_GLOBAL_CONFIG_FILE: join(scratch, "config", "config.toml"),
  MISE_MINIMUM_RELEASE_AGE: "0s",
  AGENT_PR_ALERTS_STATE_DIR: join(scratch, "alerts"),
};
try {
  const invoke = (...args: string[]) => execFileSync("mise", args, { cwd: scratch, env, encoding: "utf8" });
  for (const request of [tag.slice(1), "latest"]) {
    invoke("use", "-g", `${tool}@${request}`);
    const version = invoke("exec", "--", "agent-pr-alerts", "--version").trim();
    if (version !== `agent-pr-alerts ${tag.slice(1)}`) throw new Error(`Unexpected binary for ${request}: ${version}`);
    console.log(`${request}: ${version}`);
  }
  verifySkill((...args) => invoke("exec", "--", "agent-pr-alerts", ...args), join(scratch, "skills"));
  console.log(invoke("exec", "--", "agent-pr-alerts", "doctor"));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
