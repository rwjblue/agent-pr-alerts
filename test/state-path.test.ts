import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { cliPath, registerActiveDaemonCleanup, stopDaemonSync } from "./github-fixture.ts";

const exec = promisify(execFile);

test("the v2 default leaves the legacy profile intact and respects an exact override", { timeout: 35_000 }, async t => {
  const root = await mkdtemp("/tmp/apa-layout-");
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const legacy = join(stateHome, "agent-pr-alerts");
  const managed = join(legacy, "v2");
  const override = join(root, "explicit");
  const env = { HOME: home, XDG_STATE_HOME: stateHome, PATH: home };
  const run = async (args: string[], overrides: NodeJS.ProcessEnv = {}) =>
    JSON.parse((await exec(cliPath, [...args, "--json"], { env: { ...env, ...overrides }, timeout: 8_000 })).stdout);
  let started = false;
  const unregisterCleanup = registerActiveDaemonCleanup(() => {
    if (started) stopDaemonSync(cliPath, env);
    try { rmSync(root, { recursive: true, force: true }); } catch { /* Best-effort temp cleanup. */ }
  });
  t.after(async () => {
    try { if (started) assert.equal((await run(["service", "stop"])).stopped, true); }
    catch (error) {
      if (started) stopDaemonSync(cliPath, env);
      throw error;
    }
    finally {
      unregisterCleanup();
      await rm(root, { recursive: true, force: true });
    }
  });

  await mkdir(legacy, { recursive: true, mode: 0o700 });
  await mkdir(home, { mode: 0o700 });
  const oldDbPath = join(legacy, "watch.sqlite3");
  const oldDb = new DatabaseSync(oldDbPath);
  oldDb.exec("CREATE TABLE legacy (id INTEGER); INSERT INTO legacy VALUES (1); PRAGMA user_version=1;");
  oldDb.close();
  const original = await readFile(oldDbPath);
  await writeFile(join(legacy, "launch.lock"), "legacy lock contents");

  assert.equal((await run(["doctor"], { XDG_STATE_HOME: "" })).state_dir, join(home, ".local/state/agent-pr-alerts/v2"));
  assert.equal((await run(["doctor"], { AGENT_PR_ALERTS_STATE_DIR: override })).state_dir, override);
  const before = await run(["doctor"]);
  assert.equal(before.state_dir, managed);
  assert.equal(before.running, false);

  // Start only the new default daemon. The old database is a v1 profile and
  // would fail to open if the new CLI looked in the unversioned directory.
  started = true;
  const receipt = await run(["service", "start"]);
  assert.equal(receipt.state_dir, managed);
  assert.equal(receipt.running, true);
  assert.deepEqual(await run(["watch", "list", "--consumer", "trial"]), []);
  assert.deepEqual(await readFile(oldDbPath), original);
  assert.equal(await readFile(join(legacy, "launch.lock"), "utf8"), "legacy lock contents");
});
