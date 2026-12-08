import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import { check, cliPath, epoch, eventually, fixture, iso, legacy } from "./github-fixture.ts";

const sha = "abcd".repeat(10);
const url = `https://github.com/acme/demo/commit/${sha}`;
const selector = `acme/demo@${sha}`;
const prUrl = "https://github.com/acme/demo/pull/1";
const timed = { timeout: 35_000 };
type Watch = {
  id: number; expires_at: number; until: string; groups: string[]; state: string | null;
  target: { kind: string; sha?: string; owner: string; repo: string }; end_reason: string | null;
  failing_checks: string[];
};

function watches(f: Awaited<ReturnType<typeof fixture>>, consumer: string, ...flags: string[]) {
  return f.json<Watch[]>("watch", "list", "--consumer", consumer, ...flags);
}

test("exact commit watches share polls within a repository, not across repositories", timed, async t => {
  const f = await fixture(t);
  const upstream = f.commit(sha); // No associated PR.
  f.commit(sha, "fork/demo");
  for (const args of [["--until", "terminal"], ["--until", "merged"], ["--events", "ci,comments"]]) {
    await assert.rejects(f.cli("watch", "add", selector, ...args), /commit watches only support/);
  }
  for (const args of [[selector], [prUrl, "--merge-commit"]]) {
    await assert.rejects(f.cli("watch", "add", ...args, "--consumer", "pi:legacy"), /Update the Pi package/);
  }
  await assert.rejects(f.cli("watch", "add", sha), /owner\/repo@SHA/);
  await assert.rejects(f.cli("watch", "add", "acme/demo@main"), /full 40-character commit SHA/);
  assert.equal(f.requestLog.length, 0);
  await assert.rejects(f.cli("watch", "add", `acme/demo@${"1".repeat(40)}`), /commit not found/);
  const a = await f.json<Watch>("watch", "add", url, "--consumer", "a", "--ttl", "5m");
  const again = await f.json<Watch>("watch", "add", `ACME/DEMO@${sha.toUpperCase()}`, "--consumer", "a", "--ttl", "10m");
  assert.equal(again.id, a.id);
  assert.equal(again.expires_at, a.expires_at);
  assert.equal(a.target.kind, "commit");
  assert.equal(a.target.sha, sha);
  assert.equal(a.state, null);
  assert.equal(a.until, "expiry");
  assert.deepEqual(a.groups, ["ci"]);
  const b = await f.json<Watch>("watch", "add", selector, "--consumer", "b");
  assert.notEqual(b.id, a.id);
  assert.deepEqual((await f.json<Watch>("watch", "add", selector, "--consumer", "b", "--events", "all")).groups, ["ci"]);
  assert.deepEqual((await watches(f, "b"))[0].groups, ["ci"]);
  await f.cli("watch", "add", `fork/demo@${sha}`, "--consumer", "fork");
  const status = await eventually(f.status, s => s.targets === 2 && s.active_watches === 3 && s.coverage.every(c => c.last_ok_at === epoch));
  assert.match(await f.cli("watch", "list", "--consumer", "a"), /watching CI.*last scan/);
  assert.deepEqual(await f.inbox("a"), []); // A null rollup is healthy with nothing observed, not terminal.
  const at = Math.max(...status.coverage.map(c => c.next_poll_at));
  upstream.checks = [check(1, "FAILURE", at - 1)];
  await f.time(at);
  const [event] = await eventually(() => f.inbox("a"), rows => rows.length === 1);
  assert.equal(event.target_url, url);
  assert.equal(event.details.commit_sha, sha);
  assert.equal(event.details.head_sha, undefined);
  assert.equal(event.kind, "check_failed");
  const [other] = await f.inbox("b");
  assert.equal(other.event_id, event.event_id);
  assert.notEqual(other.id, event.id);
  await eventually(f.status, s => s.coverage.every(c => c.last_ok_at === at));
  assert.deepEqual(await f.inbox("fork"), []);
  assert.deepEqual(f.requestLog.filter(q => q.at === at && q.query === "CommitChecks").flatMap(q => q.ids).sort(), ["repo:acme/demo", "repo:fork/demo"]);
  assert(!f.requestLog.some(q => ["Poll", "reviews", "comments", "Inline"].includes(q.query)));

  await f.cli("watch", "remove", `ACME/DEMO@${sha}`, "--consumer", "b");
  assert.deepEqual(await watches(f, "b"), []);
  assert.equal((await f.inbox("b"))[0].id, other.id);
  assert.equal((await watches(f, "a"))[0].id, a.id);
  await f.time(a.expires_at);
  await eventually(f.status, s => s.active_watches === 1);
  assert.equal((await watches(f, "a", "--history"))[0].end_reason, "expired");
  assert.equal((await f.inbox("a"))[0].id, event.id);
});

test("explicit landing watch follows post-merge CI after the PR watch ends", timed, async t => {
  const f = await fixture(t);
  const landing = f.commit(sha);
  const pr = f.target(1);
  pr.head = "1".repeat(40);
  pr.testMergeSha = "2".repeat(40);
  pr.baseTip = "3".repeat(40);
  pr.headRepo = "fork/demo";
  f.commit(pr.head, pr.headRepo);
  f.commit(pr.testMergeSha);
  f.commit(pr.baseTip);
  const merge = (target: string) => f.json<Watch>("watch", "add", target, "--merge-commit", "--consumer", "chat");
  await assert.rejects(merge(prUrl), /hasn't merged/);
  f.target(3).state = "CLOSED";
  await assert.rejects(merge("acme/demo#3"), /hasn't merged/);
  await assert.rejects(merge("acme/demo#2"), /requires a pull request/);
  await assert.rejects(merge(url), /requires a pull request/);
  f.target(5).state = "MERGED";
  await assert.rejects(merge("acme/demo#5"), /has not exposed this PR's landing commit/);
  assert.deepEqual(await watches(f, "chat"), []);

  const ordinary = await f.add(1, "chat");
  const initial = await eventually(f.status, s => s.coverage[0]?.last_ok_at === epoch);
  const at = initial.coverage[0].next_poll_at;
  Object.assign(pr, { state: "MERGED", mergedAt: iso(at - 1), mergeSha: sha });
  await f.time(at);
  await eventually(f.status, s => s.active_watches === 0);
  const [merged] = await f.inbox("chat");
  assert.equal(merged.kind, "merged");
  assert.equal(merged.watch_id, ordinary.id);
  const commit = await merge(prUrl);
  assert.equal(commit.target.owner, "acme");
  assert.equal(commit.target.repo, "demo");
  assert.equal(commit.target.sha, sha);
  assert.deepEqual(commit.groups, ["ci"]);
  assert.deepEqual((await f.json<Watch>("watch", "add", prUrl, "--merge-commit", "--events", "all", "--consumer", "chat")).groups, ["ci"]);
  assert.equal((await f.json<Watch>("watch", "add", url, "--consumer", "chat")).id, commit.id);
  assert.equal((await f.json<{ removed: boolean }>("watch", "remove", prUrl, "--consumer", "chat")).removed, false);
  await eventually(f.status, s => s.coverage.some(c => c.target === url && c.last_ok_at === at));

  // GitHub supplies the result SHA for squash and rebase too (the rebase tip only).
  for (const [number, hex] of [[7, "4"], [9, "5"]] as const) {
    const result = hex.repeat(40);
    f.commit(result);
    Object.assign(f.target(number), { state: "MERGED", mergeSha: result, head: pr.head, baseTip: pr.baseTip });
    const watch = await merge(`acme/demo#${number}`);
    assert.equal(watch.target.sha, result);
    await f.cli("watch", "remove", String(watch.id), "--consumer", "chat");
  }

  f.commit(pr.baseTip).checks = [check(2, "FAILURE", at + 2)];
  landing.checks = [check(3, "FAILURE", at + 75)];
  await f.time(at + 120);
  const arrivals = await eventually(() => f.inbox("chat"), rows => rows.length === 2);
  const failure = arrivals.find(row => row.kind === "check_failed")!;
  assert.equal(failure.watch_id, commit.id);
  assert.equal(failure.target_url, url);
  assert.equal(failure.details.name, "job-3");
  assert.equal((await watches(f, "chat", "--history")).find(w => w.id === ordinary.id)?.end_reason, "merged");
});

test("commit CI paginates, handles partial results and reruns, and survives restart", timed, async t => {
  const f = await fixture(t);
  const commit = f.commit(sha);
  commit.checks = Array.from({ length: 155 }, (_, i) => check(i, "SUCCESS", epoch - 60));
  commit.checks[2] = legacy(2, "ERROR", epoch - 60);
  await f.cli("watch", "add", url, "--consumer", "ci");
  const ready = await eventually(f.status, s => s.coverage.some(c => c.last_ok_at === epoch && !c.ci_paging));
  assert.deepEqual((await watches(f, "ci"))[0].failing_checks, ["legacy-2"]);
  assert.deepEqual(ready.coverage[0].failing_checks, ["legacy-2"]);
  assert.deepEqual(await f.inbox("ci"), []);

  let at = ready.coverage[0].next_poll_at;
  commit.checks[2] = legacy(2, "SUCCESS", at - 1);
  commit.checks[151] = check(151, "FAILURE", at - 1);
  f.badCommitPage.add("acme/demo");
  await f.time(at);
  await eventually(f.status, s => s.coverage[0]?.ci_error?.includes("commit checks inaccessible") === true);
  assert.deepEqual(await f.inbox("ci"), []); // A success on a partial page isn't recovery.
  f.badCommitPage.clear();
  at += 61;
  await f.time(at);
  const events = await eventually(() => f.inbox("ci"), rows => rows.length === 2);
  assert.deepEqual(events.map(row => [row.kind, row.details.name]).sort(), [["check_failed", "job-151"], ["check_recovered", "legacy-2"]]);
  const failed = events.find(row => row.kind === "check_failed")!;
  await f.cli("events", "ack", String(failed.id), "--consumer", "ci");
  await f.cli("service", "stop");
  await f.waitForStop(true);
  await f.cli("service", "start");

  commit.checks[151] = { ...check(151, "FAILURE", at + 1), status: "IN_PROGRESS", conclusion: null };
  commit.checks[2] = legacy(2, "ERROR", at + 1);
  at += 180;
  await f.time(at);
  await eventually(f.status, s => s.coverage[0]?.last_ok_at === at && !s.coverage[0].ci_paging);
  const pending = await f.inbox("ci", "--history");
  assert.equal(pending.length, 3);
  assert.equal(pending.find(row => row.id === failed.id)!.acked, true);
  assert(pending.some(row => row.kind === "check_failed" && row.details.name === "legacy-2"));
  assert(!pending.some(row => row.kind === "check_recovered" && row.details.name === "job-151"));

  commit.checks[151] = check(151, "SUCCESS", at + 1);
  at += 180;
  await f.time(at);
  const recovered = await eventually(() => f.inbox("ci", "--history"), rows => rows.length === 4);
  assert.equal(recovered.filter(row => row.kind === "check_recovered" && row.details.name === "job-151").length, 1);
  assert(recovered.every(row => row.details.commit_sha === sha));
});

test("registering a landing watch fails closed against a daemon that only knows numbered add", timed, async () => {
  // A v1 daemon closes the connection on an unknown request discriminant.
  const dir = await mkdtemp("/tmp/apa-legacy-");
  const received: Array<{ control: number; op: string }> = [];
  const server = createServer(socket => {
    const input = createInterface({ input: socket });
    input.once("line", line => {
      received.push(JSON.parse(line));
      socket.end();
    });
  });
  try {
    server.listen(join(dir, "rpc.sock"));
    await once(server, "listening");
    await assert.rejects(promisify(execFile)(cliPath, ["watch", "add", prUrl, "--merge-commit"], {
      env: { ...process.env, AGENT_PR_ALERTS_STATE_DIR: dir }, timeout: 5_000,
    }), /does not support managed upgrades/);
    assert(received.length >= 1);
    assert(received.every(frame => frame.control === 1 && frame.op === "hello"), "never dispatch any application RPC to a legacy daemon");
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
