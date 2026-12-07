import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { check, epoch, eventually, fixture } from "./github-fixture.ts";

const { bind } = createRequire(import.meta.url)("../packages/vscode/receiver.cjs") as {
  bind(key: string, observer: { onFresh(n: number): void; onStatus(s?: { unread: number }): void }): {
    watch(target: string): Promise<unknown>; attach(): Promise<void>; dispose(): void;
    refresh(): Promise<unknown>; call(...args: string[]): Promise<unknown>;
  };
};

test("editor windows isolate named inboxes and never acknowledge on display", { timeout: 25_000 }, async t => {
  const f = await fixture(t);
  for (const name of ["AGENT_PR_ALERTS_BIN", "AGENT_PR_ALERTS_STATE_DIR", "AGENT_PR_ALERTS_TEST_API", "AGENT_PR_ALERTS_TEST_CLOCK", "NO_PROXY"] as const) {
    const before = process.env[name];
    process.env[name] = f.env[name];
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  }
  const a = { notices: [] as number[], status: -1 };
  const b = { notices: [] as number[], status: -1 };
  function window(key: string, view: typeof a) {
    const receiver = bind(key, { onStatus: row => { view.status = row?.unread ?? -1; }, onFresh: count => view.notices.push(count) });
    t.after(() => receiver.dispose());
    return receiver;
  }
  const one = window("first-window", a);
  const two = window("second-window", b);
  await one.attach();
  await two.attach();
  await one.watch("https://github.com/acme/demo/pull/1");
  const status = await eventually(f.status, s => s.coverage[0]?.last_ok_at === epoch);
  f.target(1).checks = [check(1, "FAILURE", epoch + 1)];
  await f.time(status.coverage[0].next_poll_at);
  await eventually(() => a.notices.length, n => n === 1);
  assert.equal(a.status, 1);
  assert.equal(b.status, 0);
  assert.equal(b.notices.length, 0);
  const [delivery] = await f.inbox("first-window");
  assert.equal(delivery.kind, "check_failed");
  await one.call("events", "ack", String(delivery.id), "--json");
  await one.refresh();
  assert.equal(a.status, 0);
});
