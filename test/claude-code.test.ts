import assert from "node:assert/strict";
import { test } from "node:test";

type Event = { isInteractive?: boolean; surface?: string; args?: string; sessionId?: string };
type Hook = (ctx: ReturnType<typeof host>["ctx"], event: Event, next: (event: Event) => Event) => unknown;
const { register } = await import(new URL("../packages/claude-code/hooks/register.js", import.meta.url).href) as {
  register(on: (name: string, filterOrHook: object | Hook, hook?: Hook) => void): void;
};

function host() {
  const hooks = new Map<string, Hook>();
  const timers = new Set<() => unknown>();
  const notices: string[] = [];
  const statuses: Array<string | undefined> = [];
  const state = { cursor: 3, id: "abc", paused: false };
  const clock = (_ms: number, run: () => unknown) => { timers.add(run); return { cancel: () => timers.delete(run) }; };
  const ctx = {
    clock: { after: clock, every: clock },
    session: { id: async () => state.id, turns: async () => 1 },
    env: { get: async () => undefined },
    ui: { status: (text?: string) => statuses.push(text), toast: (text: string) => notices.push(text) },
    prompt: { submit: () => { assert.fail("The passive adapter attempted a model turn"); } },
    tool: { register: () => {} }, command: { register: () => {} },
    process: { run: async (argv: string[]) => {
      assert.equal(argv.at(-1), `claude:${state.id}`);
      const i = argv.indexOf("--after");
      const after = i < 0 ? state.cursor : Number(argv[i + 1]);
      const delta = Math.max(state.cursor - after, 0);
      return { exitCode: 0, stdout: JSON.stringify({ unread: state.cursor, cursor: state.cursor, paused: state.paused,
        active_watches: 1, new_unread: delta, new_actionable: delta }) };
    } },
  };
  register((name, handler, hook) => hooks.set(name, hook ?? handler as Hook));
  const emit = (name: string, event: Event) => hooks.get(name)!(ctx, event, e => e);
  return { state, ctx, notices, statuses, emit,
    open: () => emit("session.start", { isInteractive: true, surface: "terminal" }),
    cmd: (args: string) => emit("command.run", { args }) as Promise<{ text: string }>,
    poll: async () => { await Promise.all([...timers].map(timer => timer())); },
  };
}

test("Claude shows persisted paused unread counts and never submits a model turn", async () => {
  const view = host();
  await view.open();
  await view.poll();
  assert.deepEqual(view.notices, []);
  assert.equal(view.statuses.at(-1), "3 unread");
  assert.doesNotMatch((await view.cmd("wake on")).text, /Wake on/);
  view.state.cursor++;
  await view.poll();
  assert.equal(view.notices.length, 1);
  view.state.paused = true;
  await view.poll();
  assert.equal(view.statuses.at(-1), "4 unread · polling paused");
  assert.match((await view.cmd("status")).text, /claude:abc · 4 unread · polling paused/);
  await view.emit("session.end", { sessionId: view.state.id });
  view.state.id = "fork";
  view.state.paused = false;
  await view.open();
  await view.poll();
  assert.match((await view.cmd("status")).text, /claude:fork · 4 unread/);
  assert.equal(view.notices.length, 1, "new scope replay does not show a fresh toast");
});
