import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { eventually, forceKillPid } from "./github-fixture.ts";

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

test("interrupted test fixtures stop detached daemons on SIGTERM", { timeout: 25_000 }, async t => {
  const script = [
    'import { fixture } from "./test/github-fixture.ts";',
    "const f = await fixture({ after() {}, diagnostic() {} });",
    'await f.cli("service", "start");',
    "const status = await f.status();",
    'process.stdout.write(JSON.stringify({ pid: status.pid, dir: f.dir }) + "\\n");',
    "await new Promise(() => {});",
  ].join("\n");

  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let daemonPid: number | undefined;
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    forceKillPid(daemonPid, "SIGKILL");
  });

  const info = await new Promise<{ pid: number; dir: string }>((resolveInfo, rejectInfo) => {
    let stdout = "";
    const onData = (chunk: Buffer) => {
      stdout += String(chunk);
      const newline = stdout.indexOf("\n");
      if (newline === -1) return;
      cleanup();
      resolveInfo(JSON.parse(stdout.slice(0, newline)));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      rejectInfo(new Error(`Fixture child exited early (code=${code}, signal=${signal}): ${stderr}`));
    };
    const cleanup = () => {
      child.stdout.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout.on("data", onData);
    child.on("exit", onExit);
  });

  daemonPid = info.pid;
  assert.equal(typeof daemonPid, "number");
  assert.equal(isAlive(daemonPid), true, "detached test daemon should be running before SIGTERM");

  const exited = new Promise<[number | null, NodeJS.Signals | null]>(resolveExit => {
    child.once("exit", (code, signal) => resolveExit([code, signal]));
  });
  child.kill("SIGTERM");
  const [, signal] = await exited;
  assert.equal(signal, "SIGTERM");

  await eventually(() => !isAlive(daemonPid!), Boolean, { condition: `daemon ${daemonPid} to exit after SIGTERM`, timeout: 5_000 });
  await delay(50);
  assert.equal(existsSync(info.dir), false, "temporary fixture directory should be removed on SIGTERM");
});
