import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../packages/pi/index.ts";
import { createdTarget } from "../packages/pi/recognize.ts";
import { parseDelivery } from "../packages/pi/client.ts";
import { check, comment, epoch, eventually, fixture } from "./github-fixture.ts";

const prUrl = "https://github.com/acme/demo/pull/1";
const issueUrl = "https://github.com/acme/demo/issues/2";

test("recognizes only an unambiguous direct successful create candidate", () => {
  assert.equal(createdTarget("gh pr create --title 'docs; examples' --body 'math $x'", `Creating pull request\n${prUrl}\n`), prUrl);
  assert.equal(createdTarget("gh issue create --title 'Title'", issueUrl), issueUrl);
  for (const command of ["echo gh pr create", "gh pr view", "gh pr create || true", "gh pr create | tee out", "(gh pr create)",
    "GH_HOST=github.com gh pr create", "cd /tmp && gh pr create", "gh pr create\ntrue", "gh pr create --title \"$(other)\"", "gh pr create --title 'unclosed"]) {
    assert.equal(createdTarget(command, prUrl), undefined, command);
  }
  for (const output of [`URL: ${prUrl}`, `${prUrl}\nhttps://github.com/acme/other/pull/2`, `${prUrl}/files`, issueUrl,
    "https://evil.example/acme/demo/pull/1", "https://github.com@evil.example/acme/demo/pull/1"]) {
    assert.equal(createdTarget("gh pr create", output), undefined, output);
  }
  assert.equal(parseDelivery({ version: 1, target_url: prUrl, id: 1, consumer: "pi:b", kind: "closed" }, "pi:a"), undefined);
  assert.equal(parseDelivery({ version: 2, target_url: prUrl, id: 1, consumer: "pi:a", kind: "closed" }, "pi:a"), undefined);
});

function harness(dir: string, id: string, entries: unknown[] = []) {
  const file = join(dir, `${id}.jsonl`);
  const callbacks = new Map<string, (...args: any[]) => unknown>();
  const commands = new Map<string, { handler: (input: string, ctx: unknown) => Promise<void> }>();
  const tools = new Map<string, { execute: (...args: any[]) => Promise<{ content: Array<{ text: string }> }> }>();
  const notices: string[] = [];
  const stats = new Map<string, string | undefined>();
  const ctx = { mode: "tui", cwd: "/acme/shared", sessionManager: {
    getSessionId: () => id, getSessionFile: () => file, getEntries: () => entries,
  }, ui: {
    setStatus: (key: string, value: string | undefined) => { stats.set(key, value); },
    notify: (notice: string) => { notices.push(notice); },
  } };
  extension({ on: (key: string, callback: (...args: any[]) => unknown) => callbacks.set(key, callback),
    registerCommand: (key: string, command: unknown) => commands.set(key, command as never),
    registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
  } as unknown as ExtensionAPI);
  return { entries, notices, stats, save: () => { if (!existsSync(file)) writeFileSync(file, ""); },
    emit: (name: string, value = {}) => callbacks.get(name)!(value, ctx),
    command: (input: string) => commands.get("agent-pr-alerts")!.handler(input, ctx),
    tool: (name: string, args: unknown) => tools.get(name)!.execute("call", args, undefined, undefined, ctx),
  };
}

test("Pi scopes to the saved chat; opts in to create, resumes backlog, and does not inherit a fork", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  const vars = ["AGENT_PR_ALERTS_BIN", "AGENT_PR_ALERTS_STATE_DIR", "AGENT_PR_ALERTS_TEST_API", "AGENT_PR_ALERTS_TEST_CLOCK", "NO_PROXY"];
  for (const name of vars) {
    const prior = process.env[name];
    process.env[name] = f.env[name as keyof typeof f.env];
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
  const a = harness(f.dir, "a");
  const b = harness(f.dir, "b");
  t.after(() => { a.emit("session_shutdown"); b.emit("session_shutdown"); });
  a.emit("session_start");
  b.emit("session_start");
  await a.command(`watch ${prUrl}`);
  assert(a.notices.some(notice => notice.includes("before adding a watch")));
  assert.equal(f.requestLog.length, 0);
  a.save();
  await a.command(`watch ${prUrl}`);
  const directCreate = (command: string, output: string, isError = false) => ({
    toolName: "bash", isError, input: { command }, content: [{ type: "text", text: output }],
  });
  a.emit("tool_result", directCreate("gh issue create --title Demo", issueUrl)); // Off by default.
  await a.command("auto on");
  a.emit("tool_result", directCreate("gh issue create --title Demo", issueUrl, true));
  a.emit("tool_result", directCreate("gh issue view 2", issueUrl));
  assert.equal((await f.json<unknown[]>("watch", "list", "--consumer", "pi:a")).length, 1);
  a.emit("tool_result", directCreate("gh issue create --title Demo", issueUrl));
  const ready = await eventually(f.status, s => s.active_watches === 2 && s.coverage.every(row => row.last_ok_at === epoch));
  assert.deepEqual(await f.json<unknown[]>("watch", "list", "--consumer", "pi:b"), []);
  const at = Math.max(...ready.coverage.map(row => row.next_poll_at));
  f.target(1).checks = [check(1, "FAILURE", epoch + 1)];
  f.target(2).timeline = [comment(2, epoch + 2)];
  await f.time(at);
  // Notice only: no API allowing model runs or synthetic messages was given to the extension.
  await eventually(() => a.stats.get("agent-pr-alerts"), state => state === "PR alerts: 2 unread");
  assert.equal(b.notices.length, 0);
  assert(a.notices.some(notice => notice.includes("2 GitHub updates")));
  assert.equal(a.emit("before_agent_start", { messageType: "custom" }), undefined);
  assert.match(JSON.stringify(a.emit("before_agent_start", { messageType: "user" })), /2 unread/);
  assert.equal(a.emit("before_agent_start", { messageType: "user" }), undefined);
  const inbox = await a.tool("agent_pr_inbox", {});
  assert.match(inbox.content[0].text, /check_failed/);
  assert.match(inbox.content[0].text, /comment_created/);
  const entry = (await f.inbox("pi:a")).find(row => row.kind === "check_failed")!;
  await a.command(`ack ${entry.id}`);
  assert.equal(a.stats.get("agent-pr-alerts"), "PR alerts: 1 unread");
  a.emit("session_shutdown");
  assert.equal(a.stats.get("agent-pr-alerts"), undefined);

  const resume = harness(f.dir, "a", a.entries);
  const fork = harness(f.dir, "fork", [...a.entries]);
  fork.save();
  t.after(() => { resume.emit("session_shutdown"); fork.emit("session_shutdown"); });
  resume.emit("session_start");
  fork.emit("session_start");
  await resume.command("auto status");
  await fork.command("auto status");
  assert(resume.notices.some(n => n.includes("Auto-watch on")));
  assert(fork.notices.some(n => n.includes("Auto-watch off")));
  await eventually(() => resume.notices, notices => notices.some(n => n.includes("new comment")));
  assert.equal(fork.stats.get("agent-pr-alerts"), undefined);
  assert.equal(b.stats.get("agent-pr-alerts"), undefined);

  await f.cli("service", "stop");
  await eventually(() => resume.stats.get("agent-pr-alerts"), state => state === "PR alerts: 1 unread · polling paused");
  resume.emit("session_shutdown");
  resume.emit("session_start");
  await eventually(() => resume.stats.get("agent-pr-alerts"), state => state === "PR alerts: 1 unread · polling paused");
  assert.equal(fork.stats.get("agent-pr-alerts"), undefined);
  await f.waitForStop(true);

  await f.cli("service", "start");
  await f.cli("watch", "remove", prUrl, "--consumer", "pi:a");
  await f.cli("watch", "remove", issueUrl, "--consumer", "pi:a");
  await f.waitForStop();
  resume.emit("session_shutdown");
  resume.emit("session_start");
  await eventually(() => resume.stats.get("agent-pr-alerts"), state => state === "PR alerts: 1 unread");
  assert.equal((await f.status()).running, false, "displaying retained backlog does not revive the service");
});
