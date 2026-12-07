#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Publish the verified Pi archive to npm from a protected release tag"

// This job only handles an already packed artifact. Do not install build dependencies with OIDC access.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { command } from "../../../scripts/command.ts";

const name = "@rwjblue/pi-agent-pr-alerts";
const tag = process.env.GITHUB_REF_NAME;
if (process.env.GITHUB_ACTIONS !== "true" || process.env.GITHUB_REF_PROTECTED !== "true" ||
    !tag || !/^v\d+\.\d+\.\d+$/.test(tag) || process.env.GITHUB_REF !== `refs/tags/${tag}`) {
  throw new Error("npm publishing requires a protected version tag in GitHub Actions");
}

const version = tag.slice(1);
// Without an absolute path or ./, npm reads dist/file.tgz as GitHub shorthand.
const tarball = resolve("dist", `rwjblue-pi-agent-pr-alerts-${version}.tgz`);
const registry = "https://registry.npmjs.org";
const integrity = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;

async function checkPublished(): Promise<boolean> {
  const response = await fetch(`${registry}/${encodeURIComponent(name)}/${version}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status} for ${name}@${version}`);
  const manifest = await response.json();
  if (manifest.name !== name || manifest.version !== version || manifest.dist?.integrity !== integrity) {
    throw new Error(`Published ${name}@${version} does not match the checked tarball`);
  }
  return true;
}

if (await checkPublished()) {
  console.log(`${name}@${version} is already public and matches the tarball`);
} else {
  command("npm", ["publish", tarball, "--ignore-scripts", "--registry", registry, "--access", "public", "--provenance"]);
  // npm can accept the upload before making the version publicly visible.
  for (let attempt = 0; attempt < 36; attempt++) {
    if (await checkPublished()) {
      console.log(`${name}@${version} is public and matches the tarball`);
      process.exit(0);
    }
    await setTimeout(5_000);
  }
  throw new Error(`Could not verify ${name}@${version} on npm yet; check the registry before retrying`);
}
