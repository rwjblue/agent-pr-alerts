import type { PluginAPI, PluginUI, ThreadID } from "@ampcode/plugin";
import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const valid = (id: unknown): id is ThreadID => typeof id === "string" && /^T-[A-Za-z0-9_-]{1,100}$/.test(id);
const target = /^(?:https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues)\/[1-9][0-9]*|[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*)$/;
const label = (value: unknown) => String(value ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 155);
const unavailable = "Agent PR Alerts unavailable. Check the local CLI and polling status.";
type Snapshot = { cursor: number; unread: number; paused: boolean };
type Scope = {
  id: ThreadID; ui: PluginUI; abort: AbortController; cursor?: number;
  timer?: ReturnType<typeof setTimeout>; pending?: Promise<Snapshot | undefined>; failures: number;
  lastNotice?: number;
};

async function call<T>(id: ThreadID, signal: AbortSignal, ...args: string[]): Promise<T> {
  const bin = process.env.AGENT_PR_ALERTS_BIN || "agent-pr-alerts";
  if (!valid(id) || (bin !== "agent-pr-alerts" && !isAbsolute(bin))) throw new Error(unavailable);
  const { stdout } = await exec(bin, [...args, "--consumer", `amp:${id}`], {
    cwd: "/", timeout: 25_000, maxBuffer: 1024 * 1024, encoding: "utf8", signal,
  });
  return JSON.parse(stdout) as T;
}

async function read(id: ThreadID, cursor: number | undefined, signal: AbortSignal) {
  const args = ["events", "snapshot"];
  if (cursor !== undefined) args.push("--after", String(cursor));
  const row = await call<Snapshot>(id, AbortSignal.any([signal, AbortSignal.timeout(6_000)]), ...args);
  if (typeof row?.paused !== "boolean" || ![row.unread, row.cursor].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error(unavailable);
  }
  return row;
}

export function createPlugin(readSnapshot = read, refreshMs = 5_000) {
  return function agentPrAlerts(amp: PluginAPI) {
    if (amp.system.executor.kind !== "local") return;
    let active: Scope | undefined;
    let disposed = false;
    const notify = (ui: PluginUI, message: string) => ui.notify(message).catch(() => {});
    const live = (scope: Scope) => !disposed && scope === active && !scope.abort.signal.aborted;
    function detach() {
      const scope = active;
      active = undefined;
      if (scope) { scope.abort.abort(); clearTimeout(scope.timer); }
    }
    function snapshot(scope: Scope) {
      scope.pending ??= readSnapshot(scope.id, scope.cursor, scope.abort.signal).then(async row => {
        if (!live(scope)) return;
        const prior = scope.cursor;
        scope.cursor = Math.max(row.cursor, prior ?? 0);
        scope.failures = 0;
        if (row.unread > 0 && (prior === undefined || row.cursor > prior) &&
            (scope.lastNotice === undefined || Date.now() - scope.lastNotice >= 12_000)) {
          scope.lastNotice = Date.now();
          void notify(scope.ui, `Agent PR Alerts · amp:${scope.id} · ${row.unread} unread. Open the PR Alerts inbox from the palette.`);
        }
        return row;
      }).catch(() => {
        scope.failures++;
        return undefined;
      }).finally(() => { scope.pending = undefined; });
      return scope.pending;
    }
    async function tick(scope: Scope) {
      if (!live(scope)) return;
      await snapshot(scope);
      if (live(scope)) scope.timer = setTimeout(() => void tick(scope), refreshMs * (2 ** Math.min(scope.failures, 3)));
    }
    function attach(id: ThreadID, ui: PluginUI) {
      if (disposed || !valid(id)) return;
      if (active?.id === id) return active;
      detach();
      const scope = active = { id, ui, abort: new AbortController(), failures: 0 };
      void tick(scope);
      return scope;
    }

    amp.on("session.start", (event, ctx) => {
      if (event.thread.id === ctx.thread.id) attach(ctx.thread.id, ctx.ui);
    });
    amp.registerCommand("pr-alerts-watch", {
      title: "Watch a PR or issue", category: "PR Alerts",
    }, async ctx => {
      const scope = ctx.thread && attach(ctx.thread.id, ctx.ui);
      if (!scope) return notify(ctx.ui, "Open a saved Amp thread first.");
      const value = (await ctx.ui.input({ title: "Watch a GitHub PR or issue", helpText: "Exact GitHub URL or OWNER/REPO#NUMBER" }))?.trim();
      if (!live(scope) || !value) return;
      if (value.length > 240 || !target.test(value)) return notify(ctx.ui, "Use an exact PR/issue URL or OWNER/REPO#NUMBER.");
      try {
        const row = await call<{ id: number }>(scope.id, scope.abort.signal, "watch", "add", "--json", value);
        if (live(scope)) void notify(ctx.ui, `Watch #${label(row.id)} added to amp:${scope.id}.`);
        if (live(scope)) await snapshot(scope);
      } catch { if (live(scope)) return notify(ctx.ui, unavailable); }
    });
    amp.registerCommand("pr-alerts-inbox", {
      title: "Open inbox", category: "PR Alerts",
    }, async ctx => {
      const scope = ctx.thread && attach(ctx.thread.id, ctx.ui);
      if (!scope) return notify(ctx.ui, "Open a saved Amp thread first.");
      try {
        const rows = await call<{ id: number; target_url: string; kind: string }[]>(scope.id, scope.abort.signal, "events", "inbox", "--limit", "20", "--json");
        if (!live(scope)) return;
        const options = rows.map(row => `#${label(row.id)} ${label(row.kind)} · ${label(row.target_url)}`);
        if (!options.length) return notify(ctx.ui, "No unread PR alerts.");
        const picked = await ctx.ui.select({ title: `PR alerts · amp:${scope.id}`, options });
        const id = picked !== undefined ? rows[options.indexOf(picked)]?.id : undefined;
        if (!id || !Number.isSafeInteger(id) || id < 1 || !live(scope)) return;
        if (!(await ctx.ui.confirm({ title: `Mark PR alert #${id} read?`, confirmButtonText: "Mark Read" })) || !live(scope)) return;
        await call(scope.id, scope.abort.signal, "events", "ack", String(id), "--json");
        if (live(scope)) await snapshot(scope);
      } catch { if (live(scope)) return notify(ctx.ui, unavailable); }
    });
    amp.onDispose(() => { disposed = true; detach(); });
  };
}

export default createPlugin();
