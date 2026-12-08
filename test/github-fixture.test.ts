import assert from "node:assert/strict";
import { test } from "node:test";
import { eventually, waitForDoctor } from "./github-fixture.ts";

test("a probe at the deadline preserves the last successful observation", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let attempts = 0;
  await assert.rejects(eventually(remaining => {
    if (++attempts === 1) return { phase: "old" };
    now += remaining;
    throw Object.assign(new Error("probe killed"), { timedOut: true });
  }, row => row.phase === "new", { timeout: 100, condition: "replacement" }),
  /Timed out waiting for replacement; last value: \{"phase":"old"\}/);
  assert.equal(attempts, 2);
});

test("an earlier probe timeout fails instead of being treated as readiness", async t => {
  t.mock.method(performance, "now", () => 0);
  const error = Object.assign(new Error("probe killed early"), { timedOut: true });
  await assert.rejects(eventually(() => { throw error; }, Boolean), err => err === error);
});

test("waiting for doctor retries only the read-only hello deadline", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const transient = Object.assign(new Error("doctor failed"), {
    stderr: "agent-pr-alerts: service status unavailable: deadline has elapsed\n",
  });
  const budgets: number[] = [];
  const observed = await waitForDoctor(async remaining => {
    budgets.push(remaining);
    if (budgets.length === 1) {
      now = 500;
      throw transient;
    }
    return { ready: true };
  }, row => row.ready, { timeout: 900, condition: "ready doctor" });
  assert.deepEqual(budgets, [900, 400]);
  assert.deepEqual(observed, { ready: true });

  const unrelated = Object.assign(new Error("doctor failed"), {
    stderr: "agent-pr-alerts: service status unavailable: unexpected hello frame",
  });
  await assert.rejects(waitForDoctor(async () => { throw unrelated; }, Boolean, { condition: "ready doctor" }),
    err => err === unrelated);
});
