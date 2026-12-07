/** @jsxImportSource @opentui/solid */
import { randomUUID } from "node:crypto";
import { Plugin } from "@opencode/plugin/tui";
import { createEffect, createSignal, Show } from "solid-js";
import { Alerts, type Status } from "./rpc.ts";

const unavailable = "Agent PR Alerts unavailable. Make sure both the server plugin and CLI are installed.";

export default Plugin.define({
  id: "agent-pr-alerts.tui",
  setup(ctx) {
    const [status, setStatus] = createSignal<{ id: string; row: Status }>();
    let controller: AbortController | undefined;
    let active: string | undefined;
    let view = randomUUID();
    let generation = 0;
    let currentTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let failures = 0;
    const selected = () => {
      const route = ctx.ui.router.current();
      return route.type === "session" ? route.sessionID : undefined;
    };
    const rpc = () => ctx.client.rpc(Alerts);
    const toast = (message: string) => ctx.ui.toast.show({ title: "Agent PR Alerts", message });
    const release = (sessionID: string, leavingView: string) => rpc().status(
      { sessionID, view: leavingView, idle: false, leave: true },
      { signal: AbortSignal.timeout(4_000), location: ctx.location },
    ).catch(() => {});

    async function update(id: string, replace = false) {
      if (controller && !replace) return;
      controller?.abort();
      const call = controller = new AbortController();
      try {
        const candidate = ctx.data.session.get(id);
        const idle = candidate?.time.idle !== undefined && ctx.data.session.status(id) === "idle" &&
          !(ctx.data.session.pending.list(id)?.length) && !(ctx.data.session.permission.list(id)?.length) &&
          !(ctx.data.session.form.list(id, ctx.location)?.length) && ctx.keymap.mode.current() === "base";
        const row = await rpc().status({ sessionID: id, view, idle, leave: false },
          { signal: AbortSignal.any([call.signal, AbortSignal.timeout(8_000)]), location: ctx.location }) as Status;
        if (stopped || call.signal.aborted || selected() !== id) return;
        if (row.text) {
          failures++;
          setStatus(undefined);
          return;
        }
        failures = 0;
        setStatus({ id, row });
      } catch {
        if (stopped || call.signal.aborted || selected() !== id) return;
        failures++;
        setStatus(undefined);
      } finally {
        if (controller === call) controller = undefined;
      }
    }
    async function tick(id: string, epoch: number) {
      if (stopped || epoch !== generation) return;
      await update(id);
      if (!stopped && epoch === generation) currentTimer = setTimeout(() => void tick(id, epoch), 4_000 * 2 ** Math.min(failures, 3));
    }
    function bind(id: string | undefined) {
      controller?.abort();
      controller = undefined;
      if (active) void release(active, view);
      view = randomUUID();
      active = id;
      const epoch = ++generation;
      failures = 0;
      clearTimeout(currentTimer);
      setStatus(undefined);
      if (id) currentTimer = setTimeout(() => void tick(id, epoch), 0);
    }
    createEffect(() => {
      const id = selected();
      if (id !== active) bind(id);
    });
    const stopListening = ctx.data.on("session.execution.interrupted", event => {
      if (event.data.sessionID === active) bind(active);
    });
    const removeStatus = ctx.ui.slot({ append: "prompt.footer.status", render: ({ sessionID }) => {
      const badge = () => {
        const current = status();
        return sessionID && current?.id === sessionID && (current.row.unread || current.row.paused) ?
          `PR alerts ${current.row.unread}${current.row.paused ? " · paused" : ""}` : "";
      };
      return <Show when={badge()}><text fg={ctx.theme.text.base}>{badge()}</text></Show>;
    } });
    ctx.keymap.layer(() => ({
      commands: [{ id: "agent-pr-alerts.open", title: "PR alerts: inbox", palette: true,
        slash: { name: "pr-alerts", arguments: true }, enabled: () => selected() !== undefined,
        async run(input) {
          const id = selected();
          if (!id) return;
          const [name, ...rest] = (input ?? "").trim().split(/\s+/);
          const value = rest.join(" ");
          const action = name || "inbox";
          if (!["watch", "inbox", "ack", "list", "unwatch"].includes(action) || value.length > 240) {
            toast("Use /pr-alerts inbox, watch TARGET, ack ID, list, or unwatch ID.");
            return;
          }
          try {
            const result = await rpc().action({ sessionID: id, action, value },
              { signal: AbortSignal.timeout(30_000), location: ctx.location }) as { text: string };
            if (stopped || selected() !== id) return;
            if (action === "inbox" || action === "list") await ctx.ui.dialog.alert({ title: `PR alerts · opencode:${id}`, message: result.text });
            else toast(result.text);
            if (!stopped && selected() === id) await update(id, true);
          } catch { if (!stopped && selected() === id) toast(unavailable); }
        } }],
    }));
    return () => {
      stopped = true;
      bind(undefined);
      stopListening();
      removeStatus();
    };
  },
});
