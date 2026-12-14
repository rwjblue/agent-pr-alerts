import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { check, cliPath, comment, epoch, eventually, fixture, iso, legacy, pendingCheck, reaction, waitForDoctor, type Delivery } from "./github-fixture.ts";

function follower(env: NodeJS.ProcessEnv, consumer: string) {
  const child = spawn(cliPath, ["events", "follow", "--consumer", consumer], { env, stdio: ["ignore", "pipe", "pipe"] });
  const rows: Delivery[] = [];
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  createInterface({ input: child.stdout }).on("line", line => rows.push(JSON.parse(line) as Delivery));
  const end = once(child, "close").then(([code]) => ({ code, stderr }));
  return { child, rows, end };
}

const timed = { timeout: 35_000 };

test("doctor --state-dir-only uses the normal profile lookup without creating state or contacting the daemon", timed, async t => {
  const f = await fixture(t);
  const lookup = (env: NodeJS.ProcessEnv) => JSON.parse(execFileSync(cliPath, ["doctor", "--json", "--state-dir-only"], { env, encoding: "utf8" }));
  const root = join(f.dir, "xdg");
  const defaultEnv = { ...f.env, AGENT_PR_ALERTS_STATE_DIR: undefined, XDG_STATE_HOME: root };
  assert.deepEqual(lookup(defaultEnv), { state_dir: join(root, "agent-pr-alerts", "v2") });
  assert.equal(existsSync(root), false);
  await assert.rejects(f.cli("doctor", "--state-dir-only"), /required arguments were not provided:.*--json/s);

  let connections = 0;
  const server = createServer(socket => { connections++; socket.destroy(); });
  const socketPath = join(f.dir, "rpc.sock");
  server.listen(socketPath);
  await once(server, "listening");
  try {
    // Keep the probe asynchronous so the sentinel can observe any connection.
    assert.deepEqual(await f.json("doctor", "--state-dir-only"), { state_dir: f.dir });
    assert.equal(connections, 0);
    assert.equal(existsSync(join(f.dir, "watch.sqlite3")), false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("events inbox --after pages across delivery gaps for one consumer without starting the service", timed, async t => {
  const f = await fixture(t);
  const pr = "https://github.com/acme/demo/pull/1";
  const page = (consumer: string, after: number, ...args: string[]) =>
    f.json<Delivery[]>("events", "inbox", "--consumer", consumer, "--after", String(after), ...args);
  assert.deepEqual(await page("paging", 0), []);
  assert.equal((await f.serviceStatus()).running, false);
  await f.add(1, "paging");
  await f.add(1, "another-consumer");
  const ready = await f.waitForPoll(pr);
  f.target(1).timeline = Array.from({ length: 3 }, (_, i) => comment(i + 1, ready.next_poll_at - 3 + i));
  await f.time(ready.next_poll_at);
  const [first, second, third] = await eventually(f.inboxProbe("paging"), rows => rows.length === 3);
  const other = await eventually(f.inboxProbe("another-consumer"), rows => rows.length === 3);
  assert.notEqual(other[0].id, first.id);
  await f.cli("events", "ack", String(second.id), "--consumer", "paging");
  await f.cli("service", "stop");
  await f.waitForStop(true);

  assert.deepEqual(await page("paging", 0, "--limit", "1"), [first]);
  assert.deepEqual(await page("paging", first.id), [third]);
  assert.deepEqual(await page("paging", third.id), []);
  const history = await page("paging", first.id, "--history");
  assert.deepEqual(history.map(row => [row.id, row.acked]), [[second.id, true], [third.id, false]]);
  assert.deepEqual(await page("paging", 0), [first, third]);
  assert.deepEqual(await page("another-consumer", 0), other);
  assert.equal((await f.serviceStatus()).running, false);
});

test("explicit event filters update an active watch without restarting it or replaying deliveries", timed, async t => {
  const f = await fixture(t);
  const pr = "https://github.com/acme/demo/pull/1";
  const issue = "https://github.com/acme/demo/issues/2";
  const prGroups = ["comments", "reviews", "ci", "state", "conflicts", "reactions"];
  const issueGroups = ["comments", "state", "reactions"];
  type Watch = { id: number; groups: string[]; registered_at: number; expires_at: number; until: string; end_reason: string | null; target: { kind: string } };
  const add = (target: string, consumer: string, ...args: string[]) => f.json<Watch>("watch", "add", target, "--consumer", consumer, ...args);
  const list = (consumer: string, ...args: string[]) => f.json<Watch[]>("watch", "list", "--consumer", consumer, ...args);

  for (const flags of [["all,ci"], ["all", "--events", "all"]]) {
    await assert.rejects(add(pr, "invalid", "--events", ...flags), /use --events all by itself/);
  }
  for (const target of [issue, "acme/demo#2"]) {
    await assert.rejects(add(target, "invalid", "--events", "ci"), /issues\/2: ci; allowed groups: comments, state, reactions/);
    await assert.rejects(add(target, "invalid", "--events", "comments,reviews"), /issues\/2: reviews; allowed groups: comments, state, reactions/);
  }
  assert.deepEqual(await list("invalid"), []);

  const broad = await add("acme/demo#1", "broad");
  assert.equal(broad.target.kind, "pull");
  assert.deepEqual(broad.groups, prGroups);
  const alias = await add("https://github.com/acme/demo/issues/1", "broad", "--events", "all");
  assert.equal(alias.id, broad.id, "the alias resolves to the same watch");
  assert.deepEqual(alias.groups, prGroups);
  assert.match(await f.cli("watch", "list", "--consumer", "broad"), /events: comments, reviews, ci, state, conflicts, reactions/);

  const numberedIssue = await add("acme/demo#2", "issue");
  assert.equal(numberedIssue.target.kind, "issue");
  assert.deepEqual(numberedIssue.groups, issueGroups);
  assert.deepEqual((await add(issue, "issue", "--events", "all")).groups, issueGroups);
  await assert.rejects(add(issue, "issue", "--events", "ci"), /allowed groups: comments, state, reactions/);
  assert.deepEqual((await list("issue"))[0].groups, issueGroups);

  const original = await add(pr, "ci", "--ttl", "30m");
  const ci = await add(pr, "ci", "--events", "ci", "--ttl", "10m", "--until", "expiry");
  assert.deepEqual(ci.groups, ["ci"]);
  assert.equal(ci.id, original.id);
  assert.equal(ci.registered_at, original.registered_at);
  assert.equal(ci.expires_at, original.expires_at);
  assert.equal(ci.until, "terminal");
  const retry = await add(pr, "ci");
  assert.equal(retry.id, ci.id);
  assert.deepEqual(retry.groups, ["ci"]);
  assert.deepEqual((await list("ci"))[0].groups, ["ci"]);

  const coverage = async () => (await f.status()).coverage.find(row => row.target === pr)!;
  const ready = await eventually(coverage, row => row?.last_ok_at === epoch);
  const next = ready.next_poll_at;
  const target = f.target(1);
  target.timeline = [comment(1, next - 1)];
  target.checks = [check(1, "FAILURE", next - 1)];
  await f.time(next);
  const events = await eventually(() => f.inbox("broad"), rows => rows.length === 2);
  assert.deepEqual(events.map(row => row.kind).sort(), ["check_failed", "comment_created"]);
  const inbox = await f.inbox("ci");
  assert.deepEqual(inbox.map(row => row.kind), ["check_failed"]);

  const restored = await add(pr, "ci", "--events", "all");
  assert.equal(restored.id, ci.id);
  assert.equal(restored.expires_at, ci.expires_at);
  assert.deepEqual(restored.groups, prGroups);
  assert.deepEqual(await f.inbox("ci"), inbox, "updating a watch doesn't alter its inbox");
  const closeAt = (await coverage()).next_poll_at;
  Object.assign(target, { state: "CLOSED", closedAt: iso(closeAt - 1) });
  await f.time(closeAt);
  await f.waitForStatus(status => status.active_watches === 1);
  assert.equal((await list("ci", "--history"))[0].end_reason, "closed");
  const ended = (await list("broad", "--history"))[0];
  assert.equal(ended.end_reason, "closed");
  assert.equal(ended.expires_at, next - 1 + 7 * 86_400, "terminal events don't renew the watch");
  assert((await f.inbox("broad")).some(row => row.kind === "closed"));
  const after = await f.inbox("ci");
  assert.deepEqual(after.map(row => row.kind).sort(), ["check_failed", "closed"], "restoring defaults doesn't replay the previously filtered comment");
  assert.deepEqual(after.find(row => row.kind === "check_failed"), inbox[0]);
});

test("default PR watches expire after seven quiet days, even with filtered activity", timed, async t => {
  const f = await fixture(t);
  const daemon = f.trackChild(spawn(cliPath, ["service", "run"], { env: f.env, stdio: "ignore" }));
  const exited = once(daemon, "exit");
  void exited.catch(() => {}); // Readiness reports early spawn failures with fixture context.
  await f.waitForDaemonReady({ child: daemon });
  const day = 86_400;
  const deadline = epoch + 7 * day;
  const pr = "https://github.com/acme/demo/pull/1";
  const issue = "https://github.com/acme/demo/issues/2";
  const list = async (consumer: string) => (await f.json<{ expires_at: number; end_reason: string | null }[]>(
    "watch", "list", "--consumer", consumer, "--history",
  ))[0];
  const rolling = await f.add(1, "rolling", "--events", "ci");
  const fixed = await f.add(1, "fixed", "--ttl", "7d");
  const quiet = await f.add(3, "quiet");
  const issueWatch = await f.add(2, "issue");
  for (const watch of [rolling, fixed, quiet, issueWatch]) assert.equal(watch.expires_at, deadline);
  await f.waitForStatus(s => s.active_watches === 4 && s.coverage.every(c => c.last_ok_at === epoch));

  const activity = epoch + 6 * day;
  const poll = activity + 10;
  f.target(1).timeline = [comment(1, activity)];
  f.target(2).timeline = [comment(2, activity)];
  await f.time(poll);
  const { next_poll_at: next } = await f.waitForPoll(pr, poll);
  await f.waitForPoll(issue, poll);
  const renewed = activity + 7 * day;
  assert.equal((await list("rolling")).expires_at, renewed);
  assert.equal((await list("fixed")).expires_at, deadline);
  assert.equal((await list("issue")).expires_at, deadline);
  assert.deepEqual(await f.inbox("rolling"), [], "filtered activity is not delivered");
  assert.equal((await f.inbox("fixed")).length, 1);
  assert.equal((await f.inbox("issue")).length, 1);
  const repeated = await f.add(1, "rolling", "--ttl", "7d");
  assert.equal(repeated.id, rolling.id);
  assert.equal(repeated.expires_at, renewed);

  await f.time(next);
  await f.waitForPoll(pr, next);
  assert.equal((await list("rolling")).expires_at, renewed, "polling overlap doesn't renew again");
  await f.time(deadline);
  await f.waitForStatus(s => s.active_watches === 1);
  for (const consumer of ["fixed", "quiet", "issue"]) assert.equal((await list(consumer)).end_reason, "expired");
  assert.equal((await list("rolling")).end_reason, null);

  const push = epoch + 12 * day;
  f.target(1).head = "new-head";
  await f.time(push);
  await f.waitForPoll(pr, push);
  assert.equal((await list("rolling")).expires_at, push + 7 * day);
  assert.deepEqual(await f.inbox("rolling"), [], "the push renews the CI-only watch without notifying it");
  await f.time(push + 7 * day);
  // Do not poll the control socket while the idle listener is being closed.
  assert.deepEqual(await exited, [0, null]);
  assert.equal((await f.status()).running, false);
  assert.equal((await list("rolling")).end_reason, "expired");
});

test("concurrent first adds share polling, and durable replay outlives active watches", timed, async t => {
  const f = await fixture(t);
  assert.equal((await f.status()).running, false);
  assert.equal(await f.cli("events", "inbox", "--json"), "[]\n");
  assert.equal(f.requestLog.length, 0);
  const [a, b] = await Promise.all([f.add(1, "pi:a"), f.add(1, "pi:b")]);
  assert.notEqual(a.id, b.id);
  assert.equal((await f.add(1, "pi:a", "--ttl", "1s")).expires_at, a.expires_at);
  assert.equal(a.expires_at, epoch + 7 * 86_400);
  const ready = await f.waitForStatus(s => s.active_watches === 2 && s.coverage[0].last_ok_at === epoch);
  assert.equal(ready.targets, 1);
  assert.equal(f.requestLog.filter(q => q.query === "Identity").length, 1);
  const live = follower(f.env, "pi:a");
  t.after(() => { live.child.kill(); });
  const at = ready.coverage[0].next_poll_at;
  f.target(1).timeline = [comment(1, epoch + 1)];
  await f.time(at);
  const [event] = await eventually(() => live.rows, rows => rows.length === 1);
  assert.equal(event.consumer, "pi:a");
  assert.equal(event.kind, "comment_created");
  const [other] = await f.inbox("pi:b");
  assert.equal(other.event_id, event.event_id);
  assert.notEqual(other.id, event.id);
  assert.deepEqual(f.requestLog.filter(q => q.query === "Poll" && q.at === at).map(q => q.ids), [["target-1"]]);
  assert.deepEqual(await f.inbox("pi:other"), []);
  await assert.rejects(f.cli("events", "ack", String(other.id), "--consumer", "pi:a"), /not found for this consumer/);
  const meta = await f.json<{ body: string }>("events", "show", String(event.id), "--consumer", "pi:a");
  assert.match(meta.body, /Fixture review text/);
  await f.cli("watch", "remove", "https://github.com/acme/demo/issues/1", "--consumer", "pi:a");
  assert.deepEqual(await live.end, { code: 0, stderr: "" });
  // The process exits with this second follower connected and with unread deliveries.
  const last = follower(f.env, "pi:b");
  t.after(() => { last.child.kill(); });
  await eventually(() => last.rows, rows => rows.length === 1);
  await f.cli("watch", "remove", String(b.id), "--consumer", "pi:b");
  assert.deepEqual(await last.end, { code: 0, stderr: "" });
  await f.waitForStop();
  const requests = f.requestLog.length;
  const replay = await f.cli("events", "follow", "--consumer", "pi:b");
  assert.equal((JSON.parse(replay) as Delivery).id, other.id);
  await f.cli("events", "ack", String(other.id), "--consumer", "pi:b");
  await f.cli("events", "ack", String(other.id), "--consumer", "pi:b");
  assert.deepEqual(await f.inbox("pi:b"), []);
  assert.equal((await f.inbox("pi:b", "--history"))[0].acked, true);
  assert.equal(f.requestLog.length, requests);
  await f.time(at + 7 * 86_400 + 1);
  await eventually(f.inboxProbe("pi:a", "--history"), rows => rows.length === 0);
});

test("inbox snapshots bound freshness to one consumer without replaying or acknowledging", timed, async t => {
  const f = await fixture(t);
  const consumer = "claude:session-a";
  type Snapshot = { unread: number; cursor: number; active_watches: number; new_unread: number; paused: boolean };
  const snapshot = async (after?: number, key = consumer) => JSON.parse(await f.cli(
    "events", "snapshot", "--consumer", key, ...(after === undefined ? [] : ["--after", String(after)]),
  )) as Snapshot;
  const base = await snapshot();
  assert.deepEqual(base, { unread: 0, active_watches: 0, cursor: 0, new_unread: 0, paused: false });
  assert.equal(existsSync(join(f.dir, "watch.sqlite3")), false);
  assert.equal((await f.status()).running, false);
  await f.add(1, consumer);
  const polled = await f.waitForPoll("https://github.com/acme/demo/pull/1");
  f.target(1).checks = [check(1, "FAILURE", epoch + 1)];
  f.target(1).timeline = [comment(1, epoch + 1), {
    __typename: "PullRequestReview", id: "request-changes", state: "CHANGES_REQUESTED", submittedAt: iso(epoch + 2),
    url: "https://github.com/acme/demo/pull/1#pullrequestreview-1", author: { login: "reviewer" },
  }];
  await f.time(polled.next_poll_at);
  const live = await eventually(() => snapshot(base.cursor), data => data.unread === 3);
  assert.equal(live.new_unread, 3);
  assert.deepEqual(await snapshot(), { ...live, new_unread: 0 });
  assert.deepEqual(await snapshot(live.cursor), await snapshot());
  assert.deepEqual(await snapshot(undefined, "claude:session-b"), base);
  const running = await f.status();
  assert(running.pid);
  process.kill(running.pid, "SIGKILL");
  await f.waitForStop();
  const requests = f.requestLog.length;
  assert.deepEqual(await snapshot(), { ...live, new_unread: 0 });
  assert.equal((await f.status()).running, false, "a snapshot must not revive an unpaused poller after a crash");
  assert.equal(f.requestLog.length, requests);

  await f.cli("service", "start");
  await f.cli("watch", "remove", "https://github.com/acme/demo/pull/1", "--consumer", consumer);
  await f.waitForStop();
  assert.deepEqual(await snapshot(), { ...live, active_watches: 0, new_unread: 0 });
  assert.equal((await f.status()).running, false, "retained backlog must not revive a poller after idle exit");

  await f.cli("service", "start");
  const [read] = await f.inbox(consumer);
  await f.cli("events", "ack", String(read.id), "--consumer", consumer);
  assert.equal((await snapshot()).unread, 2);
  await f.cli("service", "stop");
  await f.waitForStop(true);
  assert.deepEqual(await snapshot(live.cursor), { ...base, unread: 2, cursor: live.cursor, paused: true });
  assert.equal((await f.status()).running, false);
});

test("partial timeline and check pages, legacy status, and same-head rerun", timed, async t => {
  const f = await fixture(t);
  const pr = f.target(1);
  pr.checks = Array.from({ length: 155 }, (_, i) => check(i, i === 148 ? "FAILURE" : "SUCCESS", epoch - 60));
  pr.checks[2] = legacy(2, "ERROR", epoch - 60);
  await Promise.all([f.add(1, "runner"), f.add(2, "other")]);
  const loaded = await f.waitForStatus(s => s.targets === 2 && s.coverage.every(row => row.last_ok_at && !row.ci_paging));
  const url = "https://github.com/acme/demo/pull/1";
  const count = () => f.requestLog.filter(request => request.query === "CheckPages").length;
  assert.equal(count(), 2);
  assert.deepEqual(await f.inbox("runner"), []); // Old failures seed state but don't notify.
  let at = Math.max(...loaded.coverage.map(row => row.next_poll_at));
  f.badTimeline.add(pr.id);
  f.badCheckPage.add("commit-1");
  f.target(2).timeline = [comment(2, at - 2)];
  pr.checks[151] = check(151, "FAILURE", at - 2);
  pr.checks[2] = legacy(2, "SUCCESS", at - 2);
  // Simulate both a rejected detail query and an unrelated target succeeding in the same batch.
  await f.time(at + 180);
  const degraded = await f.waitForStatus(s => s.coverage.some(row => row.target === url && row.base_error && row.ci_error));
  assert.equal((await f.inbox("other")).length, 1);
  assert.deepEqual(await f.inbox("runner"), []); // Missing continuation is not evidence of recovery.
  assert.match(degraded.coverage.find(row => row.target === url)!.base_error!, /timeline unavailable/);
  assert(count() >= 3);
  at = f.now + 61;
  f.badCheckPage.clear();
  await f.time(at);
  const notices = await eventually(f.inboxProbe("runner"), rows => rows.length === 2);
  assert.deepEqual(new Set(notices.map(row => row.kind)), new Set(["check_failed", "check_recovered"]));
  assert.equal(notices.find(row => row.kind === "check_failed")!.details.name, "job-151");
  // Fix the timeline; the next normal poll picks up a new success on the same SHA.
  f.badTimeline.clear();
  const next = (await f.status()).coverage.find(row => row.target === url)!.next_poll_at;
  pr.checks[151] = check(151, "SUCCESS", next - 1);
  // Deeper slots also get a full scan when the count summary hasn't changed.
  await f.time(Math.max(next, at + 180));
  const recovered = await eventually(f.inboxProbe("runner"), rows => rows.some(row => row.kind === "check_recovered" && row.details.name === "job-151"));
  assert.equal(recovered.length, 3);
  assert.equal(pr.head, "head-1");
});

test("timeline pages, delayed draft review, old-thread reply and lifecycle reconciliation", timed, async t => {
  const f = await fixture(t);
  const pr = f.target(1);
  await Promise.all([f.add(1, "always", "--until", "expiry"), f.add(1, "terminal"), f.add(1, "merge", "--until", "merged")]);
  const ready = await f.waitForStatus(s => s.active_watches === 3 && s.coverage[0].last_ok_at === epoch);
  const first = ready.coverage[0].next_poll_at;
  pr.timeline = Array.from({ length: 21 }, (_, i) => comment(i + 1, epoch + 1));
  pr.timeline.push({ __typename: "PullRequestReview", id: "draft", state: "PENDING", createdAt: iso(epoch + 1) });
  await f.time(first);
  await eventually(f.inboxProbe("always"), rows => rows.length === 21);
  assert.equal(f.requestLog.filter(row => row.at === first && row.query === "Poll").length, 2);

  // Not in the timeline (simulating an old draft); the review safety sweep sees its submission.
  const submitted = epoch + 300;
  const review = { id: "draft", state: "CHANGES_REQUESTED", submittedAt: iso(submitted) };
  const row = (id: string, published: number, parent?: string) => ({ node_id: id, updated_at: iso(published), node: {
    id, createdAt: iso(epoch - 1000), publishedAt: iso(published), path: "src/lib.rs", originalLine: 42,
    url: `https://github.com/acme/demo/pull/1#${id}`, replyTo: parent ? { id: parent } : null, pullRequestReview: review,
  } });
  pr.reviews.push({ node_id: "draft", submitted_at: iso(submitted), state: "CHANGES_REQUESTED" });
  pr.inline.push({ ...row("original", submitted), updated_at: iso(epoch - 1000) });
  f.badReview.add("draft");
  await f.time(epoch + 601);
  const waiting = await f.waitForStatus(s => !!s.coverage[0]?.hydrate_error);
  assert((await f.inbox("always")).some(row => row.kind === "review_submitted"));
  assert(!(await f.inbox("always")).some(row => row.kind === "review_comment_created"));
  // Failed hydration must survive a restart even after the review itself is committed.
  process.kill(waiting.pid!, "SIGKILL");
  await f.waitForStop();
  f.badReview.clear();
  await f.time(epoch + 662);
  await f.cli("service", "start");
  const detailed = await eventually(f.inboxProbe("always"), rows => rows.length === 23);
  const submission = detailed.find(row => row.kind === "review_submitted")!;
  assert.equal(submission.details.verdict, "CHANGES_REQUESTED");
  const original = detailed.find(row => row.kind === "review_comment_created")!;
  assert.equal(original.details.review_id, submission.details.review_id);
  assert.equal(original.source_at, submitted);
  assert.equal((await f.status()).active_watches, 3);

  pr.inline.push(row("reply", epoch + 1000, "original"));
  pr.timeline.push({ __typename: "ReviewDismissedEvent", id: "dismissal", review: { id: "draft" },
    createdAt: iso(epoch + 950), previousReviewState: "CHANGES_REQUESTED" });
  pr.state = "CLOSED";
  pr.closedAt = iso(epoch + 1100);
  pr.timeline.push({ __typename: "ClosedEvent", createdAt: pr.closedAt });
  await f.time(epoch + 1205);
  await f.waitForStatus(s => s.active_watches === 2);
  const closed = await f.inbox("terminal");
  assert.ok(closed.some(row => row.kind === "review_dismissed"));
  assert.equal(closed.filter(row => row.kind === "closed").length, 1);
  assert.equal(closed.find(row => row.details.comment_id === "reply")?.details.parent_comment_id, "original");

  pr.state = "OPEN";
  pr.closedAt = undefined;
  pr.timeline.push({ __typename: "ReopenedEvent", createdAt: iso(epoch + 1230) });
  await f.time(epoch + 1235);
  await eventually(f.inboxProbe("merge"), rows => rows.some(row => row.kind === "reopened"));
  assert.equal((await f.inbox("terminal")).length, closed.length);
  pr.state = "MERGED";
  pr.closedAt = pr.mergedAt = iso(epoch + 1250);
  pr.timeline.push({ __typename: "ClosedEvent", createdAt: pr.mergedAt }, { __typename: "MergedEvent", createdAt: pr.mergedAt });
  await f.time(epoch + 1270);
  await f.waitForStatus(s => s.active_watches === 1);
  const merged = await f.inbox("merge");
  assert.equal(merged.filter(row => row.kind === "merged").length, 1);
  assert.equal(merged.filter(row => row.kind === "closed").length, 1);
  // The post-restart terminal sweeps reused the same review representation.
  assert.ok(f.notModified > 0);
});

test("marking a draft ready delivers one nonterminal state notice", timed, async t => {
  const f = await fixture(t);
  await Promise.all([
    f.add(1, "lifecycle", "--events", "state"),
    f.add(1, "checks", "--events", "ci"),
  ]);
  const first = await f.waitForStatus(s => s.active_watches === 2 && s.coverage[0].last_ok_at === epoch);
  const at = first.coverage[0].next_poll_at;
  const url = "https://github.com/acme/demo/pull/1#event-42";
  f.target(1).timeline.push({ __typename: "ReadyForReviewEvent", id: "ready-42",
    createdAt: iso(at - 1), url, actor: { login: "octocat" } });
  await f.time(at);
  const [notice] = await eventually(f.inboxProbe("lifecycle"), rows => rows.length === 1);
  assert.equal(notice.kind, "ready_for_review");
  assert.deepEqual(notice.details, { url, author: "octocat" });
  const next = (await f.status()).coverage[0].next_poll_at;
  await f.time(next);
  const status = await f.waitForStatus(s => s.coverage[0].last_ok_at === next);
  assert.equal(status.active_watches, 2);
  assert.deepEqual((await f.inbox("lifecycle")).map(row => row.id), [notice.id]);
  assert.deepEqual(await f.inbox("checks"), []);
});

test("authentication, explicit stop, stale socket, and rate-limit retry", timed, async t => {
  const f = await fixture(t);
  f.setUnavailable(true);
  await assert.rejects(f.add(2, "local"), /Bad credentials/);
  assert.equal((await f.status()).active_watches, 0);
  f.setUnavailable(false);
  await f.add(2, "local");
  const status = await f.waitForStatus(s => s.active_watches === 1 && s.coverage[0].last_ok_at === epoch);
  assert.ok(status.pid);
  // An abrupt exit leaves the filesystem socket behind and the watch committed.
  process.kill(status.pid, "SIGKILL");
  await f.waitForStop();
  const resumed = await f.json<{ pid: number }>("service", "start");
  assert(Number.isSafeInteger(resumed.pid) && resumed.pid > 0);
  assert.notEqual(resumed.pid, status.pid);
  f.throttleNext();
  await f.time(epoch + 31);
  const limited = await f.waitForStatus(s => s.rate?.paused_until != null && s.coverage[0].base_error != null);
  assert.ok(limited.rate!.paused_until! >= epoch + 161);
  const attempts = f.requestLog.length;
  await f.time(epoch + 110);
  await f.waitForStatus(s => s.coverage[0].next_poll_at > epoch + 110);
  assert.equal(f.requestLog.length, attempts);
  await f.time(epoch + 182);
  await f.waitForStatus(s => s.coverage[0].last_ok_at === epoch + 182);
  await f.cli("service", "stop");
  await f.waitForStop(true);
  assert.equal(await f.cli("events", "follow"), "");
  assert.equal((await f.status()).running, false);
  f.setActor("different-fixture-viewer");
  await assert.rejects(f.add(4, "local"), /belongs to another GitHub account/);
});

test("a terminal watch retires after the bounded final window even when a surface stays partial", timed, async t => {
  const f = await fixture(t);
  const item = f.target(2);
  await f.add(2, "owner");
  const ready = await f.waitForStatus(s => s.coverage[0]?.last_ok_at === epoch);
  const at = ready.coverage[0].next_poll_at;
  f.badTimeline.add(item.id);
  item.state = "CLOSED";
  item.closedAt = iso(at - 1);
  await f.time(at);
  await eventually(f.inboxProbe("owner"), rows => rows.some(row => row.kind === "closed"));
  assert.equal((await f.status()).active_watches, 1); // Still trying to complete the timeline.
  await f.time(at + 61);
  await f.waitForStatus(s => s.active_watches === 0);
  const [ended] = await f.json<Array<{ end_reason: string; final_incomplete: boolean }>>("watch", "list", "--history", "--consumer", "owner");
  assert.equal(ended.end_reason, "closed");
  assert.equal(ended.final_incomplete, true);
});

for (const size of [30, 100]) {
  test(`${size} mixed targets fit 20-target batches and overlapping subscribers add no polls`, timed, async t => {
    const f = await fixture(t);
    for (let i = 1; i <= size; i += 20) {
      await Promise.all(Array.from({ length: Math.min(20, size - i + 1) }, (_, j) => f.add(i + j, "primary", "--ttl", "15m")));
    }
    await Promise.all([f.add(1, "extra", "--ttl", "15m"), f.add(size, "extra", "--ttl", "15m")]);
    await f.waitForStatus(s => s.targets === size && s.coverage.every(row => row.last_ok_at === epoch));
    if (size === 100) await assert.rejects(f.add(size + 1, "extra"), /100 distinct targets/);
    await f.time(epoch + 245);
    const normal = await f.waitForStatus(s => s.coverage.length === size && s.coverage.every(row => row.last_ok_at === epoch + 245));
    assert(normal.coverage.every(row => row.next_poll_at === epoch + 305));
    for (let i = 1; i <= size; i++) f.target(i).timeline.push(comment(i, epoch + 246));
    const due = epoch + 305;
    await f.time(due);
    const expected = Array.from({ length: size }, (_, i) =>
      `https://github.com/acme/demo/${i % 2 === 0 ? "pull" : "issues"}/${i + 1}`);
    await waitForDoctor(async remaining => {
      const coverage = new Map((await f.status(remaining)).coverage?.map(row => [row.target, row.last_ok_at]));
      return expected.filter(target => coverage.get(target) !== due)
        .map(target => ({ target, last_ok_at: coverage.get(target) ?? null }));
    }, missing => missing.length === 0, { condition: `all ${size} target polls to commit at ${due}` });
    const arrivals = await f.inbox("primary");
    const seen = new Set(arrivals.map(row => row.target_url));
    assert.deepEqual(expected.filter(target => !seen.has(target)), [], "Missing deliveries after committed polls");
    assert.equal(arrivals.length, size);
    const lags = arrivals.map(row => {
      assert(row.source_at !== null);
      return row.observed_at - row.source_at;
    }).sort((a, b) => a - b);
    assert(lags[Math.ceil(size * .95) - 1] <= 90);
    const batches = f.requestLog.filter(row => row.at === epoch + 305 && row.query === "Poll");
    assert.equal(batches.length, Math.ceil(size / 20));
    assert.equal(batches.flatMap(row => row.ids).length, size);
    assert.equal(new Set(batches.flatMap(row => row.ids)).size, size);
    assert.equal((await f.inbox("extra")).length, 2);
    t.diagnostic(`${size} targets: ${batches.length} base queries in a normal cycle; simulated p95 queue lag ${lags[Math.ceil(size * .95) - 1]} s`);
    await f.time(epoch + 901);
    await f.waitForStatus(s => s.active_watches === 0);
    assert.equal(f.requestLog.filter(row => row.at === epoch + 901).length, 0);
  });
}

test("checks_passed emits once on pending-to-green, skips historical green, and handles reruns, new heads, and recovery", timed, async t => {
  const f = await fixture(t);
  const prUrl = "https://github.com/acme/demo/pull/1";
  const oldPrUrl = "https://github.com/acme/demo/pull/3";
  const pr = f.target(1);
  const oldPr = f.target(3);
  pr.checks = [pendingCheck(1, epoch - 5), pendingCheck(2, epoch - 5)];
  oldPr.checks = [check(1, "SUCCESS", epoch - 120), check(2, "SUCCESS", epoch - 60)];
  await Promise.all([f.add(1, "ci"), f.add(3, "historical")]);
  const initial = await f.waitForStatus(s => s.targets === 2 && s.coverage.every(row => row.last_ok_at === epoch));
  assert.deepEqual(await f.inbox("historical"), [], "already-green historical PR does not spam checks_passed");
  assert.deepEqual(await f.inbox("ci"), []);

  // Pending -> green emits exactly 1 rollup checks_passed event.
  let at = initial.coverage.find(row => row.target === prUrl)!.next_poll_at;
  pr.checks = [check(1, "SUCCESS", at - 5), check(2, "SUCCESS", at - 1)];
  await f.time(at);
  const firstGreen = await eventually(f.inboxProbe("ci"), rows => rows.length === 1);
  assert.equal(firstGreen[0].kind, "checks_passed");
  assert.deepEqual(firstGreen[0].details, {
    head_sha: "head-1",
    check_count: 2,
    passed_count: 2,
    completed_at: at - 1,
  });
  assert.match(await f.cli("events", "inbox", "--consumer", "ci"), /all checks passed \(2 passed\)/);

  // Steady-state green polls do not duplicate checks_passed.
  at = (await f.waitForPoll(prUrl, at)).next_poll_at;
  await f.time(at);
  await f.waitForPoll(prUrl, at);
  assert.equal((await f.inbox("ci")).length, 1);

  // Rerun: passed -> pending -> passed emits checks_passed once on the new green transition.
  at = (await f.waitForPoll(prUrl, at)).next_poll_at;
  pr.checks = [check(1, "SUCCESS", at - 10), pendingCheck(2, at - 2)];
  await f.time(at);
  await f.waitForPoll(prUrl, at);
  assert.equal((await f.inbox("ci")).length, 1);

  at = (await f.waitForPoll(prUrl, at)).next_poll_at;
  pr.checks = [check(1, "SUCCESS", at - 10), { ...check(2, "SUCCESS", at - 1), id: "check-2-rerun" }];
  await f.time(at);
  const afterRerun = await eventually(f.inboxProbe("ci"), rows => rows.length === 2);
  assert.equal(afterRerun[1].kind, "checks_passed");
  assert.equal(afterRerun[1].details.completed_at, at - 1);

  // New head push: HeadChanged -> pending -> green emits checks_passed for the new SHA.
  at = (await f.waitForPoll(prUrl, at)).next_poll_at;
  pr.head = "a".repeat(64);
  pr.checks = [pendingCheck(10, at - 1)];
  await f.time(at);
  await eventually(f.inboxProbe("ci"), rows => rows.some(row => row.kind === "head_changed"));

  at = (await f.waitForPoll(prUrl, at)).next_poll_at;
  pr.checks = [check(10, "SUCCESS", at - 1)];
  await f.time(at);
  const afterPush = await eventually(f.inboxProbe("ci"), rows => rows.filter(row => row.kind === "checks_passed").length === 3);
  assert.equal(afterPush.at(-1)!.details.head_sha, "a".repeat(64));

  // Failed -> fixed -> green on the same SHA emits check_failed, then check_recovered + checks_passed.
  at = (await f.waitForPoll(prUrl, at)).next_poll_at;
  pr.checks = [{ ...check(10, "FAILURE", at - 1), id: "check-10-fail" }];
  await f.time(at);
  await eventually(f.inboxProbe("ci"), rows => rows.some(row => row.kind === "check_failed"));

  at = (await f.waitForPoll(prUrl, at)).next_poll_at;
  pr.checks = [{ ...check(10, "SUCCESS", at - 1), id: "check-10-pass" }];
  await f.time(at);
  const afterFix = await eventually(f.inboxProbe("ci"), rows => rows.filter(row => row.kind === "checks_passed").length === 4);
  assert(afterFix.some(row => row.kind === "check_recovered"));
  assert.equal(afterFix.filter(row => row.kind === "checks_passed").length, 4);
  assert.deepEqual(await f.inbox("historical"), [], "historical PR stays quiet across steady-state polls");
  assert.equal(f.requestLog.filter(row => row.at >= epoch && row.query !== "Poll" && row.query !== "Resolve" && row.query !== "Identity" && row.query !== "reviews" && row.query !== "comments").length, 0);
  void oldPrUrl;
});

test("reaction_added lazily hydrates PR body and recent comment reactions with zero steady-state hydration requests", timed, async t => {
  const f = await fixture(t);
  const prUrl = "https://github.com/acme/demo/pull/1";
  const pr = f.target(1);
  // Pre-existing reactions on PR body and an older comment before registration.
  pr.reactions = [reaction("r-old-pr", "EYES", epoch - 120, "preexisting")];
  const oldComment = comment(10, epoch - 120);
  pr.timeline = [oldComment];
  pr.commentReactions.set(oldComment.id, [reaction("r-old-c", "THUMBS_UP", epoch - 100, "preexisting")]);

  await Promise.all([
    f.add(1, "default"),
    f.add(1, "no-reactions", "--events", "comments,reviews,ci,conflicts,state"),
  ]);
  const initial = await f.waitForPoll(prUrl, epoch);
  assert.deepEqual(await f.inbox("default"), []);
  assert.equal(f.requestLog.filter(row => row.query === "Reactions").length, 0, "baseline poll issues 0 reaction hydration requests");

  // Steady-state poll with unchanged reaction counts issues 0 hydration requests.
  let at = initial.next_poll_at;
  await f.time(at);
  const steady = await f.waitForPoll(prUrl, at);
  assert.equal(f.requestLog.filter(row => row.query === "Reactions").length, 0, "steady-state poll issues 0 reaction hydration requests");
  assert.deepEqual(await f.inbox("default"), []);

  // Adding THUMBS_UP on PR body triggers lazy hydration and delivers reaction_added.
  at = steady.next_poll_at;
  pr.reactions.push(reaction("r-new-pr", "THUMBS_UP", at - 1, "chatgpt-codex-connector[bot]"));
  await f.time(at);
  const prEvents = await eventually(f.inboxProbe("default"), rows => rows.some(row => row.kind === "reaction_added"));
  assert.equal(prEvents.length, 1);
  assert.deepEqual(prEvents[0].details, {
    subject_kind: "pull_request",
    subject_id: pr.id,
    subject_url: prUrl,
    content: "THUMBS_UP",
    author: "chatgpt-codex-connector[bot]",
  });
  assert.equal(f.requestLog.filter(row => row.query === "Reactions").length, 1);
  assert.deepEqual(await f.inbox("no-reactions"), [], "explicit --events filter excluding reactions drops reaction_added");
  assert.match(await f.cli("events", "inbox", "--consumer", "default"), /reaction added \(👍 by chatgpt-codex-connector\[bot\] on PR\)/);

  // Adding a new comment + THUMBS_UP reaction on that comment hydrates and delivers reaction_added with subject_kind: "comment".
  at = (await f.waitForPoll(prUrl, at)).next_poll_at;
  const triggerComment = {
    __typename: "IssueComment",
    id: "comment-codex",
    createdAt: iso(at - 3),
    url: `${prUrl}#issuecomment-999`,
    author: { login: "rwjblue" },
  };
  pr.timeline.push(triggerComment);
  pr.commentReactions.set(triggerComment.id, [reaction("r-new-c", "THUMBS_UP", at - 1, "chatgpt-codex-connector[bot]")]);
  await f.time(at);
  const afterComment = await eventually(
    f.inboxProbe("default"),
    rows => rows.filter(row => row.kind === "reaction_added").length === 2,
  );
  const commentReaction = afterComment.find(row => row.kind === "reaction_added" && row.details.subject_kind === "comment")!;
  assert.deepEqual(commentReaction.details, {
    subject_kind: "comment",
    subject_id: "comment-codex",
    subject_url: `${prUrl}#issuecomment-999`,
    content: "THUMBS_UP",
    author: "chatgpt-codex-connector[bot]",
  });
  assert.equal((await f.inbox("no-reactions")).map(row => row.kind).join(","), "comment_created");

  // Another steady-state poll issues 0 additional hydration requests and never replays pre-existing reactions.
  const hydrationsBefore = f.requestLog.filter(row => row.query === "Reactions").length;
  at = (await f.waitForPoll(prUrl, at)).next_poll_at;
  await f.time(at);
  await f.waitForPoll(prUrl, at);
  assert.equal(f.requestLog.filter(row => row.query === "Reactions").length, hydrationsBefore);
  assert.equal((await f.inbox("default")).filter(row => row.kind === "reaction_added").length, 2);
});
