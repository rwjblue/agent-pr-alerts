#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Run Rust tests and local CLI/Pi integration fixtures"
//[MISE] depends=["build"]

import { command } from "../../scripts/command.ts";

command("cargo", ["test", "--locked"]);
command("npm", ["test"]);
