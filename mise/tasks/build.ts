#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Build the standalone Rust CLI"
//[MISE] depends=["setup"]
//[USAGE] flag "--release" help="Build an optimized binary"

import { command } from "../../scripts/command.ts";

command("cargo", ["build", "--locked", ...(process.env.usage_release === "true" ? ["--release"] : [])]);
