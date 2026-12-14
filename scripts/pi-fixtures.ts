import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, symlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { command } from "./command.ts";
import { piPackage } from "./release.ts";

export function installPi(tarball: string, scratch: string) {
  assert.ok(isAbsolute(tarball));
  // Match Pi's install: the package does not install its host peers.
  command("npm", ["install", "--offline", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund", tarball], scratch);
  return realpathSync(join(scratch, "node_modules", piPackage));
}

export function runPiFixtures(installed: string, cli: string, coverage: "all" | "historical" | "numbered" | "older-cli") {
  const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  const entry = resolve(installed, manifest.pi.extensions[0]);
  assert.ok(entry.startsWith(installed + "/"), "Packaged Pi entry must be inside the package.");
  // This direct Node harness (unlike the real Pi loader) needs the host's typebox on the resolution path.
  const peers = resolve(installed, "../../typebox");
  try {
    symlinkSync(realpathSync("node_modules/typebox"), peers);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const patterns = coverage === "all" || coverage === "historical" ? [] : [`--test-name-pattern=${coverage === "older-cli"
    ? "Pi can register, read, and acknowledge a numbered watch|Pi explains an older CLI"
    : "Pi can register, read, and acknowledge a numbered watch"}`];
  // The full suite runs serially and can exceed 90 seconds even when all per-test deadlines pass.
  execFileSync(process.execPath, ["--test", ...patterns, "test/pi.test.ts"], {
    stdio: "inherit", timeout: patterns.length ? 90_000 : 180_000,
    env: {
      ...process.env,
      AGENT_PR_ALERTS_PI_ENTRY: entry,
      AGENT_PR_ALERTS_TEST_BIN: cli,
      AGENT_PR_ALERTS_TEST_OLDER_CLI: coverage === "older-cli" ? "1" : "",
      AGENT_PR_ALERTS_TEST_HISTORICAL_CLI: coverage === "historical" ? "1" : "",
    },
  });
}
