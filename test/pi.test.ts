import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { writeFileSync, existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import sourceExtension from "../packages/pi/index.ts";
import { createdTarget, isCommitTarget } from "../packages/pi/recognize.ts";
import { parseDelivery } from "../packages/pi/client.ts";
import { check, comment, epoch, eventually, fixture } from "./github-fixture.ts";

const prUrl = "https://github.com/acme/demo/pull/1";
const issueUrl = "https://github.com/acme/demo/issues/2";
const sha = "abcd".repeat(10);
const commitUrl = `https://github.com/acme/demo/commit/${sha}`;
const entry = process.env.AGENT_PR_ALERTS_PI_ENTRY;
const extension: typeof sourceExtension = entry ? (await import(pathToFileURL(entry).href)).default : sourceExtension;

test("recognizes only an unambiguous direct successful create candidate", () => {
  assert.equal(createdTarget("gh pr create --title 'docs; examples' --body 'math $x'", `Creating pull request\n${prUrl}\n`), prUrl);
  assert.equal(createdTarget("gh issue create --title 'Title'", issueUrl), issueUrl);
  assert.equal(createdTarget("gh pr create", commitUrl), undefined);
  assert.ok(isCommitTarget(`${commitUrl}/?source=example`));
  assert.ok(isCommitTarget(`acme/demo@${sha}`));
  assert.ok(!isCommitTarget(prUrl));
  assert.equal(createdTarget("gh pr create", `${prUrl}\n${commitUrl}`), prUrl);
  const commit = { version: 1, target_url: commitUrl, id: 1, consumer: "pi:a", kind: "check_failed" };
  assert.equal(parseDelivery(commit, "pi:a")?.target_url, commitUrl);
  assert.equal(parseDelivery({ ...commit, target_url: commitUrl.slice(0, -1) }, "pi:a"), undefined);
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
  const turns: Array<{ message: { customType: string; content: string }; options: unknown }> = [];
  let editor = "";
  const pickers: { title: string; items: string[] }[] = [];
  const confirmations: string[] = [];
  const stats = new Map<string, string | undefined>();
  const ctx = { mode: "tui", cwd: "/acme/shared", model: {}, isIdle: () => true,
    hasPendingMessages: () => false, sessionManager: {
    getSessionId: () => id, getSessionFile: () => file, getEntries: () => entries,
  }, ui: {
    getEditorText: () => editor,
    setStatus: (key: string, value: string | undefined) => { stats.set(key, value); },
    notify: (notice: string) => { notices.push(notice); },
    select: async (title: string, items: string[]) => {
      pickers.push({ title, items });
      return title === "Agent PR Alerts inbox" ? items[0] : undefined;
    },
    confirm: async (_title: string, details: string) => { confirmations.push(details); return true; },
  } };
  extension({ on: (key: string, callback: (...args: any[]) => unknown) => callbacks.set(key, callback),
    registerCommand: (key: string, command: unknown) => commands.set(key, command as never),
    registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    sendMessage: (message: typeof turns[number]["message"], options: unknown) => turns.push({ message, options }),
  } as unknown as ExtensionAPI);
  return { entries, notices, stats, pickers, confirmations, turns, setEditor: (value: string) => { editor = value; }, save: () => { if (!existsSync(file)) writeFileSync(file, ""); },
    emit: (name: string, value = {}) => callbacks.get(name)!(value, ctx),
    command: (input: string) => commands.get("agent-pr-alerts")!.handler(input, ctx),
    tool: (name: string, args: unknown) => tools.get(name)!.execute("call", args, undefined, undefined, ctx),
  };
}

function useFixtureEnv(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, overrides: NodeJS.ProcessEnv = {}) {
  const vars = ["AGENT_PR_ALERTS_BIN", "AGENT_PR_ALERTS_STATE_DIR", "AGENT_PR_ALERTS_TEST_API", "AGENT_PR_ALERTS_TEST_CLOCK", "NO_PROXY"] as const;
  const values = { ...Object.fromEntries(vars.map(name => [name, f.env[name]])), ...overrides };
  for (const [name, value] of Object.entries(values)) {
    const prior = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
}

async function observeSnapshots(f: Awaited<ReturnType<typeof fixture>>) {
  const wrapper = join(f.dir, "observe-cli");
  const log = join(f.dir, "snapshots.jsonl");
  const observer = fileURLToPath(new URL("./fixtures/observe-snapshots.mjs", import.meta.url));
  const quote = (part: string) => `'${part.replaceAll("'", "'\\''")}'`;
  const command = [process.execPath, observer, f.env.AGENT_PR_ALERTS_BIN, log].map(quote).join(" ");
  await writeFile(log, "");
  await writeFile(wrapper, `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o700 });
  type Observation = { type: "start"; args: string[] } | { type: "reply"; args: string[]; stdout: string };
  const observations = async () => (await readFile(log, "utf8")).split("\n").slice(0, -1).map(line => JSON.parse(line) as Observation);
  return { wrapper, observations };
}

// This is the shared contract, independent of whether this package can wake or show a badge.
test("Pi can register, read, and acknowledge a numbered watch", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const chat = harness(f.dir, "compat");
  chat.save();
  chat.emit("session_start");
  t.after(() => { chat.emit("session_shutdown"); });

  await chat.command(`watch ${prUrl}`);
  const ready = await eventually(f.status, s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === epoch);
  f.target(1).checks = [check(1, "FAILURE", epoch + 1)];
  await f.time(ready.coverage[0].next_poll_at);
  const [event] = await eventually(() => f.inbox("pi:compat"), rows => rows.length === 1);
  assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /check_failed/);
  await chat.command(`ack ${event.id}`);
  assert.deepEqual(await f.inbox("pi:compat"), []);
});

test("Pi scopes to the saved chat; opts in to create, resumes backlog, and does not inherit a fork", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const a = harness(f.dir, "a");
  const b = harness(f.dir, "b");
  const second = harness(f.dir, "a");
  t.after(() => { a.emit("session_shutdown"); b.emit("session_shutdown"); second.emit("session_shutdown"); });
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
  await eventually(() => existsSync(join(f.dir, "a.jsonl.agent-pr-alerts-wake")), Boolean);
  second.emit("session_start");
  a.setEditor("operator typing");
  a.emit("ui_prompt_start");
  f.target(1).checks = [check(1, "FAILURE", epoch + 1)];
  f.target(2).timeline = [comment(2, epoch + 2)];
  await f.time(at);
  await eventually(() => a.stats.get("agent-pr-alerts"), state => state === "PR alerts: 2 unread");
  a.setEditor("");
  assert.equal(a.turns.length, 0);
  a.emit("ui_prompt_end");
  const [turn] = await eventually(() => a.turns, rows => rows.length === 1);
  assert.deepEqual(turn.options, { triggerTurn: true, deliverAs: "followUp" });
  assert.match(turn.message.content, /agent_pr_inbox.*operator’s existing instructions.*normal tool permissions/);
  assert.doesNotMatch(turn.message.content, /do not call tools|acme|ask if/i);
  const systemPromptOptions = { selectedTools: ["bash"] };
  a.emit("before_agent_start", { messageType: "custom", message: turn.message, systemPromptOptions });
  assert.deepEqual(systemPromptOptions.selectedTools, ["bash"]);
  assert.equal((await f.inbox("pi:a")).length, 2);
  assert.equal(b.turns.length, 0);
  assert.equal(second.turns.length, 0);
  second.emit("session_shutdown");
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
  await eventually(() => resume.stats.get("agent-pr-alerts"), state => state === "PR alerts: 1 unread");
  assert.equal(resume.turns.length, 0, "resume doesn't wake for unread backlog");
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

test("Pi wakes and labels a PR merge conflict", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  if (entry && !/\bconflicts\b/.test(await f.cli("watch", "add", "--help"))) {
    t.skip("Published CLI predates merge conflict alerts");
    return;
  }
  useFixtureEnv(t, f);
  const chat = harness(f.dir, "conflicts");
  chat.save();
  chat.emit("session_start");
  t.after(() => { chat.emit("session_shutdown"); });

  f.target(1).mergeable = "MERGEABLE";
  await chat.command(`watch ${prUrl}`);
  const polled = await f.waitForPoll(prUrl);
  await eventually(() => existsSync(join(f.dir, "conflicts.jsonl.agent-pr-alerts-wake")), Boolean);
  f.target(1).mergeable = "CONFLICTING";
  await f.time(polled.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /merge_conflict_detected/);
  await chat.command("inbox");
  assert.match(chat.confirmations[0], /merge conflict detected/);
  assert.deepEqual(await f.inbox("pi:conflicts"), []);
});

test("Pi keeps its inbox cursor while the running daemon is replaced", {
  skip: process.env.AGENT_PR_ALERTS_TEST_HISTORICAL_CLI === "1" ? "requires the checkout startup gate" : false,
  timeout: 20_000,
}, async t => {
  const f = await fixture(t);
  const gate = await f.startupGate();
  const { wrapper, observations } = await observeSnapshots(f);
  useFixtureEnv(t, f, { ...gate.env, AGENT_PR_ALERTS_BIN: wrapper, AGENT_PR_ALERTS_TEST_GENERATION: undefined });
  const chat = harness(f.dir, "upgrade");
  chat.save();
  await f.add(1, "pi:upgrade");
  const { installed, serving: old } = await f.waitForDaemonReady();
  const initial = await f.waitForPoll(prUrl);
  f.target(1).timeline = [comment(1, epoch + 1)];
  await f.time(initial.next_poll_at);
  const [existing] = await eventually(() => f.inbox("pi:upgrade"), rows => rows.length === 1);
  const { next_poll_at: due } = await f.waitForPoll(prUrl);
  chat.emit("session_start");
  try {
    await eventually(() => chat.stats.get("agent-pr-alerts"), value => value === "PR alerts: 1 unread");
    assert.equal(chat.turns.length, 0, "establish a cursor for existing backlog without waking");
    const generation = installed.generation + 1;
    process.env.AGENT_PR_ALERTS_TEST_GENERATION = String(generation);
    const instance = await gate.entered();

    // A snapshot issued by Pi must return updating. The next refresh proves
    // Pi processed that reply, and its arguments show the cursor survived.
    const nextRefresh = (rows: Awaited<ReturnType<typeof observations>>) => {
      const updating = rows.findIndex(row => row.type === "reply" && JSON.parse(row.stdout).updating === true);
      if (updating < 0) return;
      const next = rows.slice(updating + 1).find(row => row.type === "start");
      if (next) return [rows[updating], next];
    };
    const rows = await eventually(observations, rows => nextRefresh(rows) !== undefined, { condition: "Pi to retry after an updating snapshot" });
    for (const { args } of nextRefresh(rows)!) {
      assert(args.includes("--after"));
      assert.equal(args[args.indexOf("--after") + 1], String(existing.id));
    }
    assert.equal(chat.stats.get("agent-pr-alerts"), "PR alerts: 1 unread");
    assert.equal(chat.turns.length, 0);
    f.target(1).timeline.push(comment(2, due));
    await f.time(due);
    await gate.release();
    await f.waitForDaemonReady({ generation, instance, previousInstance: old.instance });
    await eventually(() => ({ badge: chat.stats.get("agent-pr-alerts"), wakes: chat.turns.length }),
      row => row.badge === "PR alerts: 2 unread" && row.wakes > 0, { condition: "Pi to show and wake for the new delivery" });
    assert.equal(chat.turns.length, 1, "a new delivery after maintenance should still wake the same chat once");
    const unread = await f.inbox("pi:upgrade");
    assert.equal(unread.length, 2, "refresh never ACKs inbox deliveries");
    assert.equal(unread[0].id, existing.id);
  } finally {
    chat.emit("session_shutdown");
    await gate.release();
  }
});

test("Pi registers a commit or landing SHA, shows commit alerts, and doesn't infer a watch from merge or push", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const commit = f.commit(sha);
  Object.assign(f.target(1), { state: "MERGED", mergeSha: sha });
  const chat = harness(f.dir, "commit");
  chat.save();
  chat.emit("session_start");
  t.after(() => { chat.emit("session_shutdown"); });
  await chat.command("auto on");
  for (const command of ["gh pr merge 1 --squash", "git push origin main"]) {
    chat.emit("tool_result", { toolName: "bash", isError: false, input: { command },
      content: [{ type: "text", text: commitUrl }] });
  }
  assert.deepEqual(await f.json<unknown[]>("watch", "list", "--consumer", "pi:commit"), []);
  await chat.command(`watch ${prUrl} --merge-commit`);
  assert(chat.notices.some(n => n.includes(commitUrl)));
  const tool = await chat.tool("agent_pr_watch", { target: prUrl, merge_commit: true });
  assert.equal(JSON.parse(tool.content[0].text).target.sha, sha);
  await chat.command(`watch ${commitUrl}/?source=example`);
  assert(chat.notices.at(-1)?.includes(commitUrl));
  await chat.command(`watch acme/demo@${sha}`);
  const ready = await eventually(f.status, s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === epoch);
  await chat.command("list");
  assert.match(chat.pickers.at(-1)!.items[0], /\/commit\/[a-f0-9]{40}.*watching CI/);
  const at = ready.coverage[0].next_poll_at;
  commit.checks = [check(1, "FAILURE", at - 1)];
  await f.time(at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /check_failed/);
  await chat.command("inbox");
  assert.match(chat.confirmations[0], /check failed/);
  assert.deepEqual(await f.inbox("pi:commit"), []);
  assert.equal(chat.stats.get("agent-pr-alerts"), undefined);

  const next = await eventually(f.status, s => s.coverage[0]?.last_ok_at === at);
  commit.checks = [check(1, "SUCCESS", at + 1)];
  await f.time(next.coverage[0].next_poll_at);
  await eventually(() => f.inbox("pi:commit"), rows => rows.some(row => row.kind === "check_recovered"));
  assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /check_recovered/);
  await chat.command("inbox");
  assert.match(chat.confirmations.at(-1)!, /check recovered/);
  assert.deepEqual(await f.inbox("pi:commit"), []);
});

test("Pi explains an older CLI when registering a commit watch", {
  skip: process.env.AGENT_PR_ALERTS_TEST_OLDER_CLI !== "1", timeout: 35_000,
}, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const chat = harness(f.dir, "older");
  chat.save();
  chat.emit("session_start");
  t.after(() => { chat.emit("session_shutdown"); });
  for (const input of [`watch ${commitUrl}`, `watch ${prUrl} --merge-commit`]) {
    await chat.command(input);
    assert.match(chat.notices.at(-1) ?? "", /Commit watches need agent-pr-alerts .*Update the CLI/);
  }
  assert.deepEqual(await f.json<unknown[]>("watch", "list", "--consumer", "pi:older"), []);
});
