#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Verify GitHub build provenance and publish the tagged archives"
//[MISE] depends=["setup"]

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { command } from "../../../scripts/command.ts";

const tag = process.env.GITHUB_REF_NAME;
const repo = process.env.GITHUB_REPOSITORY;
if (process.env.GITHUB_REF_TYPE !== "tag" || !tag || !/^v\d+\.\d+\.\d+$/.test(tag) || !repo) {
  throw new Error("Run this task from the tagged GitHub release workflow");
}
const prefix = `agent-pr-alerts-${tag}-`;
const binNames = [`${prefix}linux-x64.tar.gz`, `${prefix}macos-arm64.tar.gz`];
const piName = `rwjblue-pi-agent-pr-alerts-${tag.slice(1)}.tgz`;
const names = [...binNames, piName].sort();
const files = readdirSync("dist");
if (!names.every(name => files.includes(name))) throw new Error("Missing an expected release archive");
const sums = names.map(name => {
  const path = join("dist", name);
  command("gh", ["attestation", "verify", path, "--repo", repo]);
  return `${createHash("sha256").update(readFileSync(path)).digest("hex")}  ${name}`;
});
writeFileSync("dist/SHA256SUMS", sums.join("\n") + "\n");
command("gh", ["release", "create", tag, ...names.map(name => join("dist",name)), "dist/SHA256SUMS",
  "--repo", repo, "--verify-tag", "--title", tag, "--notes-file", "dist/release-notes.md"]);
