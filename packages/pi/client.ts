import { execFile, spawn } from "node:child_process";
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

export async function cli<T>(args: string[], consumer: string, signal?: AbortSignal): Promise<T> {
  const separator = args.indexOf("--");
  const argv = separator === -1 ? [...args, "--consumer", consumer]
    : [...args.slice(0, separator), "--consumer", consumer, ...args.slice(separator)];
  return new Promise((resolve, reject) => {
    execFile(cliBinary(), argv, { cwd: "/", encoding: "utf8", timeout: 70_000, maxBuffer: 2 * 1024 * 1024, signal }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(error.code === "ENOENT"
          ? "Install agent-pr-alerts or set AGENT_PR_ALERTS_BIN."
          : clean(stderr.trim() || error.message)));
        return;
      }
      try { resolve(JSON.parse(stdout) as T); }
      catch { reject(new Error("agent-pr-alerts did not return JSON")); }
    });
  });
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

export function follow(consumer: string, signal: AbortSignal, onEvent: (event: Delivery) => void, onExit: (clean: boolean) => void) {
  const child = spawn(cliBinary(), ["events", "follow", "--consumer", consumer], {
    cwd: "/", stdio: ["ignore", "pipe", "pipe"], signal,
  });
  child.stderr.resume();
  let chunked = "";
  let completed = false;
  const finish = (ok: boolean) => {
    if (completed) return;
    completed = true;
    onExit(ok);
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (signal.aborted || completed) return;
    chunked += chunk;
    let newline: number;
    while ((newline = chunked.indexOf("\n")) !== -1) {
      const line = chunked.slice(0, newline);
      chunked = chunked.slice(newline + 1);
      if (line.length > 64_000) continue;
      try {
        const value = parseDelivery(JSON.parse(line), consumer);
        if (value) onEvent(value);
      } catch { /* Malformed or unsupported record: never render it. */ }
    }
    if (chunked.length > 64_000) child.kill();
  });
  child.once("error", () => finish(signal.aborted));
  child.once("close", code => finish(signal.aborted || code === 0));
  return child;
}
