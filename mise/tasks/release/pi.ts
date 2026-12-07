#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Stage and pack the Pi extension and portable skill"
//[MISE] depends=["setup"]

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { command } from "../../../scripts/command.ts";

const out = resolve("dist/pi");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
command("npm", ["exec", "--offline", "--", "tsc", "-p", "tsconfig.pack.json", "--outDir", out]);
const { private: _local, ...manifest } = JSON.parse(readFileSync("packages/pi/package.json", "utf8"));
writeFileSync(resolve(out, "package.json"), JSON.stringify({
  ...manifest, files: ["*.js", "skills/", "README.md", "CHANGELOG.md"],
  pi: { extensions: ["./index.js"], skills: ["./skills"] },
}, null, 2) + "\n");
cpSync("skills", resolve(out, "skills"), { recursive: true });
cpSync("README.md", resolve(out, "README.md"));
cpSync("CHANGELOG.md", resolve(out, "CHANGELOG.md"));
command("npm", ["pack", "--ignore-scripts", "--pack-destination", resolve("dist")], out);
