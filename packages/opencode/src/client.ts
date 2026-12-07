import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const bin = process.env.AGENT_PR_ALERTS_BIN || "agent-pr-alerts";
const target = /^(?:https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues)\/[1-9][0-9]*|[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*)$/;
export const offline = "Agent PR Alerts unavailable. Check the CLI and the OpenCode server's plugin config.";
export const label = (value: unknown) => String(value ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 150);
export const validSession = (id: unknown): id is string => typeof id === "string" && /^ses_[A-Za-z0-9_-]{1,100}$/.test(id);

async function cli<T>(session: string, args: string[], signal: AbortSignal, timeout = 6_000): Promise<T> {
  if (!validSession(session) || (bin !== "agent-pr-alerts" && !isAbsolute(bin))) throw new Error(offline);
  const { stdout } = await exec(bin, [...args, "--consumer", `opencode:${session}`], {
    cwd: "/", encoding: "utf8", maxBuffer: 2 * 1024 * 1024, timeout, signal,
  });
  return JSON.parse(stdout) as T;
}

export type Snapshot = { unread: number; cursor: number; paused: boolean; new_unread: number };
export async function snapshot(session: string, signal: AbortSignal, after?: number): Promise<Snapshot> {
  const args = ["events", "snapshot"];
  if (after !== undefined) args.push("--after", String(after));
  const row = await cli<Snapshot>(session, args, signal);
  if (typeof row?.paused !== "boolean" || [row.unread, row.cursor, row.new_unread].some(
    n => !Number.isSafeInteger(n) || n < 0,
  ) || row.cursor < (after ?? 0) || row.new_unread > row.unread) throw new Error(offline);
  return row;
}

export async function action(session: string, name: string, value: string, signal: AbortSignal) {
  switch (name) {
    case "watch": {
      if (value.length > 240 || !target.test(value)) return "Supply an exact GitHub PR/issue URL or owner/repo#number.";
      const row = await cli<{ id: number }>(session, ["watch", "add", "--json", value], signal, 25_000);
      return `Added watch #${label(row.id)} in opencode:${session}.`;
    }
    case "inbox": {
      const rows = await cli<{ id: number; kind: string; target_url: string }[]>(
        session, ["events", "inbox", "--limit", "12", "--json"], signal);
      return rows.map(row => `#${label(row.id)} ${label(row.kind)} ${label(row.target_url)}`).join("\n") || "No unread alerts.";
    }
    case "list": {
      const rows = await cli<{ id: number; target: { owner: string; repo: string; number: number } }[]>(
        session, ["watch", "list", "--json"], signal);
      return rows.slice(0, 25).map(row => `#${label(row.id)} ${label(row.target.owner)}/${label(row.target.repo)}#${label(row.target.number)}`).join("\n") || "No watches.";
    }
    case "ack":
    case "unwatch": {
      if (!/^[1-9][0-9]{0,15}$/.test(value)) return "Supply a numeric ID from the inbox or watch list.";
      if (name === "ack") {
        await cli(session, ["events", "ack", value, "--json"], signal);
        return `Marked #${value} read.`;
      }
      const row = await cli<{ removed: boolean }>(session, ["watch", "remove", value, "--json"], signal);
      return row.removed ? "Watch stopped; inbox retained." : "No matching watch.";
    }
    default: return "Unknown action.";
  }
}
