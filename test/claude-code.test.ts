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
  const prompts: { text: string; asUser?: boolean }[] = [];
  const statuses: Array<string | undefined> = [];
  const state = { cursor: 3, id: "abc", paused: false, idle: true, now: 100_000 };
  const claims = new Map<string, { cursor: number; at: number }>();
  const clock = (_ms: number, run: () => unknown) => { timers.add(run); return { cancel: () => timers.delete(run) }; };
  const ctx = {
    clock: { after: clock, every: clock, now: () => state.now },
    session: { id: async () => state.id, turns: async () => 1,
      info: async () => ({ state: { status: state.idle ? "idle" : "busy" } }) },
    env: { get: async () => undefined },
    ui: { status: (text?: string) => statuses.push(text) },
    store: {
      get: (key: string) => ({ value: claims.get(key), version: claims.get(key)?.cursor }),
      set: (key: string, value: { cursor: number; at: number }, options: { ifVersion?: number }) => {
        if (claims.get(key)?.cursor !== options.ifVersion) return { isSet: false };
        claims.set(key, value);
        return { isSet: true };
      },
    },
    prompt: { submit: (prompt: { text: string; asUser?: boolean }) => {
      prompts.push(prompt);
      return { drop: "the session was stopped and nobody has sent input since" };
    } },
    tool: { register: () => {} }, command: { register: () => {} },
    process: { run: async (argv: string[]) => {
      assert.equal(argv.at(-1), `claude:${state.id}`);
      const i = argv.indexOf("--after");
      const after = i < 0 ? state.cursor : Number(argv[i + 1]);
      const delta = Math.max(state.cursor - after, 0);
      return { exitCode: 0, stdout: JSON.stringify({ unread: state.cursor, cursor: state.cursor, paused: state.paused,
        active_watches: 1, new_unread: delta }) };
    } },
  };
  register((name, handler, hook) => hooks.set(name, hook ?? handler as Hook));
  const emit = (name: string, event: Event) => hooks.get(name)!(ctx, event, e => e);
  return { state, ctx, prompts, statuses, emit,
    open: () => emit("session.start", { isInteractive: true, surface: "terminal" }),
    cmd: (args: string) => emit("command.run", { args }) as Promise<{ text: string }>,
    poll: async () => {
      await Promise.all([...timers].map(timer => timer()));
      await new Promise<void>(resolve => setImmediate(resolve));
    },
  };
}

test("Claude wakes on fresh alerts without overriding permissions, and does not retry a stopped submission", async () => {
  const view = host();
  const promptCount = () => view.prompts.length;
  await view.open();
  await view.poll();
  assert.equal(promptCount(), 0);
  assert.equal(view.statuses.at(-1), "3 unread");
  view.state.idle = false;
  view.state.cursor++;
  await view.poll();
  assert.equal(promptCount(), 0);
  view.state.idle = true;
  await view.poll();
  assert.equal(promptCount(), 1);
  assert.match(view.prompts[0].text, /operator’s existing instructions and normal tool permissions/);
  assert.equal(view.prompts[0].asUser, undefined);
  assert.doesNotMatch(view.prompts[0].text, /do not call tools|ask if/i);
  view.state.now += 20_000;
  await view.poll();
  assert.equal(view.prompts.length, 1, "a dropped submission does not retry");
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
  assert.equal(view.prompts.length, 1, "new scope replay does not start a turn");
});
