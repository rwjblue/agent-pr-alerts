import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import { check, cliPath, comment, epoch, eventually, fixture, iso, type Delivery } from "./github-fixture.ts";

const exec = promisify(execFile);
const timed = { timeout: 35_000 };
const watchTarget = "acme/demo#1";
const watchUrl = "https://github.com/acme/demo/pull/1";

function records(path: string): Delivery[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line) as Delivery);
}

test("script watches deliver on spawn, keep launch failures unread, and never replay on upgrade", timed, async t => {
  const f = await fixture(t);
  const good = join(f.dir, "callback with spaces");
  const bad = join(f.dir, "bad-callback");
  const seen = join(f.dir, "seen.jsonl");
  const shellFallback = join(f.dir, "not-executed");
  const release = join(f.dir, "release");
  const finished = join(f.dir, "finished");
  const log = join(f.dir, "startup.log");
  await writeFile(good, `#!/bin/sh
[ "$#" -eq 0 ] && [ "$PWD" = / ] && [ "\${GH_TOKEN+x}\${SCRIPT_SENTINEL+x}" = "" ] || exit 9
IFS= read -r line || exit 10
printf '%s\n' "$line" >> '${seen}'
i=0
while [ ! -e '${release}' ] && [ "$i" -lt 300 ]; do
  /bin/sleep 0.05
  i=$((i + 1))
done
printf done > '${finished}'
exit 11
`, { mode: 0o700 });
  // Executable permission alone doesn't make a text file executable. It
  // must be rejected by exec, not interpreted by a fallback shell.
  await writeFile(bad, `printf bad > '${shellFallback}'\n`, { mode: 0o700 });

  try {
    await assert.rejects(f.cli("watch", "add", watchTarget, "--script", "./callback"), /absolute path/);
    await assert.rejects(f.cli("watch", "add", watchTarget, "--script", good, "--consumer", "local"), /cannot be used with/);
    await assert.rejects(f.cli("watch", "add", watchTarget, "--script", f.dir), /executable file/);
    await assert.rejects(f.cli("events", "snapshot"), /required/);
    assert.equal(f.requestLog.length, 0);
    const env = { ...f.env, SCRIPT_SENTINEL: "not for the script", GH_TOKEN: "fixture-sentinel" };
    const first = JSON.parse((await exec(cliPath, ["watch", "add", watchTarget, "--script", good, "--json"], { env })).stdout);
    assert.equal(first.script, good);
    assert.equal((await f.json<{ id: number }>("watch", "add", watchTarget, "--script", good)).id, first.id);
    const second = await f.json<{ id: number }>("watch", "add", watchTarget, "--script", bad);
    assert.notEqual(second.id, first.id);
    await f.add(1, "script:team"); // This was already a valid named inbox.
    const ready = await f.waitForStatus(s => s.active_watches === 3 && s.coverage[0]?.last_ok_at === epoch);
    assert.equal(ready.targets, 1);
    assert.deepEqual(records(seen), [], "registration alone must not invoke the program");

    f.target(1).timeline = [comment(1, epoch + 1)];
    const at = ready.coverage[0].next_poll_at;
    await f.time(at);
    const [received] = await eventually(() => records(seen), rows => rows.length === 1);
    const history = (path: string) => f.json<Delivery[]>("events", "inbox", "--script", path, "--history");
    const [delivered] = await eventually(() => history(good), rows => rows[0]?.acked === true);
    assert.deepEqual(received, { ...delivered, acked: false });
    assert.equal(received.kind, "comment_created");
    assert.equal(existsSync(finished), false, "delivery is ACKed while the child is still running");
    assert.equal((await f.inbox("script:team"))[0].event_id, delivered.event_id);
    assert.deepEqual(f.requestLog.filter(q => q.query === "Poll" && q.at === at).map(q => q.ids), [["target-1"]]);
    assert(!f.requestLog.some(q => q.query === "Detail"));

    const [failed] = await eventually(() => history(bad), rows => rows.length === 1);
    await eventually(() => readFileSync(log, "utf8"), text => text.includes(`script delivery ${failed.id} left unread`));
    assert.equal(failed.acked, false);
    assert.equal(existsSync(shellFallback), false);
    await unlink(bad);
    const [saved] = await f.json<Array<{ script: string }>>("watch", "list", "--script", bad);
    assert.equal(saved.script, bad);
    const show = await f.json<{ delivery: Delivery }>("events", "show", String(failed.id), "--script", bad, "--metadata-only");
    assert.deepEqual(show.delivery, failed);
    assert.deepEqual(JSON.parse(await f.cli("events", "count", "--script", bad)), { unread: 1, active_watches: 1 });
    assert.equal(JSON.parse(await f.cli("events", "snapshot", "--script", bad)).unread, 1);
    await writeFile(bad, `#!/bin/sh\nprintf bad > '${shellFallback}'\n`, { mode: 0o700 });

    type Service = { serving: { generation: number; instance: string } };
    const before = (await f.json<Service>("service", "status")).serving;
    const upgraded = async (...args: string[]) => (await exec(cliPath, args, {
      env: { ...env, AGENT_PR_ALERTS_TEST_GENERATION: String(before.generation + 1) }, timeout: 8_000,
    })).stdout;
    await upgraded("watch", "list", "--script", good);
    const after = (await f.json<Service>("service", "status")).serving;
    assert.notEqual(after.instance, before.instance);
    assert.equal(existsSync(finished), false, "upgrade doesn't wait for the callback");
    await writeFile(release, "");
    await eventually(() => existsSync(finished), Boolean);
    assert.deepEqual(await history(good), [delivered], "nonzero exit doesn't undo delivery");
    assert.deepEqual(await f.json("watch", "remove", String(second.id), "--script", bad), { removed: true });
    assert.deepEqual(JSON.parse(await f.cli("events", "follow", "--script", bad)), failed);
    assert.equal(existsSync(shellFallback), false, "replacement and inbox reads do not replay a failed launch");
    const next = (await f.status()).coverage[0].next_poll_at;
    f.target(1).timeline.push(comment(2, at + 1));
    await f.time(next);
    await eventually(() => history(good), rows => rows.length === 2 && rows.every(row => row.acked));
    assert.deepEqual(await history(bad), [failed], "removing the script watch stops future handoffs");
    assert.deepEqual(await f.json("events", "ack", String(failed.id), "--script", bad), { acked: [failed.id] });
  } catch (error) {
    if (existsSync(log)) t.diagnostic(readFileSync(log, "utf8").slice(-4096));
    throw error;
  } finally {
    await writeFile(release, "");
  }
});

test("script watches launch only for their effective event filter", timed, async t => {
  const f = await fixture(t);
  const broad = join(f.dir, "broad");
  const narrow = join(f.dir, "narrow");
  const output = (script: string) => `${script}.jsonl`;
  for (const script of [broad, narrow]) {
    await writeFile(script, `#!/bin/sh\n/bin/cat >> '${output(script)}'\n`, { mode: 0o700 });
  }
  const add = (script: string, ...args: string[]) => f.json<{ id: number; groups: string[] }>("watch", "add", watchTarget, "--script", script, ...args);
  const defaults = await add(broad);
  assert.deepEqual(defaults.groups, ["comments", "reviews", "ci", "state", "conflicts", "reactions"]);
  assert.equal((await add(broad, "--events", "all")).id, defaults.id);
  const first = await add(narrow, "--events", "all");
  const filteredWatch = await add(narrow, "--events", "ci");
  assert.equal(filteredWatch.id, first.id);
  assert.deepEqual(filteredWatch.groups, ["ci"]);
  assert.deepEqual((await add(narrow)).groups, ["ci"]);
  const ready = await f.waitForStatus(s => s.active_watches === 2 && s.coverage[0]?.last_ok_at === epoch);
  const at = ready.coverage[0].next_poll_at;
  f.target(1).timeline = [comment(1, at - 1)];
  f.target(1).checks = [check(1, "FAILURE", at - 2)];
  await f.time(at);
  const actions = await eventually(() => records(output(broad)), rows => rows.length === 2);
  assert.deepEqual(actions.map(row => row.kind).sort(), ["check_failed", "comment_created"]);
  const filtered = await eventually(() => records(output(narrow)), rows => rows.length >= 1);
  assert.deepEqual(filtered.map(row => row.kind), ["check_failed"]);
  const history = await f.json<Delivery[]>("events", "inbox", "--script", narrow, "--history");
  assert.deepEqual(history.map(row => row.kind), ["check_failed"]);
  const [watch] = await f.json<{ expires_at: number }[]>("watch", "list", "--script", narrow);
  assert.equal(watch.expires_at, at - 1 + 7 * 86_400, "the filtered comment still renews the script watch");
});

test("an otherwise compatible older daemon cannot silently register an ordinary watch", timed, async () => {
  const dir = await mkdtemp("/tmp/apa-old-script-");
  const env = { ...process.env, AGENT_PR_ALERTS_STATE_DIR: dir, AGENT_PR_ALERTS_TEST_GENERATION: "20" };
  const executable = join(dir, "callback");
  await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const received: Array<{ control: number; op: string }> = [];
  const server = createServer(socket => {
    createInterface({ input: socket }).once("line", line => {
      received.push(JSON.parse(line));
      socket.end(JSON.stringify({
        type: "hello",
        hello: { generation: 20, instance: "older", phase: "ready", release: "test", schema: 2, rpc: [2], pause_epoch: 0 },
      }) + "\n");
    });
  });
  try {
    server.listen(join(dir, "rpc.sock"));
    await once(server, "listening");
    await assert.rejects(exec(cliPath, ["watch", "add", watchTarget, "--script", executable], { env, timeout: 5_000 }),
      /does not support script watches; request was not sent/);
    assert(received.length > 0 && received.every(frame => frame.control === 1 && frame.op === "hello"));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("script watch dispatches a final PR merge alert before the service idles", timed, async t => {
  const f = await fixture(t);
  const path = join(f.dir, "callback");
  const seen = join(f.dir, "terminal.jsonl");
  await writeFile(path, `#!/bin/sh\n/bin/cat >> '${seen}'\n`, { mode: 0o700 });
  await f.cli("watch", "add", "acme/demo#1", "--script", path);
  const { next_poll_at: at } = await f.waitForPoll(watchUrl);
  const item = f.target(1);
  item.state = "MERGED";
  item.mergedAt = iso(at - 1);
  await f.time(at);
  const [received] = await eventually(() => records(seen), rows => rows.length === 1);
  assert.equal(received.kind, "merged");
  await f.waitForStop();
  assert.equal(JSON.parse(await f.cli("events", "snapshot", "--script", path)).unread, 0);
  assert.equal((await f.status()).running, false);
  assert.equal(records(seen).length, 1);
});

test("a launched script survives Ctrl-C on the foreground service's process group", timed, async t => {
  const f = await fixture(t);
  const path = join(f.dir, "callback");
  const started = join(f.dir, "started");
  const release = join(f.dir, "release");
  const done = join(f.dir, "done");
  await writeFile(path, `#!/bin/sh
printf started > '${started}'
i=0
while [ ! -e '${release}' ] && [ "$i" -lt 200 ]; do
  /bin/sleep 0.05
  i=$((i + 1))
done
printf done > '${done}'
`, { mode: 0o700 });
  const daemon = f.trackChild(spawn(cliPath, ["service", "run"], { env: f.env, detached: true, stdio: "ignore" }));
  const exit = once(daemon, "exit");
  void exit.catch(() => {});
  try {
    await f.waitForDaemonReady({ child: daemon });
    await f.cli("watch", "add", watchTarget, "--script", path);
    const polled = await f.waitForPoll(watchUrl);
    f.target(1).timeline = [comment(1, epoch + 1)];
    await f.time(polled.next_poll_at);
    await eventually(() => existsSync(started), Boolean);
    assert(daemon.pid);
    process.kill(-daemon.pid, "SIGINT");
    assert.deepEqual(await exit, [0, null]);
    await assert.rejects(f.waitForDaemonReady({ child: daemon }), /Foreground daemon exited before readiness \(code 0, signal null\)/);
    assert.equal(existsSync(done), false);
    await writeFile(release, "");
    await eventually(() => existsSync(done), Boolean);
  } finally {
    await writeFile(release, "");
  }
});
