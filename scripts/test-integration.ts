import { globSync } from "node:fs";
import { command } from "./command.ts";

const piSuite = "test/pi.test.ts";
const otherSuites = globSync("test/*.test.ts", { exclude: [piSuite] }).sort();
const args = ["--test", ...process.argv.slice(2)];
// Keep the Pi fixture daemons and subprocesses from competing with the CLI fixtures on CI runners.
command(process.execPath, [...args, ...otherSuites]);
command(process.execPath, [...args, piSuite]);
