import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";

// Pass through the real CLI reply. Only the Pi maintenance test uses this
// trace to distinguish the refresh that saw updating from the next refresh.
const [, , bin, log, ...args] = process.argv;
const snapshot = args[0] === "events" && args[1] === "snapshot";
const record = row => appendFileSync(log, JSON.stringify({ args, ...row }) + "\n");
if (snapshot) record({ type: "start" });
const child = execFile(bin, args, { timeout: 6_000 }, (error, stdout, stderr) => {
  if (snapshot && !error) record({ type: "reply", stdout });
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = error ? (typeof error.code === "number" ? error.code : 1) : 0;
});
process.on("SIGTERM", () => child.kill());
