import assert from "node:assert/strict";
import { test } from "node:test";
import { makeServer } from "../src/server.ts";
import type { Snapshot } from "../src/client.ts";
import type { Status } from "../src/rpc.ts";

type Input = { sessionID: string; view: string; idle: boolean; leave: boolean };
const one = "ses_one";
const two = "ses_two";
const abort = () => ({ signal: new AbortController().signal });

test("OpenCode wakes the displayed chat once, without steering or overriding tools", async () => {
  let cursor = 9;
  let paused = false;
  let signal: AbortSignal | undefined;
  let status!: (input: Input, call: ReturnType<typeof abort>) => Promise<Status>;
  let disposed = false;
  let gate: Promise<void> | undefined;
  const submissions: { sessionID: string; text: string; delivery: string }[] = [];
  const store = new Map<string, unknown>();
  const plugin = makeServer(async (id, requestSignal, after): Promise<Snapshot> => {
    signal = requestSignal;
    await gate;
    return id === one ? { cursor, unread: 2, paused, new_unread: after !== undefined && after < cursor ? 1 : 0 } :
      { cursor: 0, unread: 0, paused: false, new_unread: 0 };
  });
  const cleanup = await plugin.setup({
    location: { project: { id: "prj_one" }, directory: "/scratch" },
    session: {
      get: async ({ sessionID }: Input) => ({
        projectID: sessionID === "ses_other_project" ? "prj_other" : "prj_one",
        location: { directory: "/scratch" },
        time: { idle: 2, busy: 1, archived: sessionID === "ses_archived" ? 1 : undefined },
      }),
      synthetic: async (arg: typeof submissions[number]) => { submissions.push(arg); },
    },
    storage: { get: async (key: string) => store.get(key), set: async (key: string, value: unknown) => store.set(key, value) },
    rpc: { register: async (_definition: unknown, handlers: { status: typeof status }) => {
      status = handlers.status;
      return { dispose: () => { disposed = true; } };
    } },
    tool: { transform: async () => ({ dispose: () => {} }) },
  } as never);
  const visit = (input: Partial<Input> = {}) => status({ sessionID: one, view: "c387b14d-2c42-4ebc-8158-7cc6ca789451", idle: true, leave: false, ...input }, abort());
  try {
    assert.deepEqual(await visit(), { unread: 2, cursor: 9, paused: false, text: "" });
    assert.equal(submissions.length, 0, "resume establishes a baseline");
    cursor++;
    await visit({ idle: false });
    await visit({ view: "6fa4c089-ea22-4125-9b50-804a2bc788f2" });
    assert.equal(submissions.length, 0);
    await Promise.all([visit(), visit(), visit({ sessionID: two })]);
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].sessionID, one);
    assert.equal(submissions[0].delivery, "queue");
    assert.match(submissions[0].text, /operator’s existing instructions and normal tool permissions/);
    assert.doesNotMatch(submissions[0].text, /do not call tools|ask if/i);
    for (const sessionID of ["ses_other_project", "ses_archived", "arbitrary"]) {
      assert.match((await visit({ sessionID })).text, /unavailable/);
    }

    cursor++;
    store.clear();
    let open!: () => void;
    gate = new Promise<void>(resolve => { open = resolve; });
    const pending = visit();
    await new Promise<void>(resolve => setImmediate(resolve));
    await visit({ leave: true });
    open();
    await pending;
    assert.equal(submissions.length, 1, "a detached view cannot wake after its in-flight snapshot");
    paused = true;
    assert.equal((await visit()).paused, true);
    assert.equal(submissions.length, 1);
  } finally { await cleanup?.(); }
  assert.equal(disposed, true);
  assert.equal(signal?.aborted, true);
});
