#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Compile and stage the Pi extension, portable skill, and changelog"
//[MISE] depends=["setup"]

import { cpSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { command } from "../../../scripts/command.ts";

const root = resolve(import.meta.dirname, "../../..");
const out = resolve(root, "packages/pi/dist");
rmSync(out, { recursive: true, force: true });
command("npm", ["exec", "--offline", "--", "tsc", "-p", "tsconfig.pack.json", "--outDir", out], root);
cpSync(resolve(root, "skills"), resolve(out, "skills"), { recursive: true });
cpSync(resolve(root, "packages/pi/CHANGELOG.md"), resolve(out, "CHANGELOG.md"));
