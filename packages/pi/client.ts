import { execFile, type ExecFileException } from "node:child_process";
import { isAbsolute } from "node:path";
import { isTargetUrl } from "./recognize.ts";

export interface Delivery {
  version: 1;
  id: number;
  consumer: string;
  target_url: string;
  kind: string;
  details: Record<string, unknown>;
}

export interface Counts { unread: number; active_watches: number }

export function cliBinary(): string {
  const bin = process.env.AGENT_PR_ALERTS_BIN;
  if (!bin) return "agent-pr-alerts";
  if (!isAbsolute(bin)) throw new Error("AGENT_PR_ALERTS_BIN must be an absolute path");
  return bin;
}

export function clean(value: string, limit = 240): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, limit);
}

export const minimumCommitWatchCli = "0.1.3";

// Probe the capability rather than rejecting a development build with an older version string.
export async function requireCommitWatchCli(signal?: AbortSignal) {
  const help = await run(["watch", "add", "--help"], signal);
  if (!/^\s*--merge-commit\b/m.test(help)) {
    throw new Error(`Commit watches need agent-pr-alerts ${minimumCommitWatchCli} or later. Update the CLI and try again.`);
  }
}

function run(argv: string[], signal?: AbortSignal, stateDir?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = stateDir === undefined ? process.env : { ...process.env, AGENT_PR_ALERTS_STATE_DIR: stateDir };
    execFile(cliBinary(), argv, { cwd: "/", encoding: "utf8", timeout: 70_000, maxBuffer: 2 * 1024 * 1024, signal, env }, (error, stdout, stderr) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      if (error) {
        reject(new Error(error.code === "ENOENT"
          ? "Install agent-pr-alerts or set AGENT_PR_ALERTS_BIN."
          : clean(stderr.trim() || error.message), { cause: error }));
        return;
      }
      resolve(stdout);
    });
  });
}

export async function cli<T>(args: string[], consumer: string | undefined, signal?: AbortSignal, stateDir?: string): Promise<T> {
  const separator = args.indexOf("--");
  const recipient = consumer === undefined ? [] : [`--consumer=${consumer}`];
  const argv = separator === -1 ? [...args, ...recipient]
    : [...args.slice(0, separator), ...recipient, ...args.slice(separator)];
  signal?.throwIfAborted();
  const stdout = await run(argv, signal, stateDir);
  try { return JSON.parse(stdout) as T; }
  catch { throw new Error("agent-pr-alerts did not return JSON"); }
}

export async function cliStateDirectory(signal: AbortSignal) {
  const args = ["doctor", "--json"];
  const result = await cli<{ state_dir?: unknown }>([...args, "--state-dir-only"], undefined, signal).catch(error => {
    // Reprobe every time: the launcher may now point to a different CLI.
    if (!(error instanceof Error)) throw error;
    const failure = error.cause as ExecFileException | undefined;
    if (failure?.code !== 2 || failure.killed !== false || failure.signal !== null ||
        !/^error: unexpected argument ['`]--state-dir-only['`] found(?: |$)/.test(error.message)) throw error;
    return cli<{ state_dir?: unknown }>(args, undefined, signal);
  });
  const stateDir = result?.state_dir;
  if (typeof stateDir !== "string" || !isAbsolute(stateDir)) throw new Error("Invalid Agent PR Alerts state directory");
  return stateDir;
}

export function parseDelivery(value: unknown, consumer: string): Delivery | undefined {
  if (!value || typeof value !== "object") return;
  const entry = value as Partial<Delivery>;
  if (entry.version !== 1 || !Number.isSafeInteger(entry.id) || typeof entry.id !== "number" || entry.id <= 0
    || entry.consumer !== consumer || typeof entry.target_url !== "string" || !isTargetUrl(entry.target_url)
    || typeof entry.kind !== "string") return;
  return { version: 1, id: entry.id, consumer, target_url: entry.target_url, kind: entry.kind,
    details: entry.details && typeof entry.details === "object" ? entry.details : {} };
}

