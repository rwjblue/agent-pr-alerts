import assert from "node:assert/strict";
import { test } from "node:test";
import { makeServer } from "../src/server.ts";
import type { Snapshot } from "../src/client.ts";
import type { Status } from "../src/rpc.ts";

type Input = { sessionID: string };
const one = "ses_one";
const two = "ses_two";
const abort = () => ({ signal: new AbortController().signal });

test("OpenCode shares concurrent passive reads and scopes them to saved chats in its location", async () => {
  const rows = new Map([[one, { cursor: 9, unread: 2, paused: true }], [two, { cursor: 7, unread: 1, paused: false }]]);
  const reads = new Map<string, number>();
  let signal: AbortSignal | undefined;
  let status!: (input: Input, call: ReturnType<typeof abort>) => Promise<Status>;
  let disposed = false;
  let unblocked!: () => void;
  const barrier = new Promise<void>(resolve => { unblocked = resolve; });
  const plugin = makeServer(async (id, requestSignal) => {
    reads.set(id, (reads.get(id) ?? 0) + 1);
    signal = requestSignal;
    await barrier;
    return rows.get(id) satisfies Snapshot | undefined ?? { cursor: 0, unread: 0, paused: false };
  });
  const cleanup = await plugin.setup({
    location: { project: { id: "prj_one" }, directory: "/scratch" },
    session: {
      get: async ({ sessionID }: Input) => ({
        projectID: sessionID === "ses_other_project" ? "prj_other" : "prj_one",
        location: { directory: "/scratch" },
        time: { archived: sessionID === "ses_archived" ? 1 : undefined },
      }),
      synthetic: async () => { assert.fail("Passive plugin attempted a wake"); },
    },
    rpc: { register: async (_definition: unknown, handlers: { status: typeof status; visit?: unknown }) => {
      assert.equal(handlers.visit, undefined, "there is no wake admission RPC");
      status = handlers.status;
      return { dispose: () => { disposed = true; } };
    } },
    tool: { transform: async () => ({ dispose: () => {} }) },
  } as never);
  try {
    const requests = [one, one, two].map(sessionID => status({ sessionID }, abort()));
    await Promise.resolve();
    await Promise.resolve();
    unblocked();
    const [a, duplicate, b] = await Promise.all(requests);
    assert.deepEqual(a, { unread: 2, cursor: 9, paused: true, text: "" });
    assert.deepEqual(duplicate, a);
    assert.deepEqual(b, { unread: 1, cursor: 7, paused: false, text: "" });
    assert.equal(reads.get(one), 1);
    assert.equal(reads.get(two), 1);

    for (const sessionID of ["ses_other_project", "ses_archived", "arbitrary"]) {
      assert.match((await status({ sessionID }, abort())).text, /unavailable/);
      assert(!reads.has(sessionID));
    }
  } finally { await cleanup?.(); }
  assert.equal(disposed, true);
  assert.equal(signal?.aborted, true);
});
