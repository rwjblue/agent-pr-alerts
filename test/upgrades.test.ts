import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { cliPath, comment, epoch, eventually, fixture, type Delivery, type Hello, type ServiceStatus } from "./github-fixture.ts";

const exec = promisify(execFile);
const timed = { timeout: 20_000 };
const prUrl = "https://github.com/acme/demo/pull/1";

function withGeneration(env: NodeJS.ProcessEnv, generation: number, bin = cliPath) {
  return async (...args: string[]) => JSON.parse((await exec(bin, args, {
    env: { ...env, AGENT_PR_ALERTS_TEST_GENERATION: String(generation) }, timeout: 8_000,
  })).stdout);
}

async function control(dir: string, request: object) {
  const socket = connect(join(dir, "rpc.sock"));
  const input = createInterface({ input: socket });
  try {
    const reply = once(input, "line", { signal: AbortSignal.timeout(2_000) });
    socket.on("error", () => input.close());
    socket.write(JSON.stringify({ control: 1, ...request }) + "\n");
    return JSON.parse((await reply)[0]);
  } finally {
    socket.destroy();
    input.close();
  }
}

test("concurrent replacements share the launch gate and keep inbox and poll state after A's binary is unlinked", timed, async t => {
  const f = await fixture(t);
  const { installed } = await f.serviceStatus();
  const aGen = installed.generation + 10;
  const bGen = installed.generation + 20;
  const a = withGeneration(f.env, aGen);
  const barrier = join(f.dir, "barrier");
  await mkdir(barrier);
  f.beforeStop(async () => {
    await writeFile(join(barrier, "prepare"), "");
    await writeFile(join(barrier, "release"), "");
  });
  const gated = { ...f.env, AGENT_PR_ALERTS_TEST_LAUNCH_BARRIER: barrier };
  const b = withGeneration(gated, bGen);
  const discardedBin = join(f.dir, "old-alerts");
  await copyFile(cliPath, discardedBin);
  const old = f.trackChild(spawn(discardedBin, ["service", "run"], {
    env: { ...f.env, AGENT_PR_ALERTS_TEST_GENERATION: String(aGen) }, stdio: "ignore",
  }));
  const exited = once(old, "exit");
  void exited.catch(() => {});
  const report = (cli = b): Promise<ServiceStatus> => cli("service", "status", "--json");
  const { serving: oldHello } = await f.waitForDaemonReady({ generation: aGen, child: old });
  const consumer = "regression";
  const add = (cli: typeof b, pr: number, key: string) => cli("watch", "add", `acme/demo#${pr}`, "--consumer", key, "--json");
  const registered = await add(a, 1, consumer);
  const polled = await f.waitForPoll(prUrl);
  await assert.rejects(f.waitForDaemonReady({ generation: bGen, timeout: 500 }), /Timed out waiting for daemon ready.*last value/);
  assert.equal((await report()).installed.generation, bGen);
  assert.equal(oldHello.generation, aGen, "diagnostics must not initiate an upgrade");
  assert.equal((await control(f.dir, { op: "prepare_upgrade", instance: "wrong", target_generation: bGen })).type, "error");
  assert.equal((await control(f.dir, { op: "prepare_upgrade", instance: oldHello.instance, target_generation: aGen })).type, "error");
  f.target(1).timeline = [comment(1, epoch + 1), comment(2, epoch + 2)];
  await f.time(polled.next_poll_at);
  const deliveries = await eventually(f.inboxProbe(consumer), rows => rows.length === 2);
  const checkpoint = (await f.status()).coverage.find(row => row.target.endsWith("/pull/1"));
  assert(checkpoint && checkpoint.last_ok_at !== null);
  const due = checkpoint.next_poll_at;
  await a("events", "ack", String(deliveries[0].id), "--consumer", consumer, "--json");
  const follower = f.trackChild(spawn(cliPath, ["events", "follow", "--consumer", consumer], {
    env: { ...f.env, AGENT_PR_ALERTS_TEST_GENERATION: String(aGen) }, stdio: ["ignore", "pipe", "pipe"],
  }));
  const replay: Delivery[] = [];
  createInterface({ input: follower.stdout }).on("line", line => replay.push(JSON.parse(line)));
  await eventually(() => replay, rows => rows[0]?.id === deliveries[1].id);

  // Hold an admitted GitHub request past A's watchdog deadline.
  const release = f.holdResolve(99);
  f.beforeStop(release);
  const stalled = assert.rejects(add(a, 99, "stalled"), /outcome unknown after dispatch/);
  void stalled.catch(() => {});
  await eventually(() => f.requestLog.filter(row => row.query === "Resolve").length, n => n === 2);
  await unlink(discardedBin);
  const updates = [add(b, 2, "new-1"), add(b, 3, "new-2")];
  f.beforeStop(async () => { await Promise.allSettled(updates); });
  // Attach handlers immediately; any CLI timing out must fail this test.
  const firstTwo = Promise.all(updates);
  void firstTwo.catch(() => {});
  await eventually(() => readdir(barrier), entries => entries.filter(name => name.startsWith("observed-ready-")).length === 2);
  await writeFile(join(barrier, "prepare"), "");
  await eventually(() => existsSync(join(barrier, "draining")), Boolean);
  const late = withGeneration({ ...gated, AGENT_PR_ALERTS_TEST_LATE_CALLER: "yes" }, bGen);
  const third = add(late, 4, "new-3");
  void third.catch(() => {});
  f.beforeStop(async () => { await Promise.allSettled([third]); });
  await eventually(() => existsSync(join(barrier, "late-parked")), Boolean, { condition: "third CLI parked at launch gate" });
  const newActivity = checkpoint.last_ok_at + 1;
  f.target(1).timeline.push(comment(3, newActivity));
  await f.time(due); // The replacement starts with work already due.
  await writeFile(join(barrier, "release"), "");
  const [newWatches] = await Promise.all([firstTwo, third]);
  assert.notEqual(newWatches[0].id, newWatches[1].id);
  assert.deepEqual(await exited, [75, null]);
  await stalled;
  release();
  const { serving: replacement } = await f.waitForDaemonReady({ generation: bGen, previousInstance: oldHello.instance });
  assert.equal((await report(a)).serving?.instance, replacement.instance);
  const fresh = await eventually(f.inboxProbe(consumer), rows => rows.length === 2);
  assert(fresh[1].id > deliveries[1].id);
  const [watch] = await a("watch", "list", "--consumer", consumer, "--json");
  assert.equal(watch.id, registered.id);
  assert.equal(watch.expires_at, newActivity + 7 * 86_400);
  const history = await f.inbox(consumer, "--history");
  assert.deepEqual(history.map(row => [row.id, row.acked]), [[deliveries[0].id, true], [deliveries[1].id, false], [fresh[1].id, false]]);
  await eventually(() => replay, rows => rows.some(row => row.id === fresh[1].id));
  assert.equal(replay.filter(row => row.id === deliveries[1].id).length, 2, "reconnect replays the same unread ID without ACKing");
  assert(f.requestLog.some(row => row.query === "Poll" && row.at === due && row.ids.includes("target-1")));

  await b("service", "stop", "--json");
  await f.waitForStop(true);
  await assert.rejects(a("watch", "add", "acme/demo#5", "--json"), /requires a newer Agent PR Alerts executable/);
  const offline = withGeneration(f.env, bGen + 1);
  const snapshot = await offline("events", "snapshot", "--consumer", consumer, "--after", String(deliveries[1].id));
  assert.deepEqual(snapshot, { unread: 2, active_watches: 1, cursor: fresh[1].id, new_unread: 1, paused: true });
  assert.equal((await report(offline)).running, false);
  await offline("service", "start", "--json");
  assert.equal((await report(offline)).serving?.generation, bGen + 1);
});

test("a detached replacement keeps the gate when its caller exits, without dispatching parked requests", timed, async t => {
  const f = await fixture(t);
  const { installed } = await f.serviceStatus();
  const gate = await f.startupGate();
  const bGen = installed.generation + 1;
  const replacementEnv = { ...f.env, ...gate.env, AGENT_PR_ALERTS_TEST_GENERATION: String(bGen) };
  const b = withGeneration(replacementEnv, bGen);
  const shortWait = withGeneration({ ...replacementEnv, AGENT_PR_ALERTS_TEST_FOREGROUND_WAIT_MS: "100" }, bGen);
  await f.add(1, "original");
  const { serving: old } = await f.waitForDaemonReady();
  const polled = await f.waitForPoll(prUrl);
  f.target(1).timeline = [comment(1, epoch + 1)];
  await f.time(polled.next_poll_at);
  const follower = f.trackChild(spawn(cliPath, ["events", "follow", "--consumer", "original"], {
    env: f.env, stdio: ["ignore", "pipe", "pipe"],
  }));
  const received: Delivery[] = [];
  createInterface({ input: follower.stdout }).on("line", line => received.push(JSON.parse(line)));
  await eventually(() => received, rows => rows.length === 1);
  const caller = f.trackChild(spawn(cliPath, ["watch", "add", "acme/demo#2", "--consumer", "cancelled", "--json"], {
    env: { ...replacementEnv, AGENT_PR_ALERTS_TEST_FOREGROUND_WAIT_MS: "11000" }, stdio: "ignore",
  }));
  const exited = once(caller, "exit");
  void exited.catch(() => {});
  let instance: string;
  try {
    instance = await gate.entered();
    assert(caller.kill("SIGKILL"));
    assert.deepEqual(await exited, [null, "SIGKILL"]);

    // Both calls must finish with their own readiness outcome before B can serve.
    const [snapshot] = await Promise.all([
      b("events", "snapshot", "--consumer", "original"),
      assert.rejects(shortWait("watch", "add", "acme/demo#3", "--consumer", "timed-out", "--json"), /request was not sent: deadline has elapsed/),
    ]);
    assert.deepEqual(snapshot, { updating: true });
  } finally {
    await gate.release();
  }
  await f.waitForDaemonReady({ instance, previousInstance: old.instance, env: replacementEnv });
  assert.deepEqual(await b("watch", "list", "--consumer", "cancelled", "--json"), []);
  assert.deepEqual(await b("watch", "list", "--consumer", "timed-out", "--json"), []);
  assert.equal((await b("watch", "list", "--consumer", "original", "--json")).length, 1);
  await eventually(() => received, rows => rows.length === 2);
  assert.equal(received[1].id, received[0].id, "follow reconnects after the parked caller’s shorter deadline expires");
  assert.equal((await b("events", "count", "--consumer", "original")).unread, 1);
});

test("doctor retains hello if its diagnostic RPC loses a retiring listener", timed, async t => {
  const f = await fixture(t);
  const installed = (await f.serviceStatus()).installed;
  const hello = { ...installed, instance: "retiring", phase: "ready", pause_epoch: 0 };
  const received: string[] = [];
  const server = createServer(socket => {
    createInterface({ input: socket }).once("line", line => {
      const frame = JSON.parse(line);
      received.push(frame.op);
      if (frame.op === "hello") socket.end(JSON.stringify({ type: "hello", hello }) + "\n");
      else socket.end(); // The listener retired after hello, before the status reply.
    });
  });
  try {
    server.listen(join(f.dir, "rpc.sock"));
    await once(server, "listening");
    const status = await f.json<ServiceStatus>("doctor");
    assert.deepEqual(received, ["hello", "status"]);
    assert.equal(status.running, true);
    assert.deepEqual(status.serving, hello);
    assert.equal(status.pid, undefined, "must not invent details the daemon didn't return");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a follower retries lost reconnect admission within its maintenance window", timed, async () => {
  const dir = await mkdtemp("/tmp/apa-follow-");
  const hello: Hello = { generation: 20, instance: "fake-instance", phase: "ready", release: "test", schema: 2, rpc: [2], pause_epoch: 0 };
  let attempts = 0;
  const server = createServer(socket => {
    createInterface({ input: socket }).once("line", line => {
      const frame = JSON.parse(line);
      const reply = (...frames: object[]) => socket.end(frames.map(frame => JSON.stringify(frame) + "\n").join(""));
      if (frame.op === "hello") return reply({ type: "hello", hello });
      assert.equal(frame.op, "follow");
      switch (++attempts) {
        case 1: return reply({ type: "ok", value: null }, { type: "updating" });
        case 2: return socket.end('{"type":"o'); // truncated admission response from a dying daemon
        case 3: return reply({ type: "ok", value: null }, { type: "end" });
        default: throw new Error("Unexpected retry after stream end");
      }
    });
  });
  try {
    server.listen(join(dir, "rpc.sock"));
    await once(server, "listening");
    const { stdout } = await exec(cliPath, ["events", "follow"], {
      env: { ...process.env, AGENT_PR_ALERTS_STATE_DIR: dir, AGENT_PR_ALERTS_TEST_GENERATION: "20" }, timeout: 5_000,
    });
    assert.equal(stdout, "");
    assert.equal(attempts, 3);
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("a non-regular startup log fails before starting or dispatching", timed, async t => {
  const f = await fixture(t);
  execFileSync("mkfifo", [join(f.dir, "startup.log")]);
  await assert.rejects(f.add(1, "not-sent"), /startup\.log must be an owned regular file/);
  assert(!existsSync(join(f.dir, "watch.sqlite3")));
  assert.equal((await f.status()).running, false);
  assert.deepEqual(f.requestLog, []);
});

test("explicit non-admission permits retry, but a lost mutation reply never does", timed, async () => {
  const dir = await mkdtemp("/tmp/apa-receipt-");
  const cli = withGeneration({ ...process.env, AGENT_PR_ALERTS_STATE_DIR: dir }, 20);
  // The executing CLI cannot read this schema. A compatible newer daemon
  // supplies the pause token over the socket instead.
  const db = new DatabaseSync(join(dir, "watch.sqlite3"));
  db.exec("PRAGMA user_version=99");
  db.close();
  const hello: Hello = { generation: 21, instance: "fake-instance", phase: "ready", release: "test", schema: 99, rpc: [2], pause_epoch: 7 };
  let sent = 0;
  const server = createServer(socket => {
    createInterface({ input: socket }).once("line", line => {
      const frame = JSON.parse(line);
      const end = (reply: object) => socket.end(JSON.stringify(reply) + "\n");
      if (frame.op === "hello") return end({ type: "hello", hello });
      assert.equal(frame.instance, hello.instance);
      assert.equal(frame.op, "add");
      assert.equal(frame.pause_epoch, 7, "a parked mutation keeps its original pause token");
      sent++;
      if (sent === 1) {
        hello.pause_epoch = 8;
        end({ type: "not_admitted", message: "fixture instance changed" });
      } else socket.end();
    });
  });
  try {
    server.listen(join(dir, "rpc.sock"));
    await once(server, "listening");
    await assert.rejects(cli("watch", "add", "acme/demo#1", "--json"), /outcome unknown after dispatch/);
    assert.equal(sent, 2);
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});
