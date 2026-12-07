import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";

const uri = "ui://agent-pr-alerts/footer";
const tool = "agent_pr_alerts_status";
const meta = "com.openai/codex-statusline-state";
const bin = process.env.AGENT_PR_ALERTS_BIN || "agent-pr-alerts";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const cache = new Map();
let inFlight = 0;

function consumer(id) {
  return typeof id === "string" && uuid.test(id) ? `codex:${id.toLowerCase()}` : undefined;
}

function footer(key) {
  if (!key) return null;
  let entry = cache.get(key);
  if (!entry && cache.size >= 64) {
    const old = [...cache].find(([, record]) => !record.pending);
    if (old) cache.delete(old[0]);
  }
  if (!entry && cache.size >= 64) return null;
  if (!entry) entry = { next: 0, value: "PR alerts: checking…" };
  cache.delete(key);
  cache.set(key, entry);
  if (entry.pending || entry.next > Date.now() || inFlight >= 4) return entry.value;
  const value = entry.value;
  entry.next = Date.now() + 4_000;
  if (bin !== "agent-pr-alerts" && !isAbsolute(bin)) {
    entry.value = "PR alerts: check CLI path";
    return entry.value;
  }
  inFlight++;
  entry.pending = true;
  execFile(bin, ["events", "snapshot", "--consumer", key], {
    cwd: "/", encoding: "utf8", timeout: 750, maxBuffer: 8 * 1024,
  }, (error, stdout) => {
    inFlight--;
    entry.pending = false;
    try {
      if (error) throw error;
      const row = JSON.parse(stdout);
      if (!Number.isSafeInteger(row.unread) || row.unread < 0 || typeof row.paused !== "boolean") throw new Error();
      entry.value = row.paused ? `PR alerts: ${row.unread} unread · paused` : row.unread ? `PR alerts: ${row.unread} unread` : null;
    } catch {
      entry.value = "PR alerts: unavailable";
      entry.next = Date.now() + 12_000;
    }
  });
  return value;
}

function handle(method, params) {
  switch (method) {
    case "initialize": {
      const version = params?.protocolVersion;
      return {
        protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(version) ? version : "2025-06-18",
        serverInfo: { name: "agent-pr-alerts-statusline", version: "0.1.0" },
        capabilities: { tools: {}, resources: {} },
      };
    }
    case "ping": return {};
    case "tools/list": return { tools: [{
      name: tool, title: "Agent PR Alerts", description: "Footer provider. Watches are managed in the local agent-pr-alerts CLI.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: uri }] } },
    }] };
    case "tools/call":
      if (params?.name !== tool) break;
      return { content: [{ type: "text", text: "Use /status for the displayed thread ID and agent-pr-alerts with --consumer codex:<thread-id>. This tool does not read or change the inbox." }] };
    case "resources/list": return { resources: [{ uri, name: "PR alert count", mimeType: "application/json" }] };
    case "resources/templates/list": return { resourceTemplates: [] };
    case "resources/read":
      if (params?.uri !== uri) throw { code: -32602, message: "Unknown resource" };
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(footer(consumer(params._meta?.[meta]?.thread?.id))) }] };
  }
  throw { code: -32601, message: "Method not found" };
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (line.length > 64_000) continue;
  let req;
  try { req = JSON.parse(line); } catch { continue; }
  if (req?.jsonrpc !== "2.0" || typeof req.method !== "string" ||
      (typeof req.id !== "number" && typeof req.id !== "string")) continue;
  let reply;
  try { reply = { result: handle(req.method, req.params) }; }
  catch (error) { reply = { error: { code: error?.code ?? -32603, message: error?.message ?? "Internal error" } }; }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...reply }) + "\n");
}
