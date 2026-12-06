#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Install locked JavaScript development dependencies"
//[MISE] sources=["package.json", "package-lock.json", "packages/pi/package.json"]
//[MISE] outputs=["node_modules/.package-lock.json"]

import { command } from "../../scripts/command.ts";

command("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
