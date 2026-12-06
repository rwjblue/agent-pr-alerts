#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Check Rust formatting/lints and TypeScript types"
//[MISE] depends=["setup"]

import { command } from "../../scripts/command.ts";

command("cargo", ["fmt", "--all", "--", "--check"]);
command("cargo", ["clippy", "--locked", "--all-targets", "--", "-D", "warnings"]);
command("npm", ["run", "typecheck"]);
