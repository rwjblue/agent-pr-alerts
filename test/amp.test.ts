import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlugin } from "../packages/amp/index.ts";
import { eventually } from "./github-fixture.ts";

test("Amp passively addresses the current saved thread and cancels stale notifications", async () => {
  const notices: string[] = [];
  let starting: (event: { thread: { id: string } }, ctx: Record<string, unknown>) => void;
  let dispose: () => void;
  let first: AbortSignal | undefined;
  let unblock: (row: { unread: number; cursor: number; paused: boolean }) => void;
  const initial = new Promise<{ unread: number; cursor: number; paused: boolean }>(resolve => { unblock = resolve; });
  createPlugin(async (id, _cursor, signal) => {
    if (id === "T-first") { first = signal; return initial; }
    return { unread: 2, cursor: 4, paused: false };
  }, 25)({
    system: { executor: { kind: "local" } },
    on: (_key: string, handler: typeof starting) => { starting = handler; },
    onDispose: (handler: typeof dispose) => { dispose = handler; },
    registerCommand: () => {},
  } as never);
  function open(id: string) {
    const thread = { id, appendUserMessage: () => assert.fail("Passive notice attempted a wake") };
    starting({ thread }, { thread, ui: { notify: async (s: string) => { notices.push(s); } } });
  }
  try {
    open("T-first");
    open("T-second");
    assert(first?.aborted);
    unblock!({ unread: 5, cursor: 9, paused: false });
    await eventually(() => notices.length, length => length === 1);
    assert.match(notices[0], /amp:T-second · 2 unread/);
  } finally { dispose!(); }
});
