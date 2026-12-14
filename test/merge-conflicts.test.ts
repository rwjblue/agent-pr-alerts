import assert from "node:assert/strict";
import { test } from "node:test";
import { comment, epoch, eventually, fixture, iso, type Delivery } from "./github-fixture.ts";

const kind = "merge_conflict_detected";
const url = "https://github.com/acme/demo/pull/1";
const timed = { timeout: 35_000 };

test("an already-conflicting PR alerts once per watch generation, not per subscriber", timed, async t => {
  const f = await fixture(t);
  f.target(1).mergeable = "CONFLICTING";
  await f.add(1, "original");
  const [first] = await eventually(f.inboxProbe("original"), rows => rows.length === 1);
  assert.equal(first.kind, kind);
  assert.equal(first.version, 1);
  assert.equal(first.target_url, url);
  assert.equal(first.source_at, null);
  assert.equal(first.observed_at, epoch);
  assert.deepEqual(first.details, { head_sha: "head-1" });
  assert.match(await f.cli("events", "inbox", "--consumer", "original"), /merge conflict detected/);
  const shown = await f.json<{ delivery: Delivery; body?: string }>("events", "show", String(first.id), "--consumer", "original");
  assert.deepEqual(shown, { delivery: first });

  await f.add(1, "late", "--events", "conflicts");
  assert.deepEqual(await f.inbox("late"), []);
  for (const consumer of ["original", "late"]) {
    await f.cli("watch", "remove", url, "--consumer", consumer);
  }
  await f.waitForStop();
  await f.add(1, "original");
  const notices = await eventually(f.inboxProbe("original"), rows => rows.length === 2);
  assert(notices.every(row => row.kind === kind && row.observed_at === epoch));
  assert.equal(new Set(notices.map(row => row.event_id)).size, 2);
});

test("conflict episodes survive inconclusive results and restarts, and can recur on the same head", timed, async t => {
  const f = await fixture(t);
  const pr = f.target(1);
  pr.mergeable = null;
  for (const [consumer, ...args] of [["default"], ["conflicts", "--events", "conflicts"], ["state", "--events", "state"]]) {
    await f.add(1, consumer, "--until", "expiry", ...args);
  }
  await f.add(2, "issue");
  await assert.rejects(f.add(2, "invalid", "--events", "conflicts"), /conflicts; allowed groups: comments, state, reactions/);
  await assert.rejects(f.cli("watch", "add", `acme/demo@${"a".repeat(40)}`, "--events", "conflicts"), /only support --events ci/);
  async function coverage(at?: number) {
    const matches = (row: Awaited<ReturnType<typeof f.status>>) =>
      row.coverage?.find(item => item.target === url && (at === undefined || item.last_ok_at === at));
    const row = await f.waitForStatus(row => matches(row) !== undefined,
      at === undefined ? `coverage of ${url}` : `poll of ${url} at ${at}`);
    return matches(row)!;
  }
  await coverage(epoch);
  assert.deepEqual(await f.inbox("default"), []);

  async function poll() {
    const next = (await coverage()).next_poll_at;
    await f.time(next);
    await coverage(next);
    return next;
  }
  async function conflicts() {
    return (await f.inbox("conflicts")).map(row => row.event_id);
  }

  pr.mergeable = "MERGEABLE";
  await poll();
  // Simulate GitHub reporting a base-only conflict: the head is unchanged.
  pr.mergeable = "CONFLICTING";
  const firstAt = await poll();
  const [first] = await f.inbox("conflicts");
  assert.equal(first.kind, kind);
  assert.equal(first.observed_at, firstAt);
  assert.deepEqual(await conflicts(), [first.event_id]);
  assert.deepEqual((await f.inbox("default")).map(row => row.event_id), [first.event_id]);
  assert.deepEqual(await f.inbox("state"), []);
  assert.deepEqual(await f.inbox("issue"), []);
  await poll();
  assert.deepEqual(await conflicts(), [first.event_id]);

  // An error on mergeability must not suppress unrelated timeline facts or clear the latch.
  f.badMergeability.add(pr.id);
  pr.mergeable = "MERGEABLE";
  pr.timeline.push(comment(1, f.now + 1));
  await poll();
  assert((await f.inbox("default")).some(row => row.kind === "comment_created"));
  f.badMergeability.clear();
  pr.mergeable = "UNKNOWN";
  await poll();
  await f.cli("service", "stop");
  await f.waitForStop(true);
  await f.cli("service", "start");
  pr.mergeable = "CONFLICTING";
  await poll();
  assert.deepEqual(await conflicts(), [first.event_id]);

  pr.mergeable = "MERGEABLE";
  await poll();
  assert.deepEqual(await conflicts(), [first.event_id]); // No recovery event.
  pr.mergeable = "CONFLICTING";
  await poll();
  const second = (await f.inbox("conflicts")).find(row => row.event_id !== first.event_id)!;
  assert.equal(second.kind, kind);
  assert.deepEqual(second.details, first.details);
  pr.head = "new-head";
  await poll();
  assert.equal((await conflicts()).length, 2);
  assert.deepEqual((await f.inbox("state")).map(row => row.kind), ["head_changed"]);

  // An expiry watch survives closure. Terminal observations never alert;
  // on reopening, a confirmed conflict starts another open episode.
  pr.state = "CLOSED";
  pr.closedAt = iso(f.now + 1);
  await poll();
  assert.equal((await conflicts()).length, 2);
  pr.state = "OPEN";
  delete pr.closedAt;
  await poll();
  assert.equal((await conflicts()).length, 3);
});
