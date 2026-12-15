import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import fs, { writeFileSync, existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import childProcess from "node:child_process";
import { mkdir, readFile, rename, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import sourceExtension from "../packages/pi/index.ts";
import { commentUrlKey, createdTarget, createdToolTarget, isCommitTarget, postedCommentKey } from "../packages/pi/recognize.ts";
import { minimumCommitWatchCli, parseDelivery } from "../packages/pi/client.ts";
import { compareVersions } from "../scripts/changelog.ts";
import { check, comment, epoch, eventually, fixture, pendingCheck, reaction } from "./github-fixture.ts";

const prUrl = "https://github.com/acme/demo/pull/1";
const issueUrl = "https://github.com/acme/demo/issues/2";
const sha = "abcd".repeat(10);
const commitUrl = `https://github.com/acme/demo/commit/${sha}`;
// Only tagged CLIs have a fixed feature set. Always test the checkout's new features.
const publishedCli = process.env.AGENT_PR_ALERTS_TEST_CLI_VERSION;
const supports = (since: string) => !publishedCli || compareVersions(publishedCli, since) >= 0;
const hasRollups = supports("0.3.0");
const hasReactions = supports("0.3.0");
const hasInboxPaging = supports("0.3.0");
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

const directCreate = (command: string, output: string, isError = false) => ({
  toolName: "bash", isError, input: { command }, content: [{ type: "text", text: output }],
});
const mcpCreate = (url: string) => ({
  toolName: "mcp__github_work__create_pull_request", isError: false,
  input: { owner: "acme", repo: "demo", head: "feature", base: "main", title: "Demo" },
  content: [{ type: "text", text: JSON.stringify({ id: "123", url }) }],
  structuredContent: { structuredContent: { id: "123", html_url: url } },
});

test("recognizes a continued gh create, quoted variables, and RTK's pass-through", () => {
  const command = 'gh pr create --repo "$repo" \\\n  --draft --title "Draft" --body-file "$body_file"\n';
  assert.equal(createdTarget(command, prUrl), prUrl);
  assert.equal(createdTarget(`rtk bypass ${command}`, prUrl), prUrl);
  assert.equal(createdTarget('gh pr create --body-file "${body_file}"', prUrl), prUrl);
  for (const unsupported of [`${command}echo fake`, 'gh pr "$action"', 'gh pr create --body-file $(mktemp)',
    'gh pr create --body-file "$files"; echo fake', 'gh pr create --body-file "${file:-default}"',
    'gh pr create --body-file "$body_file"\\\n-suffix', 'rtk gh pr create']) {
    assert.equal(createdTarget(unsupported, prUrl), undefined, unsupported);
  }
});

test("recognizes a GitHub REST pull request POST, not a lookup or arbitrary output", () => {
  const result = JSON.stringify({ html_url: prUrl, number: 1, body: 'Unrelated: https://github.com/elsewhere/other/pull/5' });
  const post = "gh api -X POST repos/acme/demo/pulls --input /tmp/body.json";
  assert.equal(createdTarget(post, result), prUrl);
  assert.equal(createdTarget("gh api repos/acme/demo/pulls -f 'title=Create PR' -f head=feature -f base=main", result), prUrl);
  assert.equal(createdTarget('gh api repos/acme/demo/pulls --input "$body_file" --method=POST --jq .html_url', prUrl), prUrl);
  for (const invalid of ["gh api repos/acme/demo/pulls", `${post} --method GET`, post.replace("POST", "GET"),
    post.replace("acme/demo", "other/repo"), post.replace("pulls", "pulls/1"), `${post} --hostname ghe.example`,
    `${post} --jq .body`, `${post} | jq .html_url`]) {
    assert.equal(createdTarget(invalid, result), undefined, invalid);
  }
  for (const invalid of [prUrl, `[${result}]`, JSON.stringify({ html_url: prUrl, number: 5 })]) {
    assert.equal(createdTarget(post, invalid), undefined, invalid);
  }
});

test("uses successful Bash and GitHub MCP create results, not parent output, errors, or unsubmitted forms", () => {
  const bash = directCreate("gh pr create", prUrl);
  const successful = { output: prUrl, exit_code: 0, truncated: false };
  assert.equal(createdToolTarget({ ...bash, structuredContent: successful, content: [] }), prUrl);
  assert.equal(createdToolTarget({ ...bash, structuredContent: { ...successful, exit_code: 1 } }), undefined);
  assert.equal(createdToolTarget({ ...bash, structuredContent: { ...successful, truncated: true } }), undefined);
  assert.equal(createdToolTarget({ ...bash, toolName: "codemode" }), undefined);
  const mcp = mcpCreate(prUrl);
  assert.equal(createdToolTarget(mcp), prUrl);
  assert.equal(createdToolTarget({ ...mcp, structuredContent: {}, content: mcp.content }), prUrl);
  assert.equal(createdToolTarget({ ...mcp, structuredContent: { isError: true } }), undefined);
  assert.equal(createdToolTarget({ ...mcp, isError: true }), undefined);
  assert.equal(createdToolTarget({ ...mcp, toolName: "mcp__github__pull_request_read" }), undefined);
  assert.equal(createdToolTarget({ ...mcp, input: { ...mcp.input, repo: "other" } }), undefined);
  assert.equal(createdToolTarget({ ...mcp, structuredContent: { structuredContent: { status: "awaiting_user_submission" } } }), undefined);
  assert.equal(createdToolTarget(mcpCreate(issueUrl)), undefined);
});

test("postedCommentKey requires an unambiguous successful gh comment and matches either GitHub URL path", () => {
  const url = `${prUrl}#issuecomment-1`;
  const key = commentUrlKey("https://github.com/ACME/Demo/issues/1#issuecomment-1");
  assert.equal(key, "acme/demo#1:1");
  const bash = directCreate("gh pr comment 1 --body '@codex review'", `${url}\n`);
  assert.equal(postedCommentKey(bash), key);
  const structured = { output: url, exit_code: 0, truncated: false };
  assert.equal(postedCommentKey({ ...bash, content: [], structuredContent: structured }), key);
  assert.equal(postedCommentKey({ ...bash, structuredContent: { ...structured, exit_code: 1 } }), undefined);
  assert.equal(postedCommentKey({ ...bash, structuredContent: { ...structured, truncated: true } }), undefined);
  assert.equal(postedCommentKey(directCreate("echo gh pr comment", url)), undefined);
  assert.equal(postedCommentKey(directCreate("gh pr comment 1; echo other", url)), undefined);
  for (const command of [
    "gh pr comment 1 --edit-last --body test",
    "gh issue comment 1 --body test --edit-last=true --create-if-none",
    "rtk bypass gh pr comment 1 --delete-last --yes",
    'gh pr comment 1 --body --body-file "$mode"',
  ]) assert.equal(postedCommentKey(directCreate(command, url)), undefined);
  assert.equal(postedCommentKey(directCreate('gh pr comment 1 --body-file "$file"', url)), key);
  assert.equal(postedCommentKey(directCreate("gh pr comment 1 --body '--edit-last'", url)), key);
  assert.equal(postedCommentKey(directCreate(bash.input.command, `${url}\n${url}`)), undefined);
});

type RequestMessage = { role: string; content: string; customType?: string; details?: unknown };

function harness(dir: string, id: string, entries: unknown[] = [], mode: ExtensionContext["mode"] = "tui") {
  const file = join(dir, `${id}.jsonl`);
  const callbacks = new Map<string, (...args: any[]) => unknown>();
  const commands = new Map<string, { handler: (input: string, ctx: unknown) => Promise<void> }>();
  const tools = new Map<string, { execute: (...args: any[]) => Promise<{ content: Array<{ text: string }> }> }>();
  const notices: string[] = [];
  const turns: Array<{ message: { customType: string; content: string; details: unknown }; options: unknown }> = [];
  let editor = "";
  let idle = true;
  let hasPending = false;
  let model: object | undefined = {};
  let deliverWake = true;
  let wakeDispatchError: Error | undefined;
  let toolCalls = 0;
  const pickers: { title: string; items: string[] }[] = [];
  const confirmations: string[] = [];
  const stats = new Map<string, string | undefined>();
  const newSessionManager = () => ({ getSessionId: () => id, getSessionFile: () => file, getEntries: () => entries });
  let sessionManager = newSessionManager();
  const ctx = { mode, cwd: "/acme/shared", get model() { return model; }, isIdle: () => idle,
    hasPendingMessages: () => hasPending, get sessionManager() { return sessionManager; }, ui: {
    getEditorText: () => editor,
    setStatus: (key: string, value: string | undefined) => { stats.set(key, value); },
    notify: (notice: string) => { notices.push(notice); },
    select: async (title: string, items: string[]) => {
      pickers.push({ title, items });
      return title === "Agent PR Alerts inbox" ? items[0] : undefined;
    },
    confirm: async (_title: string, details: string) => { confirmations.push(details); return true; },
  } };
  const request = (messages: RequestMessage[]) => {
    const context = callbacks.get("context")?.({ messages }, ctx) as { messages: RequestMessage[] } | undefined;
    const projected = context?.messages ?? messages;
    callbacks.get("before_provider_request")?.({ payload: { messages: projected } }, ctx);
    return projected;
  };
  extension({ on: (key: string, callback: (...args: any[]) => unknown) => callbacks.set(key, callback),
    registerCommand: (key: string, command: unknown) => commands.set(key, command as never),
    registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    sendMessage: (message: typeof turns[number]["message"], options: { triggerTurn?: boolean }) => {
      if (wakeDispatchError) throw wakeDispatchError;
      turns.push({ message, options });
      if (deliverWake && options.triggerTurn) queueMicrotask(() => {
        idle = false;
        callbacks.get("agent_start")?.({}, ctx);
        request([{ role: "custom", ...message }]);
        idle = true;
        callbacks.get("agent_settled")?.({ aborted: false }, ctx);
      });
    },
  } as unknown as ExtensionAPI);
  const prepareTool = (name: string, args: unknown, signal?: AbortSignal) => {
    const toolCallId = `tool-${++toolCalls}`;
    const call = { toolCallId, toolName: name, input: args };
    callbacks.get("tool_call")?.(call, ctx);
    return async () => {
      try { return await tools.get(name)!.execute(toolCallId, args, signal, undefined, ctx); }
      finally { callbacks.get("tool_result")?.(call, ctx); }
    };
  };
  const start = ({ reload = false, duringStart }: { reload?: boolean; duringStart?: () => void } = {}) => {
    if (!reload) sessionManager = newSessionManager();
    const reason = reload ? "reload" : "startup";
    callbacks.get("session_start")?.({ reason }, ctx);
    duringStart?.();
    callbacks.get("resources_discover")?.({ reason, cwd: ctx.cwd }, ctx);
  };
  return { entries, notices, stats, pickers, confirmations, turns, get sessionManager() { return sessionManager; }, start,
    setEditor: (value: string) => { editor = value; },
    setHasPendingMessages: (value: boolean) => { hasPending = value; },
    setHasModel: (value: boolean) => { model = value ? {} : undefined; }, setWakeDelivery: (value: boolean) => { deliverWake = value; },
    setWakeDispatchError: (error?: Error) => { wakeDispatchError = error; }, setIdle: (value: boolean) => { idle = value; },
    save: () => { if (!existsSync(file)) writeFileSync(file, ""); },
    emit: (name: string, value = {}) => callbacks.get(name)?.(value, ctx),
    completeTool: (result: { toolName: string; input: unknown; toolCallId?: string | undefined; [key: string]: unknown }) => {
      const { toolName, input, parentToolCallId } = result;
      const toolCallId = result.toolCallId ?? `tool-${++toolCalls}`;
      callbacks.get("tool_call")?.({ toolCallId, toolName, input, parentToolCallId }, ctx);
      callbacks.get("tool_result")?.({ ...result, toolCallId }, ctx);
    },
    command: (input: string) => commands.get("agent-pr-alerts")!.handler(input, ctx),
    prepareTool, request,
    tool: (name: string, args: unknown, signal?: AbortSignal) => prepareTool(name, args, signal)(),
  };
}

function useFixtureEnv(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, overrides: NodeJS.ProcessEnv = {}) {
  const vars = ["AGENT_PR_ALERTS_BIN", "AGENT_PR_ALERTS_STATE_DIR", "AGENT_PR_ALERTS_TEST_API", "AGENT_PR_ALERTS_TEST_CLOCK", "NO_PROXY"] as const;
  const values = {
    ...Object.fromEntries(vars.map(name => [name, f.env[name]])),
    AGENT_PR_ALERTS_CONSUMER: undefined, PI_PROJECT_SLUG: undefined,
    ...overrides,
  };
  for (const [name, value] of Object.entries(values)) {
    const prior = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
}

function shellQuote(part: string) { return `'${part.replaceAll("'", "'\\''")}'`; }

function accelerateIdleDiscovery(t: TestContext) {
  const actual = globalThis.setTimeout;
  let polls = 0;
  t.mock.method(globalThis, "setTimeout", (callback: Parameters<typeof setTimeout>[0], delay?: number, ...args: unknown[]) => {
    if (delay === 15_000) { polls++; delay = 100; }
    return actual(callback, delay, ...args);
  });
  return () => polls;
}

function accelerateWakePolls(t: TestContext) {
  const actual = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: Parameters<typeof setTimeout>[0], delay?: number, ...args: unknown[]) =>
    actual(callback, delay === 2_000 ? 75 : delay, ...args));
}

async function observeSnapshots(f: Awaited<ReturnType<typeof fixture>>) {
  const wrapper = join(f.dir, "observe-cli");
  const log = join(f.dir, "snapshots.jsonl");
  const observer = fileURLToPath(new URL("./fixtures/observe-snapshots.mjs", import.meta.url));
  const command = [process.execPath, observer, f.env.AGENT_PR_ALERTS_BIN, log].map(shellQuote).join(" ");
  await writeFile(log, "");
  await writeFile(wrapper, `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o700 });
  type Observation = { type: "start"; args: string[] } | { type: "reply"; args: string[]; stdout: string };
  const observations = async () => (await readFile(log, "utf8")).split("\n").slice(0, -1).map(line => JSON.parse(line) as Observation);
  return { wrapper, observations };
}

function wakeFile(dir: string, consumer: string, extension: "sqlite3" | "cursor" | "pending") {
  return join(dir, `pi-wake-${createHash("sha256").update(consumer).digest("hex")}.${extension}`);
}

function wakeLocked(dir: string, consumer: string) {
  const file = wakeFile(dir, consumer, "sqlite3");
  if (!existsSync(file)) return false;
  const probe = new DatabaseSync(file);
  try {
    probe.exec("BEGIN EXCLUSIVE");
    return false;
  } catch (error) {
    if ((error as { errcode?: number }).errcode === 5) return true;
    throw error;
  } finally {
    probe.close();
  }
}

function simulateFilesystemWithoutBirthtime(t: TestContext, inbox: string) {
  const resolved = fs.realpathSync.native(inbox);
  const stat = fs.statSync;
  const mock = t.mock.method(fs, "statSync", (path: fs.PathLike, options?: fs.StatSyncOptions) => {
    if ((path === inbox || path === resolved) && options?.bigint) {
      const result = stat(path, { bigint: true });
      result.birthtimeNs = result.ctimeNs;
      return result;
    }
    return stat(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

function checkpointInbox(inbox: string) {
  const db = new DatabaseSync(inbox);
  try {
    db.exec("PRAGMA busy_timeout = 1500");
    assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, 0);
  } finally { db.close(); }
}

async function gateCli(f: Awaited<ReturnType<typeof fixture>>, name: string, prefix: string[]) {
  const wrapper = join(f.dir, name);
  const entered = `${wrapper}.entered`;
  const release = () => writeFile(`${wrapper}.release`, "");
  const matches = prefix.map((part, index) => `[ "$${index + 1}" = ${shellQuote(part)} ]`).join(" && ");
  await writeFile(wrapper, `#!/bin/sh
if ${matches} && [ ! -f ${shellQuote(entered)} ]; then
  touch ${shellQuote(entered)}
  while [ ! -f ${shellQuote(`${wrapper}.release`)} ]; do sleep 0.05; done
fi
exec ${shellQuote(f.env.AGENT_PR_ALERTS_BIN)} "$@"
`, { mode: 0o700 });
  f.beforeStop(release);
  return { wrapper, entered: () => eventually(() => existsSync(entered), Boolean, { condition: name }), release };
}

// This is the shared contract, independent of whether this package can wake or show a badge.
test("Pi can register, read, and acknowledge a numbered watch", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const chat = harness(f.dir, "compat");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });

  await chat.command(`watch ${prUrl}`);
  const ready = await f.waitForStatus(s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === epoch);
  f.target(1).checks = [check(1, "FAILURE", epoch + 1)];
  await f.time(ready.coverage[0].next_poll_at);
  const [event] = await eventually(f.inboxProbe("pi:compat"), rows => rows.length === 1);
  assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /check_failed/);
  await chat.command(`ack ${event.id}`);
  assert.deepEqual(await f.inbox("pi:compat"), []);
});

test("Pi auto-watches PR creations by default, with chat and profile opt-outs", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_AUTO_WATCH: undefined });
  const a = harness(f.dir, "auto");
  const optOut = harness(f.dir, "opt-out");
  const apiUrl = "https://github.com/acme/demo/pull/3";
  const mcpUrl = "https://github.com/acme/demo/pull/5";
  for (const chat of [a, optOut]) {
    chat.save();
    chat.start();
    t.after(() => { chat.emit("session_shutdown"); });
  }
  await a.command("auto status");
  assert.match(a.notices.at(-1)!, /Auto-watch on for PRs in this chat/);
  await optOut.command("auto off");
  optOut.emit("session_shutdown");
  optOut.start();
  await optOut.command("auto status");
  assert.match(optOut.notices.at(-1)!, /Auto-watch off/);

  const create = directCreate('gh pr create --body-file "$body_file"', prUrl);
  optOut.completeTool(create);
  a.completeTool({ ...create, toolName: "codemode" });
  a.completeTool(directCreate("gh issue create", issueUrl));
  a.completeTool(create);
  a.completeTool(directCreate("gh api -X POST repos/acme/demo/pulls", JSON.stringify({ html_url: apiUrl, number: 3 })));
  a.completeTool({ ...mcpCreate(mcpUrl), parentToolCallId: "script", toolCallId: "script/1" });
  const list = (chat: string) => f.jsonProbe<{ target: { number: number } }[]>("watch", "list", "--consumer", `pi:${chat}`);
  const watched = await eventually(list("auto"), rows => rows.length === 3);
  assert.deepEqual(watched.map(row => row.target.number).sort(), [1, 3, 5]);
  assert.deepEqual(await list("opt-out")(), []);
  await optOut.command("auto default");
  optOut.completeTool(mcpCreate(mcpUrl));
  await eventually(list("opt-out"), rows => rows.length === 1 && rows[0].target.number === 5);

  process.env.AGENT_PR_ALERTS_AUTO_WATCH = "off";
  const profile = harness(f.dir, "profile-off");
  profile.save();
  profile.start();
  t.after(() => { profile.emit("session_shutdown"); });
  await profile.command("auto status");
  assert.match(profile.notices.at(-1)!, /Auto-watch off/);
  profile.completeTool(create);
  assert.deepEqual(await list("profile-off")(), []);
  await profile.command("auto on");
  profile.completeTool(create);
  await eventually(list("profile-off"), rows => rows.length === 1 && rows[0].target.number === 1);
});

for (const kind of ["tool ID", "command alias", "failed add", "cancelled", "timeout"] as const) {
  test(`unwatch handles an earlier pending auto-watch (${kind})`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    const add = await gateCli(f, "hold-auto-watch", ["watch", "add"]);
    const removed = join(f.dir, "remove-dispatched");
    const cli = join(f.dir, "watch-and-unwatch-cli");
    await writeFile(cli, `#!/bin/sh
if [ "$1 $2" = 'watch remove' ]; then touch ${shellQuote(removed)}; fi
${kind === "failed add" ? `if [ "$1 $2" = 'watch add' ]; then
  touch ${shellQuote(`${add.wrapper}.entered`)}
  while [ ! -f ${shellQuote(`${add.wrapper}.release`)} ]; do sleep 0.05; done
  echo 'fixture refused watch' >&2
  exit 1
fi` : ":"}
exec ${shellQuote(add.wrapper)} "$@"
`, { mode: 0o700 });
    useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: cli });
    const id = "auto-watch-unwatch";
    const consumer = `pi:${id}`;
    const chat = harness(f.dir, id);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    chat.completeTool(directCreate("gh pr create --title Changes --body Summary", prUrl));
    await add.entered();
    const controller = new AbortController();
    if (kind === "timeout") {
      const timeout = AbortSignal.timeout;
      t.mock.method(AbortSignal, "timeout", (ms: number) => timeout(ms === 70_000 ? 50 : ms));
    }
    const unwatch = kind === "command alias" ? chat.command("unwatch acme/demo#1")
      : chat.tool("agent_pr_unwatch", { target: "1" }, controller.signal);
    if (kind === "timeout") {
      await assert.rejects(unwatch, /registration is still pending; no watch was removed/);
    } else {
      // The held add cannot have completed. Unwatch must not even dispatch its mutation yet.
      const raced = await Promise.race([unwatch.then(() => "removed"), delay(250, "waiting")]);
      assert.equal(raced, "waiting");
      if (kind === "cancelled") {
        controller.abort();
        await assert.rejects(unwatch, /aborted/i);
      }
    }
    assert.equal(existsSync(removed), false);
    await add.release();
    if (kind === "cancelled" || kind === "timeout") {
      await eventually(() => f.json<unknown[]>("watch", "list", "--consumer", consumer), rows => rows.length === 1);
      assert.equal(existsSync(removed), false);
    } else {
      const result = await unwatch;
      if (result) assert.equal(JSON.parse(result.content[0].text).removed, kind !== "failed add");
      else assert.match(chat.notices.at(-1) ?? "", /Watch stopped/);
      if (kind === "failed add") assert(chat.notices.some(notice => /fixture refused watch/.test(notice)));
      assert.deepEqual(await f.json<unknown[]>("watch", "list", "--consumer", consumer), []);
    }
  });
}

test("Pi forwards explicit event filters and updates without falling back to a broad watch", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  if (entry && !/possible values: all,/.test(await f.cli("watch", "add", "--help"))) {
    t.skip("Published CLI predates target-aware filters");
    return;
  }
  // Exercise filter errors, not the extension's first auto-start deadline.
  await f.cli("service", "start");
  await f.waitForDaemonReady();
  useFixtureEnv(t, f);
  const chat = harness(f.dir, "filters");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });

  const list = () => f.json<Array<{ id: number; groups: string[] }>>("watch", "list", "--consumer", "pi:filters");
  const reactions = hasReactions ? ["reactions"] : [];
  const issueGroups = ["comments", "state", ...reactions];
  await assert.rejects(chat.tool("agent_pr_watch", { target: issueUrl, events: ["ci"] }),
    new RegExp(`allowed groups: ${issueGroups.join(", ")} \\(or all\\)`));
  await chat.command(`watch ${prUrl} --events all,ci`);
  assert.match(chat.notices.at(-1) ?? "", /use --events all by itself/);
  assert.deepEqual(await list(), []);

  const reply = await chat.tool("agent_pr_watch", { target: issueUrl, events: ["comments"] });
  const issue = JSON.parse(reply.content[0].text);
  assert.deepEqual(issue.groups, ["comments"]);
  const reset = await chat.tool("agent_pr_watch", { target: issueUrl, events: ["all"] });
  assert.equal(JSON.parse(reset.content[0].text).id, issue.id);
  assert.deepEqual(JSON.parse(reset.content[0].text).groups, issueGroups);
  await chat.command(`watch ${prUrl} --events ci`);
  const [pr] = await list();
  assert.match(chat.notices.at(-1) ?? "", /events: ci$/);
  await chat.command(`watch ${prUrl}`);
  assert.match(chat.notices.at(-1) ?? "", /events: ci$/);
  await chat.command(`watch ${prUrl} --events all`);
  const groups = ["comments", "reviews", "ci", "state", "conflicts", ...reactions];
  assert(chat.notices.at(-1)?.endsWith(`events: ${groups.join(", ")}`));
  assert.deepEqual(await list().then(rows => rows.map(row => [row.id, row.groups])), [[pr.id, groups], [issue.id, issueGroups]]);
  await chat.command("list");
  assert(chat.pickers.at(-1)?.items.some(item => item.endsWith(`events: ${groups.join(", ")}`)));
});

test("Pi scopes to the saved chat; opts in to issue creation, resumes backlog, and does not inherit a fork", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_AUTO_WATCH: undefined });
  const a = harness(f.dir, "a");
  const b = harness(f.dir, "b");
  const second = harness(f.dir, "a");
  t.after(() => { a.emit("session_shutdown"); b.emit("session_shutdown"); second.emit("session_shutdown"); });
  a.start();
  b.start();
  await a.command(`watch ${prUrl}`);
  assert(a.notices.some(notice => notice.includes("before adding a watch")));
  assert.equal(f.requestLog.length, 0);
  a.save();
  await a.command(`watch ${prUrl}`);
  a.completeTool(directCreate("gh issue create --title Demo", issueUrl)); // Issues still require opt-in.
  await a.command("auto on");
  a.completeTool(directCreate("gh issue create --title Demo", issueUrl, true));
  a.completeTool(directCreate("gh issue view 2", issueUrl));
  assert.equal((await f.json<unknown[]>("watch", "list", "--consumer", "pi:a")).length, 1);
  a.completeTool(directCreate("gh issue create --title Demo", issueUrl));
  const ready = await f.waitForStatus(s => s.active_watches === 2 && s.coverage.every(row => row.last_ok_at === epoch));
  assert.deepEqual(await f.json<unknown[]>("watch", "list", "--consumer", "pi:b"), []);
  const at = Math.max(...ready.coverage.map(row => row.next_poll_at));
  await eventually(() => a.stats.has("agent-pr-alerts"), Boolean);
  second.setEditor("another draft");
  second.start();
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
  resume.start();
  fork.start();
  await resume.command("auto status");
  await fork.command("auto status");
  assert(resume.notices.some(n => n.includes("Auto-watch on for PRs and issues")));
  assert(fork.notices.some(n => n.includes("Auto-watch on for PRs in this chat")));
  await eventually(() => resume.stats.get("agent-pr-alerts"), state => state === "PR alerts: 1 unread");
  assert.equal(resume.turns.length, 0, "resume doesn't wake for unread backlog");
  assert.equal(fork.stats.get("agent-pr-alerts"), undefined);
  assert.equal(b.stats.get("agent-pr-alerts"), undefined);

  await f.cli("service", "stop");
  await eventually(() => resume.stats.get("agent-pr-alerts"), state => state === "PR alerts: 1 unread · polling paused");
  resume.emit("session_shutdown");
  resume.start();
  await eventually(() => resume.stats.get("agent-pr-alerts"), state => state === "PR alerts: 1 unread · polling paused");
  assert.equal(fork.stats.get("agent-pr-alerts"), undefined);
  await f.waitForStop(true);

  await f.cli("service", "start");
  await f.cli("watch", "remove", prUrl, "--consumer", "pi:a");
  await f.cli("watch", "remove", issueUrl, "--consumer", "pi:a");
  await f.waitForStop();
  resume.emit("session_shutdown");
  resume.start();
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
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });

  f.target(1).mergeable = "MERGEABLE";
  await chat.command(`watch ${prUrl}`);
  const polled = await f.waitForPoll(prUrl);
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  f.target(1).mergeable = "CONFLICTING";
  await f.time(polled.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /merge_conflict_detected/);
  await chat.command("inbox");
  assert.match(chat.confirmations[0], /merge conflict detected/);
  assert.deepEqual(await f.inbox("pi:conflicts"), []);
});

test("Pi keeps its inbox cursor while the running daemon is replaced", {
  skip: publishedCli ? "requires the checkout startup gate" : false,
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
  const [existing] = await eventually(f.inboxProbe("pi:upgrade"), rows => rows.length === 1);
  const { next_poll_at: due } = await f.waitForPoll(prUrl);
  chat.start();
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
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  await chat.command("auto on");
  for (const command of ["gh pr merge 1 --squash", "git push origin main"]) {
    chat.completeTool({ toolName: "bash", isError: false, input: { command },
      content: [{ type: "text", text: commitUrl }] });
  }
  assert.deepEqual(await f.json<unknown[]>("watch", "list", "--consumer", "pi:commit"), []);
  await chat.command(`watch ${prUrl} --merge-commit`);
  assert(chat.notices.some(n => n.includes(commitUrl)));
  const tool = await chat.tool("agent_pr_watch", { target: prUrl, merge_commit: true, events: ["all"] });
  const watch = JSON.parse(tool.content[0].text);
  assert.equal(watch.target.sha, sha);
  assert.deepEqual(watch.groups, ["ci"]);
  await chat.command(`watch ${commitUrl}/?source=example`);
  assert(chat.notices.at(-1)?.includes(commitUrl));
  await chat.command(`watch acme/demo@${sha}`);
  const ready = await f.waitForStatus(s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === epoch);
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

  const next = await f.waitForStatus(s => s.coverage[0]?.last_ok_at === at);
  commit.checks = [check(1, "SUCCESS", at + 1)];
  await f.time(next.coverage[0].next_poll_at);
  await eventually(f.inboxProbe("pi:commit"), rows => rows.some(row => row.kind === "check_recovered")
    && (!hasRollups || rows.some(row => row.kind === "checks_passed")));
  const inboxText = (await chat.tool("agent_pr_inbox", {})).content[0].text;
  assert.match(inboxText, /check_recovered/);
  assert.equal(inboxText.includes("checks_passed"), hasRollups);
  await chat.command("inbox");
  assert.match(chat.confirmations.at(-1)!, /check recovered/);
  if (hasRollups) {
    await chat.command("inbox");
    assert.match(chat.confirmations.at(-1)!, /all checks passed \(1 passed\)/);
  }
  assert.deepEqual(await f.inbox("pi:commit"), []);
});

test("Pi explains an older CLI when registering a commit watch", {
  skip: supports(minimumCommitWatchCli), timeout: 35_000,
}, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const chat = harness(f.dir, "older");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  for (const input of [`watch ${commitUrl}`, `watch ${prUrl} --merge-commit`]) {
    await chat.command(input);
    assert.match(chat.notices.at(-1) ?? "", /Commit watches need agent-pr-alerts .*Update the CLI/);
  }
  assert.deepEqual(await f.json<unknown[]>("watch", "list", "--consumer", "pi:older"), []);
});

test("project consumer survives session rotation, supports ack_ids/ack_all and helpful delivery_id hints", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const consumer = "project:ft891-demo";

  const first = harness(f.dir, "rot-1");
  first.save();
  const bridge = (globalThis as Record<symbol, { setConsumer(id: string, consumer: string | undefined): void }>)[Symbol.for("pi.agent-pr-alerts.bridge.v1")];
  t.after(() => { bridge.setConsumer("rot-1", undefined); bridge.setConsumer("rot-2", undefined); });
  first.start({ duringStart: () => bridge.setConsumer("rot-1", consumer) });
  await first.tool("agent_pr_watch", { target: prUrl });
  const ready = await f.waitForStatus(s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === epoch);
  assert.equal((await f.json<unknown[]>("watch", "list", "--consumer", "project:ft891-demo")).length, 1);

  // Rotate to a brand-new Pi chat ID attached to the same project slug.
  first.emit("session_shutdown");
  const second = harness(f.dir, "rot-2");
  second.save();
  bridge.setConsumer("rot-2", consumer);
  second.start();
  bridge.setConsumer("rot-2", consumer); // Re-registering the same effective consumer is harmless.
  t.after(() => { second.emit("session_shutdown"); });

  await eventually(() => second.stats.has("agent-pr-alerts"), Boolean);

  const at = ready.coverage[0].next_poll_at;
  f.target(1).checks = [check(1, "FAILURE", at - 1)];
  await f.time(at);
  await eventually(() => second.turns, rows => rows.length === 1);

  // Bad delivery_id should return an actionable hint listing unread delivery IDs.
  await assert.rejects(
    second.tool("agent_pr_inbox", { delivery_id: 99999 }),
    /unread delivery IDs for project:ft891-demo/,
  );

  // Bad ack delivery_ids should also return the unread delivery IDs hint.
  await assert.rejects(
    second.tool("agent_pr_ack", { delivery_ids: [99999] }),
    /unread delivery IDs for project:ft891-demo/,
  );

  // agent_pr_ack({ all: true }) acknowledges unread deliveries cleanly.
  const ackRes = await second.tool("agent_pr_ack", { all: true });
  const ackJson = JSON.parse(ackRes.content[0].text);
  assert.equal(ackJson.consumer, "project:ft891-demo");
  assert.equal(ackJson.acknowledged.length, 1);
  assert.deepEqual(await f.inbox("project:ft891-demo"), []);

  // agent_pr_unwatch removes a finished watch cleanly.
  const unwatchRes = await second.tool("agent_pr_unwatch", { target: prUrl });
  assert.equal(JSON.parse(unwatchRes.content[0].text).removed, true);
  assert.deepEqual(await f.json<unknown[]>("watch", "list", "--consumer", "project:ft891-demo"), []);
});

test("a new chat with backlog does not block an older chat from waking for unannounced feedback", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  const { wrapper, observations } = await observeSnapshots(f);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: wrapper });
  const consumer = "pi:owner";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const first = harness(f.dir, "owner");
  first.save();
  first.start();
  f.beforeStop(() => { first.emit("session_shutdown"); });
  await eventually(() => first.stats.has("agent-pr-alerts"), Boolean);
  const second = harness(f.dir, "contender", [{ type: "custom", customType: "agent-pr-alerts:consumer",
    data: { id: "contender", consumer } }]);
  second.setEditor("waiting on a draft");
  second.save();
  second.start();
  f.beforeStop(() => { second.emit("session_shutdown"); });
  await eventually(() => second.stats.has("agent-pr-alerts"), Boolean);

  const cursor = wakeFile(f.dir, consumer, "cursor");
  const pr = f.target(1);
  pr.timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => first.turns, rows => rows.length === 1);
  await eventually(() => existsSync(cursor), Boolean);
  await eventually(() => second.stats.get("agent-pr-alerts"), value => value === "PR alerts: 1 unread");
  assert.equal(second.turns.length, 0);
  const [announced] = await f.inbox(consumer);
  first.setEditor("still working");
  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  pr.timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  for (const chat of [first, second]) {
    await eventually(() => chat.stats.get("agent-pr-alerts"), value => value === "PR alerts: 2 unread");
  }
  assert.equal(first.turns.length, 1);
  assert.equal(second.turns.length, 0);

  first.emit("session_shutdown");
  const newcomer = harness(f.dir, "newcomer", [{ type: "custom", customType: "agent-pr-alerts:consumer",
    data: { id: "newcomer", consumer } }]);
  newcomer.save();
  newcomer.start();
  f.beforeStop(() => { newcomer.emit("session_shutdown"); });
  await eventually(() => newcomer.stats.get("agent-pr-alerts"), value => value === "PR alerts: 2 unread");
  assert.equal(wakeLocked(f.dir, consumer), false, "a baseline-only or busy chat may not keep the lease");

  const beforeHandoff = (await observations()).length;
  second.setEditor("");
  await eventually(() => second.turns, rows => rows.length === 1);
  const takeover = (await observations()).slice(beforeHandoff).find(row => row.type === "reply" &&
    row.args[row.args.indexOf("--after") + 1] === String(announced.id));
  assert(takeover?.type === "reply", "the contender queried from the previous owner's admission cursor");
  assert.equal(JSON.parse(takeover.stdout).new_unread, 1);
  assert.equal(first.turns.length, 1);
  assert.equal(newcomer.turns.length, 0);
});

test("a newly acquired wake lease rechecks its snapshot after another chat acknowledges", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  const wrapper = join(f.dir, "snapshot-before-ack");
  const received = join(f.dir, "received-snapshot");
  const allowed = join(f.dir, "allow-snapshot");
  const unblock = () => writeFile(allowed, "");
  await writeFile(wrapper, `#!/bin/sh
if [ "$1 $2" = 'events snapshot' ] && [ ! -f ${shellQuote(received)} ]; then
  snapshot=$(${shellQuote(f.env.AGENT_PR_ALERTS_BIN)} "$@") || exit "$?"
  if printf '%s\\n' "$snapshot" | grep -Eq '"new_unread":[[:space:]]*1[,}]'; then
    touch ${shellQuote(received)}
    while [ ! -f ${shellQuote(allowed)} ]; do sleep 0.05; done
  fi
  printf '%s\\n' "$snapshot"
  exit 0
fi
exec ${shellQuote(f.env.AGENT_PR_ALERTS_BIN)} "$@"
`, { mode: 0o700 });
  f.beforeStop(unblock);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: wrapper });
  const consumer = "pi:ack-before-claim";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, "ack-before-claim");
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => existsSync(received), Boolean);
  const [delivery] = await f.inbox(consumer);
  const previousOwner = new DatabaseSync(wakeFile(f.dir, consumer, "sqlite3"));
  try {
    previousOwner.exec("BEGIN EXCLUSIVE");
    await f.cli("events", "ack", String(delivery.id), "--consumer", consumer);
  } finally { previousOwner.close(); }
  await unblock();
  await chat.tool("agent_pr_unwatch", { target: issueUrl });
  await eventually(() => chat.stats.get("agent-pr-alerts"), value => value === undefined);
  assert.deepEqual(chat.turns, []);
  assert.equal(wakeLocked(f.dir, consumer), false);
  assert.equal(existsSync(wakeFile(f.dir, consumer, "cursor")), false);
});

test("a failed cursor write stays visible and prevents replay after the wake owner exits", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  useFixtureEnv(t, f, { PI_PROJECT_SLUG: "wake-recovery" });
  const consumer = "project:wake-recovery";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const owner = harness(f.dir, "wake-recovery-owner");
  const contender = harness(f.dir, "wake-recovery-contender");
  contender.setEditor("waiting on a draft");
  for (const chat of [owner, contender]) {
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  }
  const cursor = wakeFile(f.dir, consumer, "cursor");
  const pending = wakeFile(f.dir, consumer, "pending");
  const blockedWrite = `${cursor}.tmp`;
  await mkdir(blockedWrite);
  const pr = f.target(1);
  pr.timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => owner.notices, rows => rows.some(row => row.includes("Could not finish the wake handoff")));
  assert.equal(owner.turns.length, 1);
  assert.equal(existsSync(cursor), false);
  assert.equal(existsSync(pending), true, "failed checkpoint leaves a marker before releasing the lease");
  owner.emit("session_shutdown");
  assert.equal(wakeLocked(f.dir, consumer), false);
  await rmdir(blockedWrite);

  contender.setEditor("");
  await eventually(() => contender.notices, rows => rows.some(row => row.includes("needs Pi wake recovery")));
  assert.match(contender.stats.get("agent-pr-alerts")!, /1 unread · wake state unavailable/);
  assert.equal(contender.turns.length, 0);
  assert.equal(wakeLocked(f.dir, consumer), false);
  assert.equal((await f.inbox(consumer)).length, 1);

  // Offline recovery clears only the marker. A reopened chat starts from the unread baseline.
  contender.emit("session_shutdown");
  await unlink(pending);
  contender.start();
  await eventually(() => contender.stats.get("agent-pr-alerts"), value => value === "PR alerts: 1 unread");
  assert.equal(contender.turns.length, 0);
  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  pr.timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  await eventually(() => contender.turns, rows => rows.length === 1);
  assert.equal(existsSync(pending), false);
  assert.equal((await f.inbox(consumer)).length, 2);
});

test("an idle chat discovers a watch added by another chat after an empty baseline", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f, { PI_PROJECT_SLUG: "idle-discovery" });
  const discoveryPolls = accelerateIdleDiscovery(t);
  const consumer = "project:idle-discovery";
  const first = harness(f.dir, "idle-first");
  const second = harness(f.dir, "idle-second");
  for (const chat of [first, second]) {
    chat.save();
    chat.start();
    t.after(() => { chat.emit("session_shutdown"); });
    await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  }
  assert.equal(existsSync(join(f.dir, "watch.sqlite3")), false);
  await first.tool("agent_pr_watch", { target: prUrl });
  const ready = await f.waitForPoll(prUrl);
  first.emit("session_shutdown");
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => second.turns, rows => rows.length === 1, { condition: "idle chat to discover the new watch" });
  assert(discoveryPolls() >= 2);
  assert.equal(first.turns.length, 0);
});

test("a paused chat detects an external resume without waking on its existing backlog", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f, { PI_PROJECT_SLUG: "paused-discovery" });
  const consumer = "project:paused-discovery";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const pr = f.target(1);
  pr.timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(f.inboxProbe(consumer), rows => rows.length === 1);
  await f.cli("service", "stop");
  await f.waitForStop(true);
  const discoveryPolls = accelerateIdleDiscovery(t);

  const chat = harness(f.dir, "paused-discovery");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  await eventually(() => discoveryPolls(), n => n >= 2);
  assert.equal(chat.stats.get("agent-pr-alerts"), "PR alerts: 1 unread · polling paused");
  assert.equal((await f.status()).running, false);
  assert.equal(chat.turns.length, 0);

  await f.add(1, consumer);
  await eventually(() => chat.stats.get("agent-pr-alerts"), value => value === "PR alerts: 1 unread");
  assert.equal(wakeLocked(f.dir, consumer), false);
  assert.equal(chat.turns.length, 0);
  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  pr.timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
});

test("an owner releases its wake lease when snapshot polling terminates", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  const consumer = "project:failed-owner";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const wrapper = join(f.dir, "snapshot-wrapper");
  const fail = join(f.dir, "snapshot-failure");
  await writeFile(wrapper, `#!/bin/sh
if [ "$1 $2" = 'events snapshot' ] && [ -f ${shellQuote(fail)} ]; then
  echo "error: unrecognized subcommand 'snapshot'" >&2
  exit 2
fi
exec ${shellQuote(f.env.AGENT_PR_ALERTS_BIN)} "$@"
`, { mode: 0o700 });
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: wrapper, PI_PROJECT_SLUG: "failed-owner" });
  const first = harness(f.dir, "failed-owner");
  first.setWakeDelivery(false);
  first.save();
  first.start();
  f.beforeStop(() => { first.emit("session_shutdown"); });
  await eventually(() => first.stats.has("agent-pr-alerts"), Boolean);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => first.turns, rows => rows.length === 1);
  assert.equal(wakeLocked(f.dir, consumer), true);
  await writeFile(fail, "");
  await eventually(() => first.stats.get("agent-pr-alerts"), value => value === "PR alerts: update CLI to enable wake");
  assert.equal(wakeLocked(f.dir, consumer), false);
  assert.match(await readFile(wakeFile(f.dir, consumer, "pending"), "utf8"), /^unconfirmed /);
  assert.equal(existsSync(wakeFile(f.dir, consumer, "cursor")), false);
  assert.equal((await f.inbox(consumer)).length, 1);
});

test("Pi keeps the wake cursor through a checkpoint when birthtime is reported as ctime", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  accelerateWakePolls(t);
  const id = "wake-without-birthtime";
  const consumer = `pi:${id}`;
  const inbox = join(f.dir, "watch.sqlite3");
  await f.add(1, consumer);
  const first = await f.waitForPoll(prUrl);
  f.target(1).timeline = [comment(1, first.next_poll_at - 1)];
  await f.time(first.next_poll_at);
  await eventually(f.inboxProbe(consumer), rows => rows.length === 1);
  const next = await f.waitForPoll(prUrl, first.next_poll_at);
  checkpointInbox(inbox);
  simulateFilesystemWithoutBirthtime(t, inbox);
  const before = fs.statSync(inbox, { bigint: true });
  const chat = harness(f.dir, id);
  chat.setEditor("hold automatic wakes until after the checkpoint");
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.get("agent-pr-alerts"), status => status === "PR alerts: 1 unread");

  f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  const [, latest] = await eventually(f.inboxProbe(consumer), rows => rows.length === 2);
  checkpointInbox(inbox);
  const after = fs.statSync(inbox, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.notEqual(after.ctimeNs, before.ctimeNs);
  await chat.command(`unwatch ${issueUrl}`);
  assert.deepEqual(chat.turns, []);
  chat.setEditor("");
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.equal((await readFile(wakeFile(f.dir, consumer, "cursor"), "utf8")).trim().split(" ")[1], String(latest.id));
});

test("wake files follow the raw CLI profile through a symlink and parent traversal", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const parent = join(f.dir, "real-parent");
  const target = join(parent, "symlink-target");
  const link = join(f.dir, "long-path-to-symlink-".repeat(5)); // Force the CLI's raw-path socket hash.
  const dir = join(parent, "profile");
  const normalized = join(f.dir, "profile");
  await mkdir(target, { recursive: true });
  await symlink(target, link);
  f.env.AGENT_PR_ALERTS_STATE_DIR = `${link}/../profile`;
  useFixtureEnv(t, f);
  accelerateWakePolls(t);
  const id = "symlink-profile";
  const consumer = `pi:${id}`;
  const chat = harness(f.dir, id);
  chat.setWakeDelivery(false);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await chat.tool("agent_pr_inbox", {});
  assert.equal(existsSync(dir), false, "a path lookup and inbox read must not create the profile");

  await chat.tool("agent_pr_watch", { target: prUrl });
  const ready = await f.waitForPoll(prUrl);
  assert.equal(existsSync(join(dir, "watch.sqlite3")), true);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  const [wake] = await eventually(() => chat.turns, rows => rows.length === 1);
  assert.equal(wakeLocked(dir, consumer), true);
  const pending = wakeFile(dir, consumer, "pending");
  assert.match(await readFile(pending, "utf8"), /^starting /);
  chat.emit("agent_start");
  chat.request([{ role: "custom", ...wake.message }]);
  const [delivery] = await f.inbox(consumer);
  assert.equal((await readFile(wakeFile(dir, consumer, "cursor"), "utf8")).trim().split(" ")[1], String(delivery.id));
  assert.equal(wakeLocked(dir, consumer), false);
  assert.equal(existsSync(pending), false);
  assert.deepEqual(JSON.parse((await chat.tool("agent_pr_ack", { all: true })).content[0].text).acknowledged, [delivery.id]);
  assert.deepEqual(await f.inbox(consumer), []);
  assert.equal(existsSync(normalized), false);
});

test("a wake cursor from a replaced inbox does not suppress new deliveries", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const consumer = "pi:reset-inbox";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  await writeFile(wakeFile(f.dir, consumer, "cursor"), "0:0 10000\n");
  const chat = harness(f.dir, "reset-inbox");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
});

test("consumer defaults survive restart and bridge removal; invalid CLI IDs are not persisted", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f, { PI_PROJECT_SLUG: "configured" });
  const id = "consumer-default";
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  const other = harness(f.dir, "other-live-session");
  other.save();
  other.start();
  t.after(() => { other.emit("session_shutdown"); });
  const bridge = (globalThis as Record<symbol, { setConsumer(id: string, consumer: string | undefined): void;
    getConsumer(id: string): string | undefined }>)[Symbol.for("pi.agent-pr-alerts.bridge.v1")];
  assert.equal(bridge.getConsumer(id), "project:configured");
  await chat.command("consumer project:owner/repo");
  assert.match(chat.notices.at(-1)!, /Invalid consumer ID/);
  assert.equal(chat.entries.length, 0);
  await chat.command("consumer -manual");
  assert.equal(bridge.getConsumer(id), "-manual");
  await chat.command(`watch ${prUrl}`);
  assert.equal((await f.json<unknown[]>("watch", "list", "--consumer=-manual")).length, 1);
  bridge.setConsumer(id, "project:registered");
  assert.equal(bridge.getConsumer(id), "-manual");
  chat.emit("session_shutdown");
  chat.start();
  assert.equal(bridge.getConsumer(id), "-manual");
  await chat.command("consumer default");
  assert.equal(bridge.getConsumer(id), "project:registered");
  bridge.setConsumer(id, undefined);
  assert.equal(bridge.getConsumer(id), "project:configured");
  chat.emit("session_shutdown");
  chat.start();
  assert.equal(bridge.getConsumer(id), "project:configured");
  bridge.setConsumer(id, "project:bridge");
  await chat.command("consumer");
  assert.match(chat.notices.at(-1)!, /consumer: project:bridge/);
  assert.equal(bridge.getConsumer("other-live-session"), "project:configured");
  bridge.setConsumer(id, "bad/id");
  assert.equal(bridge.getConsumer(id), "project:bridge");
  bridge.setConsumer(id, undefined);
  assert.equal(bridge.getConsumer(id), "project:configured");
  chat.emit("session_shutdown");
  assert.equal(bridge.getConsumer(id), undefined);
  bridge.setConsumer(id, "project:detached");
  assert.equal(bridge.getConsumer(id), "project:detached");
  assert.equal(bridge.getConsumer("other-live-session"), "project:configured");
  bridge.setConsumer(id, undefined);
});

test("manual consumer changes wait for a saved Pi session before requiring reopen", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const chat = harness(f.dir, "unsaved-consumer");
  chat.start(); // Pi gives saved-capable sessions a path before it writes their first message.
  f.beforeStop(() => { chat.emit("session_shutdown"); });

  for (const value of ["project:example", "default"]) {
    await chat.command(`consumer ${value}`);
    assert.match(chat.notices.at(-1) ?? "", /Send a message or resume a saved chat/);
  }
  assert.deepEqual(chat.entries, []);
  await chat.command("consumer");
  assert.match(chat.notices.at(-1) ?? "", /consumer: pi:unsaved-consumer/);
  assert.doesNotMatch(chat.stats.get("agent-pr-alerts") ?? "", /inbox changed/);

  chat.save();
  await chat.command("consumer project:example");
  assert.match(chat.notices.at(-1) ?? "", /consumer set to project:example/);
  assert.match(chat.stats.get("agent-pr-alerts") ?? "", /inbox changed; close and reopen/);
  chat.emit("session_shutdown");
  chat.start();
  const result = await chat.tool("agent_pr_unwatch", { target: issueUrl });
  assert.equal(JSON.parse(result.content[0].text).consumer, "project:example");
});

test("switching consumers aborts a watch whose CLI capability check is still pending", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  const gate = await gateCli(f, "watch-help-gate", ["watch", "add", "--help"]);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: gate.wrapper });
  const chat = harness(f.dir, "switch-watch");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  const blocked = assert.rejects(chat.tool("agent_pr_watch", { target: commitUrl }), /aborted/i);
  void blocked.catch(() => {});
  try {
    await gate.entered();
    await chat.command("consumer project:switched");
  } finally {
    await gate.release();
  }
  await blocked;
  for (const consumer of ["pi:switch-watch", "project:switched"]) {
    assert.deepEqual(await f.json<unknown[]>("watch", "list", "--consumer", consumer), []);
  }
});

test("a failed unread hint lookup does not report an empty inbox", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  await f.add(1, "pi:unavailable-hint");
  await f.cli("service", "stop");
  await f.waitForStop(true);
  const chat = harness(f.dir, "unavailable-hint");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  await assert.rejects(chat.tool("agent_pr_inbox", { delivery_id: 99999 }), /Could not retrieve unread delivery IDs/);
});

test("agent_pr_ack all pages through the snapshot without acknowledging arrivals between batches", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  const consumer = "pi:ack-pages";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const pr = f.target(1);
  pr.checks = Array.from({ length: 101 }, (_, i) => check(i + 1, "FAILURE", ready.next_poll_at - 1));
  await f.time(ready.next_poll_at);
  const snapshot = async () => JSON.parse(await f.cli("events", "snapshot", "--consumer", consumer)) as { unread: number; cursor: number };
  const before = await eventually(snapshot, row => row.unread === 101);
  const inbox = join(f.dir, "watch.sqlite3");
  checkpointInbox(inbox);
  simulateFilesystemWithoutBirthtime(t, inbox);

  // Let another delivery commit after the tool captures its snapshot and before its first ack.
  const gate = await gateCli(f, "ack-gate", ["events", "ack"]);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: gate.wrapper });
  const chat = harness(f.dir, "ack-pages");
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await assert.rejects(chat.tool("agent_pr_ack", { delivery_ids: Array.from({ length: 101 }, (_, i) => i + 1) }),
    /at most 100 delivery IDs/);
  await assert.rejects(chat.tool("agent_pr_ack", { all: true, delivery_ids: [before.cursor] }), /not both/);
  assert.equal((await snapshot()).unread, 101);
  const ack = chat.tool("agent_pr_ack", { all: true });
  void ack.catch(() => {});
  let later;
  try {
    await gate.entered();
    const ctime = fs.statSync(inbox, { bigint: true }).ctimeNs;
    const next = await f.waitForPoll(prUrl, ready.next_poll_at);
    pr.timeline = [comment(1, next.next_poll_at - 1)];
    await f.time(next.next_poll_at);
    later = await eventually(snapshot, row => row.unread === 102);
    checkpointInbox(inbox);
    assert.notEqual(fs.statSync(inbox, { bigint: true }).ctimeNs, ctime);
  } finally {
    await gate.release();
  }
  const result = JSON.parse((await ack).content[0].text);
  assert.equal(result.consumer, consumer);
  assert.equal(result.acknowledged.length, 101);
  assert.equal(result.acknowledged.at(-1), before.cursor);
  assert.deepEqual((await f.inbox(consumer)).map(row => row.id), [later.cursor]);
});

test("agent_pr_ack all reports which IDs were acknowledged when a later batch fails", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const consumer = "pi:partial-ack";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  f.target(1).checks = Array.from({ length: 101 }, (_, i) => check(i + 1, "FAILURE", ready.next_poll_at - 1));
  await f.time(ready.next_poll_at);
  const page = await eventually(f.inboxProbe(consumer), rows => rows.length === 100);
  const ids = page.map(delivery => delivery.id);
  const remaining = ids.at(-1)! + 1;
  const wrapper = join(f.dir, "later-ack-fails");
  await writeFile(wrapper, `#!/bin/sh
if [ "$1 $2 $3" = 'events ack ${remaining}' ]; then
  echo 'fixture refused second batch' >&2
  exit 1
fi
exec ${shellQuote(f.env.AGENT_PR_ALERTS_BIN)} "$@"
`, { mode: 0o700 });
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: wrapper });
  const chat = harness(f.dir, "partial-ack");
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await assert.rejects(chat.tool("agent_pr_ack", { all: true }), (error: Error) => {
    assert.match(error.message, /Acknowledgement stopped for pi:partial-ack:.*fixture refused second batch/);
    assert(error.message.includes(`Confirmed acknowledged delivery IDs: ${ids.join(", ")}.`));
    assert.match(error.message, /list unread deliveries with agent_pr_inbox.*rather than retrying all: true/);
    return true;
  });
  assert.deepEqual((await f.inbox(consumer)).map(delivery => delivery.id), [remaining]);
});

for (const replacedDuring of ["inbox", "ack"] as const) {
  test(`agent_pr_ack all detects an inbox replacement during ${replacedDuring} and reports only confirmed IDs`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    const profile = join(f.dir, "replacement-profile");
    await mkdir(profile);
    const database = join(profile, "watch.sqlite3");
    const ack = join(profile, "ack-dispatched");
    const wrapper = join(f.dir, "replacement-cli");
    const delivery = { version: 1, id: 1, consumer: "pi:ack-replacement", kind: "comment_created", target_url: prUrl };
    await writeFile(database, "");
    await writeFile(wrapper, `#!/bin/sh
set -eu
replace_inbox() {
  mv ${shellQuote(database)} ${shellQuote(`${database}.old`)}
  touch ${shellQuote(database)}
}
case "$1 $2" in
  'doctor --json') printf '%s\\n' ${shellQuote(JSON.stringify({ state_dir: profile }))} ;;
  'events snapshot') printf '%s\\n' '{"unread":1,"active_watches":0,"cursor":1,"new_unread":0,"paused":false}' ;;
  'events inbox')
    ${replacedDuring === "inbox" ? "replace_inbox" : ":"}
    printf '%s\\n' ${shellQuote(JSON.stringify([delivery]))} ;;
  'events ack')
    touch ${shellQuote(ack)}
    ${replacedDuring === "ack" ? "replace_inbox" : ":"}
    printf '%s\\n' '{}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
    useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: wrapper });
    const chat = harness(f.dir, "ack-replacement");
    chat.save();
    chat.start();
    t.after(() => { chat.emit("session_shutdown"); });
    await assert.rejects(chat.tool("agent_pr_ack", { all: true }), (error: Error) => {
      assert.match(error.message, /inbox changed/);
      assert.equal(error.message.includes("Confirmed acknowledged delivery IDs: 1."), replacedDuring === "ack");
      return true;
    });
    assert.equal(existsSync(`${database}.old`), true);
    assert.equal(existsSync(ack), replacedDuring === "ack");
  });
}

async function switchableCliProfile(t: TestContext, from: Awaited<ReturnType<typeof fixture>>, to: Awaited<ReturnType<typeof fixture>>, switchOnAck = false) {
  const wrapper = join(from.dir, "switchable-profile-cli");
  const switched = join(from.dir, "new-profile-installed");
  await writeFile(wrapper, `#!/bin/sh
set -eu
${switchOnAck ? `if [ "$1 $2" = 'events ack' ]; then touch ${shellQuote(switched)}; fi` : ":"}
if [ -z "\${AGENT_PR_ALERTS_STATE_DIR:-}" ]; then
  if [ -f ${shellQuote(switched)} ]; then AGENT_PR_ALERTS_STATE_DIR=${shellQuote(to.dir)}
  else AGENT_PR_ALERTS_STATE_DIR=${shellQuote(from.dir)}; fi
fi
case "$AGENT_PR_ALERTS_STATE_DIR" in
  ${shellQuote(from.dir)}) AGENT_PR_ALERTS_TEST_API=${shellQuote(from.env.AGENT_PR_ALERTS_TEST_API)}
    AGENT_PR_ALERTS_TEST_CLOCK=${shellQuote(from.env.AGENT_PR_ALERTS_TEST_CLOCK)} ;;
  ${shellQuote(to.dir)}) AGENT_PR_ALERTS_TEST_API=${shellQuote(to.env.AGENT_PR_ALERTS_TEST_API)}
    AGENT_PR_ALERTS_TEST_CLOCK=${shellQuote(to.env.AGENT_PR_ALERTS_TEST_CLOCK)} ;;
  *) exit 2 ;;
esac
export AGENT_PR_ALERTS_STATE_DIR AGENT_PR_ALERTS_TEST_API AGENT_PR_ALERTS_TEST_CLOCK
exec ${shellQuote(from.env.AGENT_PR_ALERTS_BIN)} "$@"
`, { mode: 0o700 });
  useFixtureEnv(t, from, { AGENT_PR_ALERTS_BIN: wrapper, AGENT_PR_ALERTS_STATE_DIR: undefined });
  return () => writeFile(switched, "");
}

test("Pi falls back to full doctor only for a CLI without --state-dir-only", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const wrapper = join(f.dir, "profile-doctor-cli");
  const mode = join(f.dir, "mode");
  const unexpectedFull = join(f.dir, "unexpected-full-doctor");
  const legacyFull = join(f.dir, "legacy-full-doctor");
  await writeFile(wrapper, `#!/bin/sh
set -eu
mode=$(cat ${shellQuote(mode)})
case "$1 $2 \${3:-}" in
  'doctor --json --state-dir-only')
    case "$mode" in
      modern) exec ${shellQuote(f.env.AGENT_PR_ALERTS_BIN)} doctor --json ;;
      legacy) echo "error: unexpected argument '--state-dir-only' found" >&2; exit 2 ;;
      permission) echo 'agent-pr-alerts: permission denied looking up profile' >&2; exit 1 ;;
      malformed) echo '{"state_dir": "not-absolute"}'; exit 0 ;;
      other) echo "error: unexpected argument '--other' found" >&2; exit 2 ;;
      wrong-status) echo "error: unexpected argument '--state-dir-only' found" >&2; exit 1 ;;
      signalled) echo "error: unexpected argument '--state-dir-only' found" >&2; kill -TERM "$$" ;;
      timeout)
        trap 'exit 2' TERM
        echo "error: unexpected argument '--state-dir-only' found" >&2
        while :; do sleep 0.01; done ;;
      cancelled) echo "error: unexpected argument '--state-dir-only' found" >&2; exec sleep 5 ;;
    esac ;;
  'doctor --json ')
    if [ "$mode" = legacy ]; then touch ${shellQuote(legacyFull)}
    else touch ${shellQuote(unexpectedFull)}; fi ;;
esac
exec ${shellQuote(f.env.AGENT_PR_ALERTS_BIN)} "$@"
`, { mode: 0o700 });
  await writeFile(mode, "legacy");
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: wrapper });
  const chat = harness(f.dir, "profile-doctor");
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await chat.tool("agent_pr_unwatch", { target: prUrl });
  assert(existsSync(legacyFull));

  await writeFile(mode, "modern"); // Same invocation path, newer CLI underneath it.
  await chat.tool("agent_pr_unwatch", { target: prUrl });
  for (const [modeName, error] of [
    ["permission", /permission denied looking up profile/], ["malformed", /Invalid Agent PR Alerts state directory/],
    ["other", /unexpected argument '--other'/], ["wrong-status", /unexpected argument '--state-dir-only'/],
    ["signalled", /unexpected argument '--state-dir-only'/], ["cancelled", /aborted|TimeoutError/],
  ] as const) {
    await writeFile(mode, modeName);
    const signal = modeName === "cancelled" ? AbortSignal.timeout(100) : undefined;
    await assert.rejects(chat.tool("agent_pr_watch", { target: prUrl }, signal), error);
  }
  await writeFile(mode, "timeout");
  const execFile = childProcess.execFile;
  const mock = t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
    if (Array.isArray(args[1]) && args[1].includes("--state-dir-only")) args[2] = { ...args[2] as object, timeout: 200 };
    return Reflect.apply(execFile, childProcess, args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(chat.tool("agent_pr_watch", { target: prUrl }), /unexpected argument '--state-dir-only'/);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(existsSync(unexpectedFull), false);
  assert.deepEqual(await f.json<unknown[]>("watch", "list", "--consumer", "pi:profile-doctor"), []);
});

async function redirectableProfile(old: Awaited<ReturnType<typeof fixture>>, next: Awaited<ReturnType<typeof fixture>>) {
  const link = join(old.dir, "profile-link");
  const target = (dir: string) => join(dir, "profile-child");
  await mkdir(target(old.dir));
  await mkdir(target(next.dir));
  await symlink(target(old.dir), link);
  return { stateDir: `${link}/..`, redirect: async () => {
    await symlink(target(next.dir), `${link}.next`);
    await rename(`${link}.next`, link);
  } };
}

function deferProfilePolls(t: TestContext) {
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: Parameters<typeof timer>[0], delay?: number, ...args: unknown[]) =>
    timer(callback, delay === 2_000 || delay === 15_000 ? 60_000 : delay, ...args));
}

for (const action of ["ack", "unwatch"] as const) {
  test(`agent_pr_${action} fences a redirected state directory with colliding IDs before polling`, { timeout: 20_000 }, async t => {
    const old = await fixture(t);
    const next = await fixture(t);
    const id = `redirected-profile-${action}`;
    const consumer = `pi:${id}`;
    const [originalWatch, replacementWatch] = await Promise.all([old.add(1, consumer), next.add(3, consumer)]);
    assert.equal(originalWatch.id, replacementWatch.id);
    for (const [f, number] of [[old, 1], [next, 3]] as const) {
      const ready = await f.waitForPoll(`https://github.com/acme/demo/pull/${number}`);
      f.target(number).timeline = [comment(number, ready.next_poll_at - 1)];
      await f.time(ready.next_poll_at);
    }
    const [original] = await eventually(old.inboxProbe(consumer), rows => rows.length === 1);
    const [replacement] = await eventually(next.inboxProbe(consumer), rows => rows.length === 1);
    assert.equal(original.id, replacement.id);
    assert.notEqual(original.target_url, replacement.target_url);
    const profile = await redirectableProfile(old, next);
    useFixtureEnv(t, old, { AGENT_PR_ALERTS_STATE_DIR: profile.stateDir });
    deferProfilePolls(t);
    const chat = harness(old.dir, id);
    chat.save();
    chat.start();
    old.beforeStop(() => { chat.emit("session_shutdown"); });
    assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /demo\/pull\/1/);
    await profile.redirect();
    const mutate = () => action === "ack" ? chat.tool("agent_pr_ack", { delivery_ids: [original.id] })
      : chat.tool("agent_pr_unwatch", { target: String(originalWatch.id) });
    await assert.rejects(mutate(), /close and reopen/i);
    chat.start({ reload: true });
    await assert.rejects(mutate(), /close and reopen/i);
    assert.deepEqual(await next.inbox(consumer), [replacement]);
    assert.deepEqual(await old.inbox(consumer), [original]);
    assert.equal((await next.json<unknown[]>("watch", "list", "--consumer", consumer)).length, 1);
    assert.equal((await old.json<unknown[]>("watch", "list", "--consumer", consumer)).length, 1);
    chat.emit("session_shutdown");
    chat.start();
    assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /demo\/pull\/3/);
  });
}

test("agent_pr_ack all reports the original batch and stops after a directory redirect", { timeout: 20_000 }, async t => {
  const old = await fixture(t);
  const next = await fixture(t);
  const id = "redirect-between-ack-batches";
  const consumer = `pi:${id}`;
  for (const [f, number] of [[old, 1], [next, 3]] as const) {
    await f.add(number, consumer);
    const ready = await f.waitForPoll(`https://github.com/acme/demo/pull/${number}`);
    f.target(number).checks = Array.from({ length: 101 }, (_, i) => check(i + 1, "FAILURE", ready.next_poll_at - 1));
    await f.time(ready.next_poll_at);
    await eventually(async () => JSON.parse(await f.cli("events", "snapshot", "--consumer", consumer)) as { unread: number },
      row => row.unread === 101);
  }
  const profile = await redirectableProfile(old, next);
  const wrapper = join(old.dir, "hold-completed-ack");
  const entered = `${wrapper}.entered`;
  const released = `${wrapper}.released`;
  const bin = shellQuote(old.env.AGENT_PR_ALERTS_BIN);
  await writeFile(wrapper, `#!/bin/sh
set -eu
if [ "$1 $2 \${3:-}" = 'events ack 1' ]; then
  result=$(${bin} "$@")
  touch ${shellQuote(entered)}
  while [ ! -f ${shellQuote(released)} ]; do sleep 0.05; done
  printf '%s\n' "$result"
  exit 0
fi
exec ${bin} "$@"
`, { mode: 0o700 });
  old.beforeStop(() => writeFile(released, ""));
  useFixtureEnv(t, old, { AGENT_PR_ALERTS_STATE_DIR: profile.stateDir, AGENT_PR_ALERTS_BIN: wrapper });
  deferProfilePolls(t);
  const chat = harness(old.dir, id);
  chat.save();
  chat.start();
  old.beforeStop(() => { chat.emit("session_shutdown"); });
  const pending = chat.tool("agent_pr_ack", { all: true });
  void pending.catch(() => {});
  await eventually(() => existsSync(entered), Boolean);
  await profile.redirect();
  await writeFile(released, "");
  await assert.rejects(pending, (error: Error) => {
    assert.match(error.message, /state directory changed/i);
    assert(error.message.includes(`Confirmed acknowledged delivery IDs: ${Array.from({ length: 100 }, (_, i) => i + 1).join(", ")}.`));
    return true;
  });
  assert.deepEqual((await old.inbox(consumer)).map(row => row.id), [101]);
  assert.equal(JSON.parse(await next.cli("events", "snapshot", "--consumer", consumer)).unread, 101);
  await assert.rejects(chat.tool("agent_pr_ack", { delivery_ids: [101] }), /close and reopen/i);
});

test("polling fences a directory redirected during a snapshot and finishes only the original wake lease", { timeout: 20_000 }, async t => {
  const old = await fixture(t);
  const next = await fixture(t);
  const id = "redirect-during-wake-poll";
  const consumer = `pi:${id}`;
  await old.add(1, consumer);
  await next.add(3, consumer);
  const ready = await old.waitForPoll(prUrl);
  const profile = await redirectableProfile(old, next);
  const gate = await gateCli(old, "hold-redirected-snapshot", ["events", "snapshot"]);
  const arm = join(old.dir, "hold-next-snapshot");
  const wrapper = join(old.dir, "gate-after-trigger");
  await writeFile(wrapper, `#!/bin/sh
if [ -f ${shellQuote(arm)} ]; then exec ${shellQuote(gate.wrapper)} "$@"; fi
exec ${shellQuote(old.env.AGENT_PR_ALERTS_BIN)} "$@"
`, { mode: 0o700 });
  useFixtureEnv(t, old, { AGENT_PR_ALERTS_STATE_DIR: profile.stateDir, AGENT_PR_ALERTS_BIN: wrapper });
  accelerateWakePolls(t);
  const chat = harness(old.dir, id);
  chat.setWakeDelivery(false);
  chat.save();
  chat.start();
  old.beforeStop(() => { chat.emit("session_shutdown"); });
  await chat.command(`unwatch ${issueUrl}`);
  old.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await old.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.equal(wakeLocked(old.dir, consumer), true);
  await writeFile(arm, "");
  await gate.entered();
  await profile.redirect();
  await gate.release();
  await eventually(() => chat.stats.get("agent-pr-alerts"), status => status?.includes("close and reopen") === true);
  assert.equal(wakeLocked(old.dir, consumer), false);
  assert.match(await readFile(wakeFile(old.dir, consumer, "pending"), "utf8"), /^unconfirmed /);
  assert.equal(existsSync(wakeFile(next.dir, consumer, "pending")), false);
  assert.equal(existsSync(wakeFile(next.dir, consumer, "sqlite3")), false);
  await assert.rejects(chat.tool("agent_pr_inbox", {}), /close and reopen/i);
  assert.equal(chat.turns.length, 1);
});

test("agent_pr_ack all pins the started batch and fences later batches after a CLI profile upgrade", { timeout: 35_000 }, async t => {
  const old = await fixture(t);
  const next = await fixture(t);
  const id = "upgraded-ack-profile";
  const consumer = `pi:${id}`;
  await old.add(1, consumer);
  await next.add(1, consumer);
  const oldPoll = await old.waitForPoll(prUrl);
  const newPoll = await next.waitForPoll(prUrl);
  old.target(1).checks = Array.from({ length: 101 }, (_, i) => check(i + 1, "FAILURE", oldPoll.next_poll_at - 1));
  next.target(1).timeline = [comment(700, newPoll.next_poll_at - 1)];
  await old.time(oldPoll.next_poll_at);
  await next.time(newPoll.next_poll_at);
  const original = await eventually(old.inboxProbe(consumer), rows => rows.length === 100);
  const colliding = await eventually(next.inboxProbe(consumer), rows => rows.length === 1);
  assert.equal(original[0].id, colliding[0].id);
  await switchableCliProfile(t, old, next, true);
  const chat = harness(old.dir, id);
  chat.save();
  chat.start();
  old.beforeStop(() => { chat.emit("session_shutdown"); });
  await assert.rejects(chat.tool("agent_pr_ack", { all: true }), (error: Error) => {
    assert.match(error.message, /Acknowledgement stopped.*state directory changed/);
    assert(error.message.includes(`Confirmed acknowledged delivery IDs: ${original.map(row => row.id).join(", ")}.`));
    return true;
  });
  assert.deepEqual((await old.inbox(consumer)).map(row => row.id), [original.at(-1)!.id + 1]);
  assert.deepEqual(await next.inbox(consumer), colliding);
  assert(existsSync(join(old.dir, "watch.sqlite3")));
  await assert.rejects(chat.tool("agent_pr_ack", { delivery_ids: [colliding[0].id] }), /Close and reopen the chat/);
  await assert.rejects(chat.tool("agent_pr_unwatch", { target: "1" }), /Close and reopen the chat/);
  await assert.rejects(chat.tool("agent_pr_watch", { target: issueUrl }), /Close and reopen the chat/);
  assert.equal((await next.json<unknown[]>("watch", "list", "--consumer", consumer)).length, 1);
});

test("a CLI profile upgrade releases the old wake lease and fences the open chat through reload", { timeout: 35_000 }, async t => {
  const old = await fixture(t);
  const next = await fixture(t);
  accelerateWakePolls(t);
  const id = "upgraded-wake-profile";
  const consumer = `pi:${id}`;
  await old.add(1, consumer);
  await next.add(1, consumer);
  const oldPoll = await old.waitForPoll(prUrl);
  const newPoll = await next.waitForPoll(prUrl);
  const upgrade = await switchableCliProfile(t, old, next);
  const chat = harness(old.dir, id);
  chat.setWakeDelivery(false);
  chat.save();
  chat.start();
  old.beforeStop(() => { chat.emit("session_shutdown"); });
  await chat.command(`unwatch ${issueUrl}`);
  old.target(1).timeline = [comment(1, oldPoll.next_poll_at - 1)];
  next.target(1).timeline = [comment(2, newPoll.next_poll_at - 1)];
  await old.time(oldPoll.next_poll_at);
  await next.time(newPoll.next_poll_at);
  const [turn] = await eventually(() => chat.turns, rows => rows.length === 1);
  const colliding = await eventually(next.inboxProbe(consumer), rows => rows.length === 1);
  assert.equal(colliding[0].id, (await old.inbox(consumer))[0].id);
  assert(wakeLocked(old.dir, consumer));
  const stale = chat.prepareTool("agent_pr_ack", { delivery_ids: [colliding[0].id] });
  await upgrade();
  await assert.rejects(stale(), /Close and reopen the chat/);
  await eventually(() => chat.stats.get("agent-pr-alerts"), status => status === "PR alerts: 1 unread · inbox changed; close and reopen chat for tools and wakes");
  assert.equal(wakeLocked(old.dir, consumer), false);
  assert.equal(wakeLocked(next.dir, consumer), false);
  assert.match(await readFile(wakeFile(old.dir, consumer, "pending"), "utf8"), /^unconfirmed /);
  assert.equal(existsSync(wakeFile(next.dir, consumer, "pending")), false);
  assert.equal(chat.request([{ role: "custom", ...turn.message }]).length, 0);
  assert.deepEqual(await next.inbox(consumer), colliding);

  chat.emit("session_shutdown");
  chat.start({ reload: true });
  await assert.rejects(chat.tool("agent_pr_inbox", {}), /Close and reopen the chat/);
  chat.emit("session_shutdown");
  chat.setWakeDelivery(true);
  chat.start();
  await chat.command(`unwatch ${issueUrl}`);
  assert.equal(chat.turns.length, 1, "opening the new profile does not wake for its backlog");
  const later = await next.waitForPoll(prUrl, newPoll.next_poll_at);
  next.target(1).timeline.push(comment(3, later.next_poll_at - 1));
  await next.time(later.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 2);
  const fresh = await eventually(next.inboxProbe(consumer), rows => rows.length === 2);
  assert.equal(Number((await readFile(wakeFile(next.dir, consumer, "cursor"), "utf8")).trim().split(" ")[1]), fresh[1].id);
  assert.equal(existsSync(wakeFile(old.dir, consumer, "cursor")), false);
});

test("self-comment candidates do not hide new feedback behind an older unread inbox page", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const consumer = "pi:echo-backlog";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const pr = f.target(1);
  pr.timeline = [comment(1, ready.next_poll_at - 1)];
  pr.checks = Array.from({ length: 99 }, (_, i) => check(i + 1, "FAILURE", ready.next_poll_at - 1));
  await f.time(ready.next_poll_at);
  const backlog = await eventually(f.inboxProbe(consumer), rows => rows.length === 100);

  const chat = harness(f.dir, "echo-backlog");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  // This URL belongs to a delivery before the wake cursor; it must stay unread.
  chat.completeTool(directCreate("gh pr comment 1 --body test", `${prUrl}#issuecomment-1`));
  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  pr.timeline.push(comment(21, next.next_poll_at - 1));
  await f.time(next.next_poll_at);

  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.deepEqual(chat.turns[0].options, { triggerTurn: true, deliverAs: "followUp" });
  assert.deepEqual(await f.inbox(consumer), backlog);
  const later = await f.json<{ delivery: { acked: boolean } }>("events", "show", String(backlog.at(-1)!.id + 1),
    "--metadata-only", "--consumer", consumer);
  assert.equal(later.delivery.acked, false);
  const page = () => chat.tool("agent_pr_inbox", { after_delivery_id: backlog.at(-1)!.id, limit: 1 });
  if (!hasInboxPaging) {
    await assert.rejects(page, /Inbox paging needs a newer agent-pr-alerts CLI/);
    assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /comment_created/);
  } else {
    const result = await page();
    assert.deepEqual(JSON.parse(result.content[0].text.split("\n")[1]), [later.delivery]);
    assert.deepEqual(await f.inbox(consumer), backlog);
    assert.deepEqual((await f.json<{ delivery: unknown }>("events", "show", String(backlog.at(-1)!.id + 1),
      "--metadata-only", "--consumer", consumer)).delivery, later.delivery);
  }
});

for (const mixed of [false, true]) {
  test(`verifies self echoes in ${mixed ? "mixed" : "self-only"} batches behind a full unread page`, { timeout: 35_000 }, async t => {
    const f = await fixture(t);
    useFixtureEnv(t, f);
    const consumer = "pi:metadata-echo";
    await f.add(1, consumer);
    const ready = await f.waitForPoll(prUrl);
    const pr = f.target(1);
    pr.checks = Array.from({ length: 100 }, (_, i) => check(i + 1, "FAILURE", ready.next_poll_at - 1));
    await f.time(ready.next_poll_at);
    const backlog = await eventually(f.inboxProbe(consumer), rows => rows.length === 100);
    const chat = harness(f.dir, "metadata-echo");
    chat.save();
    chat.start();
    t.after(() => { chat.emit("session_shutdown"); });
    await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
    const next = await f.waitForPoll(prUrl, ready.next_poll_at);
    for (const n of [1, 2]) {
      const url = `${prUrl}#issuecomment-${n}`;
      if (n === 1 || !mixed) chat.completeTool(directCreate("gh pr comment 1 --body test", url));
      pr.timeline.push({ ...comment(n, next.next_poll_at - 3 + n), url });
    }
    await f.time(next.next_poll_at);
    await f.waitForPoll(prUrl, next.next_poll_at);
    const ids = [backlog.at(-1)!.id + 1, backlog.at(-1)!.id + 2];
    const metadata = () => Promise.all(ids.map(id => f.json<{ delivery: { acked: boolean; details: { url: string } } }>(
      "events", "show", String(id), "--metadata-only", "--consumer", consumer)));
    if (mixed) await eventually(() => chat.turns, rows => rows.length === 1);
    const recent = mixed ? await metadata() : await eventually(metadata, rows => rows.every(row => row.delivery.acked));
    assert.deepEqual(recent.map(row => [row.delivery.details.url, row.delivery.acked]),
      [[`${prUrl}#issuecomment-1`, true], [`${prUrl}#issuecomment-2`, !mixed]]);
    assert.deepEqual(await f.inbox(consumer), backlog);
    assert.equal(chat.turns.length, mixed ? 1 : 0);
  });
}

test("self-comment lookup pages through fresh unread deliveries without acknowledging beyond its snapshot", {
  skip: !hasInboxPaging, timeout: 20_000,
}, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  const id = "echo-fresh-pages";
  const consumer = `pi:${id}`;
  const chat = harness(f.dir, id);
  chat.save();
  chat.setEditor("hold wakes");
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const target = f.target(1);
  target.checks = Array.from({ length: 100 }, (_, i) => check(i + 1, "FAILURE", ready.next_poll_at - 1));
  const readSnapshot = async () => JSON.parse(await f.cli("events", "snapshot", "--consumer", consumer)) as { cursor: number; unread: number };
  useFixtureEnv(t, f);
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await chat.command(`unwatch ${issueUrl}`);
  await f.time(ready.next_poll_at);
  const firstPage = await eventually(readSnapshot, result => result.unread === 100);
  const secondPage = await gateCli(f, "hold-second-echo-page", ["events", "inbox", "--limit", "100", "--json", "--after", String(firstPage.cursor)]);
  process.env.AGENT_PR_ALERTS_BIN = secondPage.wrapper;

  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  const echo = `${prUrl}#issuecomment-1`;
  const laterEcho = `${prUrl}#issuecomment-2`;
  for (const url of [echo, laterEcho]) chat.completeTool(directCreate("gh pr comment 1 --body test", url));
  target.timeline = [{ ...comment(1, next.next_poll_at - 1), url: echo }];
  await f.time(next.next_poll_at);
  const snapshot = await eventually(readSnapshot, result => result.unread === 101);
  chat.setEditor("");
  await secondPage.entered();
  chat.setEditor("hold the next wake lookup");
  const later = await f.waitForPoll(prUrl, next.next_poll_at);
  target.timeline.push({ ...comment(2, later.next_poll_at - 1), url: laterEcho });
  await f.time(later.next_poll_at);
  const latest = await eventually(readSnapshot, result => result.unread === 102);
  await secondPage.release();

  const delivery = (id: number) => f.json<{ delivery: { acked: boolean; details: { url: string } } }>(
    "events", "show", String(id), "--metadata-only", "--consumer", consumer);
  const matched = await eventually(() => delivery(snapshot.cursor), item => item.delivery.acked);
  assert.equal(matched.delivery.details.url, echo);
  assert.equal((await delivery(latest.cursor)).delivery.acked, false);
  assert.deepEqual(chat.turns, []);

  chat.setEditor("");
  await eventually(() => chat.turns, turns => turns.length === 1);
  assert.equal((await delivery(latest.cursor)).delivery.acked, true);
  assert.equal((await f.inbox(consumer)).length, 100, "external feedback stays unread");
});

test("a batch with a new self comment and an edited comment acknowledges only the created echo", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const consumer = "pi:mixed-echoes";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, "mixed-echoes");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  const selfUrl = `${prUrl}#issuecomment-2`;
  const editedUrl = `${prUrl}#issuecomment-3`;
  chat.completeTool(directCreate("gh pr comment 1 --body test", selfUrl));
  chat.completeTool(directCreate("gh pr comment 1 --edit-last --body edited", editedUrl));
  f.target(1).timeline = [comment(1, ready.next_poll_at - 3), { ...comment(2, ready.next_poll_at - 2), url: selfUrl },
    { ...comment(3, ready.next_poll_at - 1), url: editedUrl }];
  await f.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  const history = await f.inbox(consumer, "--history");
  assert.deepEqual(history.map(row => [row.details.url, row.acked]),
    [[`https://github.com/acme/demo/issues/1#issuecomment-1`, false], [selfUrl, true], [editedUrl, false]]);
});

test("already cancelled acknowledgement and unwatch tools leave deliveries and watches untouched", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const consumer = "pi:cancelled-mutations";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  const [delivery] = await eventually(f.inboxProbe(consumer), rows => rows.length === 1);
  const chat = harness(f.dir, "cancelled-mutations");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  const signal = AbortSignal.abort();
  await assert.rejects(chat.tool("agent_pr_ack", { delivery_ids: [delivery.id] }, signal), { name: "AbortError" });
  await assert.rejects(chat.tool("agent_pr_unwatch", { target: prUrl }, signal), { name: "AbortError" });
  assert.deepEqual(await f.inbox(consumer), [delivery]);
  assert.equal((await f.json<unknown[]>("watch", "list", "--consumer", consumer)).length, 1);
});

test("Pi rejects inbox, watch, ack, and unwatch tools from an active run after its consumer changes", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const id = "before-tool-execution";
  const consumer = "project:before-tool-execution";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  const unread = await eventually(f.inboxProbe(consumer), rows => rows.length === 1);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });

  chat.setIdle(false);
  chat.emit("agent_start");
  const calls = [
    ["agent_pr_inbox", {}],
    ["agent_pr_inbox", { delivery_id: unread[0].id }],
    ["agent_pr_watch", { target: "acme/demo#3" }],
    ["agent_pr_ack", { all: true }],
    ["agent_pr_unwatch", { target: prUrl }],
  ] as const;
  const prepared = calls.map(([name, args]) => chat.prepareTool(name, args));
  const bridge = (globalThis as Record<symbol, { setConsumer(id: string, consumer: string | undefined): void }>)[Symbol.for("pi.agent-pr-alerts.bridge.v1")];
  bridge.setConsumer(id, consumer);
  t.after(() => bridge.setConsumer(id, undefined));

  for (const execute of prepared) await assert.rejects(execute(), /Close and reopen the chat/);
  chat.emit("agent_start"); // A continuation is still part of the old run until it settles.
  for (const [name, args] of calls) {
    await assert.rejects(chat.tool(name, args), /Close and reopen the chat/);
  }
  const list = (name: string) => f.json<{ target: { number: number } }[]>("watch", "list", "--consumer", name);
  assert.deepEqual(await list(`pi:${id}`), []);
  assert.deepEqual((await list(consumer)).map(row => row.target.number), [1]);
  assert.deepEqual(await f.inbox(consumer), unread);

  chat.setIdle(true);
  chat.emit("agent_settled", { aborted: false });
  chat.emit("agent_start");
  await assert.rejects(chat.tool("agent_pr_ack", { all: true }), /Close and reopen the chat/);
  chat.emit("session_shutdown");
  chat.start();
  const result = await chat.tool("agent_pr_ack", { all: true });
  assert.equal(JSON.parse(result.content[0].text).consumer, consumer);
  assert.deepEqual(await f.inbox(consumer), []);
});

test("a live Projects attach fences inputs delayed before the Alerts handler until close and reopen", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  accelerateWakePolls(t);
  const id = "attach-before-alerts-input";
  const project = `project:${id}`;
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  const bridge = (globalThis as Record<symbol, { setConsumer(id: string, consumer: string | undefined): void }>)[Symbol.for("pi.agent-pr-alerts.bridge.v1")];
  t.after(() => bridge.setConsumer(id, undefined));
  const readStatus = () => chat.stats.get("agent-pr-alerts");
  const gate = Promise.withResolvers<void>();
  const submitted = (async () => {
    // An extension earlier in the input pipeline suspends the already submitted prompt.
    await gate.promise;
    chat.emit("input", { source: "interactive", text: "Mark the old chat's alerts read" });
    chat.setIdle(false);
    chat.emit("before_agent_start", { messageType: "user" });
    chat.emit("agent_start");
  })();
  bridge.setConsumer(id, project);
  const initialFence = readStatus();
  await chat.command(`watch ${prUrl}`); // An explicit command uses the newly selected inbox immediately.
  const ready = await f.waitForPoll(prUrl);
  gate.resolve();
  await submitted;
  await assert.rejects(chat.tool("agent_pr_unwatch", { target: prUrl }), /Close and reopen the chat/);
  await assert.rejects(chat.tool("agent_pr_ack", { all: true }), /Close and reopen the chat/);
  assert.match(initialFence ?? "", /^PR alerts: 0 unread · inbox changed; close and reopen/);
  chat.setIdle(true);
  chat.emit("agent_settled", { aborted: false });
  bridge.setConsumer(id, undefined);
  bridge.setConsumer(id, project); // Returning to a previously selected inbox cannot lift the fence.

  chat.emit("session_shutdown");
  chat.start({ reload: true, duringStart: () => bridge.setConsumer(id, project) });
  await chat.command(`unwatch ${issueUrl}`);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(readStatus, status => status === "PR alerts: 1 unread · inbox changed; close and reopen chat for tools and wakes");
  assert.deepEqual(chat.turns, []);
  assert.equal(wakeLocked(f.dir, project), false);
  await assert.rejects(chat.tool("agent_pr_inbox", {}), /Close and reopen the chat/);
  assert.equal((await f.inbox(project)).length, 1);

  chat.emit("session_shutdown");
  bridge.setConsumer(id, undefined); // Projects also unregisters its consumer on shutdown.
  chat.start({ duringStart: () => bridge.setConsumer(id, project) });
  assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /comment_created/);
  await chat.command(`unwatch ${issueUrl}`);
  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  await eventually(() => chat.turns, turns => turns.length === 1);
});

test("a bridge switch during Pi run preparation cannot retarget alert mutations", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const id = "before-agent-start-switch";
  const consumer = `project:${id}`;
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  const unread = await eventually(f.inboxProbe(consumer), rows => rows.length === 1);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  const bridge = (globalThis as Record<symbol, { setConsumer(id: string, consumer: string | undefined): void }>)[Symbol.for("pi.agent-pr-alerts.bridge.v1")];
  t.after(() => bridge.setConsumer(id, undefined));

  // _startRun marks Pi busy before compaction and the first before_agent_start handler.
  chat.setIdle(false);
  bridge.setConsumer(id, consumer);
  chat.emit("session_compact", { reason: "threshold" });
  chat.emit("before_agent_start", { messageType: "user" });
  chat.emit("agent_start");
  await assert.rejects(chat.tool("agent_pr_ack", { all: true }), /Close and reopen the chat/);
  await assert.rejects(chat.tool("agent_pr_unwatch", { target: prUrl }), /Close and reopen the chat/);
  assert.deepEqual(await f.inbox(consumer), unread);
  assert.equal((await f.json<unknown[]>("watch", "list", "--consumer", consumer)).length, 1);

  chat.emit("agent_settled", { aborted: false });
  // Switching back and starting another prompt are not recovery boundaries.
  bridge.setConsumer(id, undefined);
  chat.setIdle(true);
  chat.emit("input", { text: "try again" });
  chat.setIdle(false);
  chat.emit("before_agent_start", { messageType: "user" });
  chat.emit("agent_start");
  await assert.rejects(chat.tool("agent_pr_unwatch", { target: issueUrl }), /Close and reopen the chat/);
  assert.deepEqual(await f.inbox(consumer), unread);
});

test("automatic wakes wait for prompt preflight observed during the wake echo check", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const lookup = await gateCli(f, "echo-lookup-during-input", ["events", "inbox"]);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: lookup.wrapper });
  accelerateWakePolls(t);
  const id = "wake-during-prompt-preflight";
  await f.add(1, `pi:${id}`);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await chat.command(`unwatch ${issueUrl}`); // Establish the opening snapshot before adding feedback.

  chat.completeTool(directCreate("gh pr comment 1 --body test", `${prUrl}#issuecomment-2`));
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await lookup.entered(); // Wake admission passed its first idle check before the input hook.
  chat.emit("input", { source: "interactive", text: "Prepare a prompt" });
  await lookup.release();
  await chat.command(`unwatch ${issueUrl}`); // Wait for the in-flight wake refresh to finish.
  const busyStatus = await eventually(() => chat.stats.get("agent-pr-alerts"), value => value?.startsWith("PR alerts: 1 unread") === true);
  assert.equal(busyStatus, "PR alerts: 1 unread · wakes waiting for prompt");
  assert.deepEqual(chat.turns, []);

  // A handled input or auth failure emits neither a start nor a settle. A later prompt can recover.
  chat.emit("input", { source: "interactive", text: "Retry the prompt" });
  chat.setIdle(false);
  chat.emit("before_agent_start", { messageType: "user" });
  chat.emit("agent_start");
  assert.deepEqual(chat.turns, []);
  chat.setIdle(true);
  chat.emit("agent_settled", { aborted: false });
  const [wake] = await eventually(() => chat.turns, turns => turns.length === 1);
  assert.deepEqual(wake.options, { triggerTurn: true, deliverAs: "followUp" });
});

for (const order of ["extension first", "interactive first", "extension fails silently"] as const) {
  test(`automatic wakes wait for matching starts across overlapping idle submissions (${order})`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    accelerateWakePolls(t);
    useFixtureEnv(t, f);
    const id = "overlapping-idle-submissions";
    await f.add(1, `pi:${id}`);
    const ready = await f.waitForPoll(prUrl);
    const chat = harness(f.dir, id);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    const interactive = "Review the newest feedback";
    const extension = "Run another extension's task";
    const submit = (source: "extension" | "interactive") => chat.emit("input", { source,
      text: source === "extension" ? extension : interactive });
    const finish = (event: { messageType: "user"; prompt: string } | { messageType: "custom" }) => {
      chat.setIdle(false);
      chat.emit("before_agent_start", event);
      chat.emit("agent_start");
      chat.setIdle(true);
      chat.emit("agent_settled", { aborted: false });
    };
    await chat.command(`unwatch ${issueUrl}`);
    if (order === "interactive first") { submit("interactive"); submit("extension"); }
    else { submit("extension"); submit("interactive"); }
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    const status = () => chat.stats.get("agent-pr-alerts");
    await eventually(status, value => value?.startsWith("PR alerts: 1 unread") === true);

    finish({ messageType: "user", prompt: interactive });
    finish({ messageType: "custom" });
    await chat.command(`unwatch ${issueUrl}`);
    assert.match(status() ?? "", /waiting for overlapping prompts; reopen chat if a prompt did not start/);
    assert.deepEqual(chat.turns, []);
    assert.match((await chat.tool("agent_pr_inbox", {})).content[0].text, /github\.com\/acme\/demo/);

    if (order === "extension fails silently") {
      const newer = "A fresh unrelated prompt";
      chat.emit("input", { source: "interactive", text: newer });
      finish({ messageType: "user", prompt: newer });
      await chat.command(`unwatch ${issueUrl}`);
      assert.match(status() ?? "", /waiting for overlapping prompts/);
      assert.deepEqual(chat.turns, []);
      chat.emit("session_shutdown");
      chat.start();
      await chat.command(`unwatch ${issueUrl}`);
      assert.equal(status(), "PR alerts: 1 unread");
      const next = await f.waitForPoll(prUrl, ready.next_poll_at);
      f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
      await f.time(next.next_poll_at);
    } else {
      finish({ messageType: "user", prompt: extension });
      assert.equal(status(), "PR alerts: 1 unread");
    }
    const [wake] = await eventually(() => chat.turns, rows => rows.length === 1);
    assert.deepEqual(wake.options, { triggerTurn: true, deliverAs: "followUp" });
  });
}

for (const preparation of ["user before hook", "user after hook", "custom before hook"] as const) {
  test(`automatic wakes resume after Pi consumes an early steer during ${preparation} preparation`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    useFixtureEnv(t, f);
    accelerateWakePolls(t);
    const id = "wake-after-early-steer";
    await f.add(1, `pi:${id}`);
    const ready = await f.waitForPoll(prUrl);
    const chat = harness(f.dir, id);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    await chat.command(`unwatch ${issueUrl}`);

    const userRun = preparation !== "custom before hook";
    const beforeHook = preparation !== "user after hook";
    // The opening user message and the queued steer can have identical text.
    const text = "Check the alerts";
    const user = { role: "user", content: [{ type: "text", text }] };
    const start = () => chat.emit("before_agent_start", userRun ? { messageType: "user", prompt: text }
      : { messageType: "custom", message: { customType: "another-extension", content: "Wake from another extension" } });
    if (userRun) chat.emit("input", { source: "interactive", text });
    chat.setIdle(false);
    if (!beforeHook) start();
    chat.emit("input", { source: "interactive", streamingBehavior: "steer", text });
    if (beforeHook) start();
    chat.emit("agent_start");
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    const status = () => chat.stats.get("agent-pr-alerts");
    const unread = await eventually(status, value => value?.startsWith("PR alerts: 1 unread") === true);
    assert.equal(unread, "PR alerts: 1 unread · wakes waiting for prompt");

    if (userRun) chat.emit("message_start", { message: user }); // Not evidence that the steer arrived.
    assert.equal(status(), "PR alerts: 1 unread · wakes waiting for prompt");
    chat.emit("message_start", { message: user }); // Pi drains steering before constructing its first request.
    assert.equal(status(), "PR alerts: 1 unread");
    chat.emit("context", { messages: userRun ? [user, user] : [user] });
    chat.setIdle(true);
    chat.emit("agent_settled", { aborted: false });
    const [wake] = await eventually(() => chat.turns, turns => turns.length === 1);
    assert.deepEqual(wake.options, { triggerTurn: true, deliverAs: "followUp" });
  });
}

test("automatic wakes resume after a single transformed extension prompt settles", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  accelerateWakePolls(t);
  const id = "transformed-extension-prompt";
  await f.add(1, `pi:${id}`);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await chat.command(`unwatch ${issueUrl}`);

  // Pi emits input before expanding the skill for before_agent_start.
  chat.emit("input", { source: "extension", text: "/skill:review feedback" });
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  const status = () => chat.stats.get("agent-pr-alerts");
  const waiting = await eventually(status, value => value?.startsWith("PR alerts: 1 unread") === true);
  assert.equal(waiting, "PR alerts: 1 unread · wakes waiting for prompt");
  assert.deepEqual(chat.turns, []);

  const expanded = "Expanded skill instructions: review feedback";
  chat.setIdle(false);
  chat.emit("before_agent_start", { messageType: "user", prompt: expanded });
  chat.emit("agent_start");
  chat.emit("message_start", { message: { role: "user", content: [{ type: "text", text: expanded }] } });
  chat.setIdle(true);
  chat.emit("agent_settled", { aborted: false });

  assert.equal(status(), "PR alerts: 1 unread");
  const [wake] = await eventually(() => chat.turns, rows => rows.length === 1);
  assert.deepEqual(wake.options, { triggerTurn: true, deliverAs: "followUp" });
});

for (const [delivery, firstRun] of [
  ["steer", "matching user"], ["followUp", "matching user"], ["steer", "mismatched user"], ["steer", "custom"],
] as const) {
  test(`early ${delivery} with an idle extension submission waits for the matching start and drain (${firstRun})`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    useFixtureEnv(t, f);
    accelerateWakePolls(t);
    const id = "early-queue-with-extension-input";
    await f.add(1, `pi:${id}`);
    const ready = await f.waitForPoll(prUrl);
    const chat = harness(f.dir, id);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    await chat.command(`unwatch ${issueUrl}`);

    const submitted = "Check the extension's inbox";
    const firstPrompt = firstRun === "matching user" ? submitted : "An unrelated user turn";
    const message = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
    chat.emit("input", { source: "extension", text: submitted });
    chat.setIdle(false);
    chat.emit("input", { source: "interactive", streamingBehavior: delivery, text: "Follow the operator's instructions" });
    if (firstRun === "custom") {
      chat.emit("before_agent_start", { messageType: "custom", message: { customType: "another-extension", content: "Unrelated wake" } });
    } else {
      chat.emit("before_agent_start", { messageType: "user", prompt: firstPrompt });
    }
    chat.emit("agent_start");
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    const status = () => chat.stats.get("agent-pr-alerts");
    const waiting = "PR alerts: 1 unread · wakes waiting for prompt";
    await eventually(status, value => value?.startsWith("PR alerts: 1 unread") === true);
    if (firstRun !== "custom") chat.emit("message_start", { message: message(firstPrompt) });
    assert.equal(status(), waiting, "the opening message does not drain the queue");
    chat.emit("message_start", { message: message("Follow the operator's instructions") });
    chat.setIdle(true);
    chat.emit("agent_settled", { aborted: false });
    if (firstRun !== "matching user") {
      await chat.command(`unwatch ${issueUrl}`);
      assert.equal(status(), waiting);
      assert.deepEqual(chat.turns, []);
      chat.setIdle(false);
      chat.emit("before_agent_start", { messageType: "user", prompt: submitted });
      chat.emit("agent_start");
      chat.emit("message_start", { message: message(submitted) });
      chat.setIdle(true);
      chat.emit("agent_settled", { aborted: false });
    }
    assert.equal(status(), "PR alerts: 1 unread");
    const [wake] = await eventually(() => chat.turns, rows => rows.length === 1);
    assert.deepEqual(wake.options, { triggerTurn: true, deliverAs: "followUp" });
  });
}

for (const scenario of ["steer", "followUp", "unresolved", "overlapping"] as const) {
  const queued = scenario === "steer" || scenario === "followUp";
  test(queued ? `automatic wakes resume after Pi drains two queued ${scenario} messages`
    : `a fresh interactive user start recovers wakes after ${scenario} Pi queue inputs`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    useFixtureEnv(t, f);
    accelerateWakePolls(t);
    const id = `wake-after-${scenario}-queue`;
    await f.add(1, `pi:${id}`);
    const ready = await f.waitForPoll(prUrl);
    const chat = harness(f.dir, id);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    await chat.command(`unwatch ${issueUrl}`);

    const status = () => chat.stats.get("agent-pr-alerts");
    const userMessage = (content: string) => chat.emit("message_start", { message: { role: "user", content } });
    const start = (messageType: "user" | "custom") => {
      chat.setIdle(false);
      chat.emit("before_agent_start", { messageType });
      chat.emit("agent_start");
    };
    const settle = () => {
      chat.setIdle(true);
      chat.emit("agent_settled", { aborted: false });
    };
    const text = "Check the alerts";
    const submit = (streamingBehavior: "steer" | "followUp" | undefined) =>
      chat.emit("input", { source: "interactive", streamingBehavior, text });
    submit(undefined);
    // Follow-ups can arrive before Pi emits either start hook.
    if (scenario !== "followUp") { start("user"); userMessage("Open the chat"); }
    // Pi already marks the preparing user run busy.
    chat.setIdle(false);
    submit(queued ? scenario : "steer");
    chat.setHasPendingMessages(scenario !== "overlapping"); // The first input normally finishes its hooks and queues.
    submit(queued ? scenario : "steer");
    if (scenario === "followUp") { start("user"); userMessage("Open the chat"); }
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    await eventually(status, value => value?.startsWith("PR alerts: 1 unread") === true);

    chat.setHasPendingMessages(queued); // Pi removes the started entry before emitting message_start.
    userMessage(text);
    assert.notEqual(status(), "PR alerts: 1 unread");
    assert.deepEqual(chat.turns, []);

    if (queued) {
      chat.setHasPendingMessages(false);
      userMessage(text); // Identical editor text is not a correlation ID.
    } else {
      // The second input can still be in an async hook even after the entire visible queue empties.
      settle();
      await chat.command(`unwatch ${issueUrl}`); // Force an idle refresh without resolving the input.
      assert.notEqual(status(), "PR alerts: 1 unread");
      assert.deepEqual(chat.turns, []);
      submit(undefined);
      start("custom");
      settle();
      await chat.command(`unwatch ${issueUrl}`);
      assert.notEqual(status(), "PR alerts: 1 unread");
      assert.deepEqual(chat.turns, []);
      submit(undefined);
      start("user");
      userMessage("Start a fresh turn");
    }
    assert.equal(status(), "PR alerts: 1 unread");
    settle();
    const [wake] = await eventually(() => chat.turns, turns => turns.length === 1);
    assert.deepEqual(wake.options, { triggerTurn: true, deliverAs: "followUp" });
  });
}

test("a fresh prompt after a withdrawn queue entry resumes wakes without trusting a later consumer", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  accelerateWakePolls(t);
  const id = "wake-after-withdrawn-input";
  const consumer = `project:${id}`;
  await f.add(1, `pi:${id}`);
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  const bridge = (globalThis as Record<symbol, { setConsumer(id: string, consumer: string | undefined): void }>)[Symbol.for("pi.agent-pr-alerts.bridge.v1")];
  t.after(() => bridge.setConsumer(id, undefined));
  await chat.command(`unwatch ${issueUrl}`);

  const startUser = (text: string) => {
    chat.emit("input", { source: "interactive", text });
    chat.setIdle(false);
    chat.emit("before_agent_start", { messageType: "user", prompt: text });
    chat.emit("agent_start");
    const user = { role: "user", content: text };
    chat.emit("message_start", { message: user });
    chat.emit("context", { messages: [user] });
  };
  const settle = () => {
    chat.setIdle(true);
    chat.emit("agent_settled", { aborted: false });
  };
  startUser("Start a turn");
  chat.emit("input", { source: "interactive", streamingBehavior: "followUp", text: "Restore this to the editor" });
  // Pi can return the queued text to the editor without emitting a user message.
  settle();
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  const status = () => chat.stats.get("agent-pr-alerts");
  await eventually(status, value => value === "PR alerts: 1 unread · wakes waiting for prompt");
  assert.deepEqual(chat.turns, []);

  startUser("Send a new prompt");
  assert.equal(status(), "PR alerts: 1 unread");
  settle();
  await eventually(() => chat.turns, turns => turns.length === 1);
  settle();

  // The same lifecycle can also mean the old input is still in an async hook. A later
  // consumer switch must not let that input (or an ambiguous run) use the new inbox.
  bridge.setConsumer(id, consumer);
  await chat.command(`unwatch ${issueUrl}`);
  startUser("An ambiguous run after switching");
  await assert.rejects(chat.tool("agent_pr_inbox", {}), /Close and reopen the chat/i);
  await assert.rejects(chat.tool("agent_pr_ack", { all: true }), /Close and reopen the chat/i);
  await assert.rejects(chat.tool("agent_pr_watch", { target: issueUrl }), /Close and reopen the chat/i);
  await assert.rejects(chat.tool("agent_pr_unwatch", { target: prUrl }), /Close and reopen the chat/i);
  assert.equal((await f.inbox(consumer)).length, 1);
  assert.equal((await f.json<unknown[]>("watch", "list", "--consumer", consumer)).length, 1);
});

for (const preflight of ["completed", "failed", "overlapping", "steering", "follow-up", "queued"] as const) {
  test(`a consumer switch during ${preflight} Pi prompt preflight cannot retarget alert tools`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    useFixtureEnv(t, f);
    const id = `prompt-preflight-${preflight}`;
    const original = `pi:${id}`;
    const consumer = `project:${id}`;
    await f.add(1, original);
    await f.add(1, consumer);
    const ready = await f.waitForPoll(prUrl);
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    const oldUnread = await eventually(f.inboxProbe(original), rows => rows.length === 1);
    const newUnread = await eventually(f.inboxProbe(consumer), rows => rows.length === 1);
    const chat = harness(f.dir, id);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    const bridge = (globalThis as Record<symbol, { setConsumer(id: string, consumer: string | undefined): void }>)[Symbol.for("pi.agent-pr-alerts.bridge.v1")];
    t.after(() => bridge.setConsumer(id, undefined));

    const start = (type: "custom" | "user") => {
      chat.setIdle(false);
      chat.emit("before_agent_start", type === "user" ? { messageType: type } : { messageType: type, message: { customType: "another-extension" } });
      chat.emit("agent_start");
    };
    const settle = () => {
      chat.setIdle(true);
      chat.emit("agent_settled", { aborted: false });
    };
    const rejectTools = async () => {
      await assert.rejects(chat.tool("agent_pr_inbox", {}), /Close and reopen the chat/);
      await assert.rejects(chat.tool("agent_pr_ack", { all: true }), /Close and reopen the chat/);
      await assert.rejects(chat.tool("agent_pr_unwatch", { target: prUrl }), /Close and reopen the chat/);
    };
    const streaming = preflight === "steering" || preflight === "follow-up" || preflight === "queued";
    if (streaming) {
      start("user");
      chat.emit("message_start", { message: { role: "user", content: "Start a turn" } });
      chat.emit("context", { messages: [] });
    }
    const text = "Mark the alerts read";
    chat.emit("input", { source: "interactive", text,
      streamingBehavior: streaming ? preflight === "follow-up" ? "followUp" : "steer" : undefined });
    if (preflight === "queued") chat.emit("message_start", { message: { role: "user", content: text } });
    if (streaming) settle(); // A steering or follow-up input can still be in an async input hook.
    bridge.setConsumer(id, consumer);
    await chat.command(`unwatch ${issueUrl}`); // Wait for the new binding's idle refresh.
    if (preflight === "overlapping") chat.emit("input", { source: "extension", text: "Check the inbox" });

    start(preflight === "failed" ? "custom" : "user");
    await rejectTools();
    settle();
    chat.emit("input", { source: "interactive", text: "Try again" });
    start("user");
    await rejectTools();
    settle();
    chat.emit("session_shutdown");
    chat.start();
    assert.deepEqual(await f.inbox(original), oldUnread);
    assert.deepEqual(await f.inbox(consumer), newUnread);
    assert.equal((await f.json<unknown[]>("watch", "list", "--consumer", consumer)).length, 1);

    chat.emit("input", { source: "interactive", text: "Retry in the active consumer" });
    start("user");
    const result = await chat.tool("agent_pr_ack", { all: true });
    assert.equal(JSON.parse(result.content[0].text).consumer, consumer);
    assert.deepEqual(await f.inbox(original), oldUnread);
    assert.deepEqual(await f.inbox(consumer), []);
  });
}

for (const completion of ["session_compact", "session_compact_failed", "session_tree"] as const) {
  test(`${completion} does not clear the consumer fence from a standalone Pi operation`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    useFixtureEnv(t, f);
    const id = `switch-during-${completion}`;
    const consumer = `project:${id}`;
    const chat = harness(f.dir, id);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    const bridge = (globalThis as Record<symbol, { setConsumer(id: string, consumer: string | undefined): void }>)[Symbol.for("pi.agent-pr-alerts.bridge.v1")];
    t.after(() => bridge.setConsumer(id, undefined));

    chat.setIdle(false);
    bridge.setConsumer(id, consumer);
    // Pi clears the navigation busy flag before session_tree and the manual compaction
    // flag before session_compact_failed; session_compact runs before that flag is cleared.
    if (completion !== "session_compact") chat.setIdle(true);
    chat.emit(completion, { reason: "manual" });
    chat.setIdle(false);
    chat.emit("before_agent_start", { messageType: "custom", message: { customType: "another-extension" } });
    chat.emit("agent_start");
    await assert.rejects(chat.tool("agent_pr_unwatch", { target: issueUrl }), /Close and reopen the chat/);
  });
}

for (const switchDuring of ["failed preparation", "next preparation"] as const) {
  test(`a consumer switch during ${switchDuring} blocks ambiguous custom-turn alert tools until recovery`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    useFixtureEnv(t, f);
    const id = "custom-after-failed-preparation";
    const original = `pi:${id}`;
    const consumer = `project:${id}`;
    await f.add(1, original);
    await f.add(1, consumer);
    const ready = await f.waitForPoll(prUrl);
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    const oldUnread = await eventually(f.inboxProbe(original), rows => rows.length === 1);
    const newUnread = await eventually(f.inboxProbe(consumer), rows => rows.length === 1);
    const chat = harness(f.dir, id);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    const bridge = (globalThis as Record<symbol, { setConsumer(id: string, consumer: string | undefined): void }>)[Symbol.for("pi.agent-pr-alerts.bridge.v1")];
    t.after(() => bridge.setConsumer(id, undefined));

    chat.setIdle(false);
    chat.emit("before_agent_start", { messageType: "custom", message: { customType: "first-extension" } });
    if (switchDuring === "failed preparation") bridge.setConsumer(id, consumer);
    chat.setIdle(true); // Failed preparation emits neither agent_start nor agent_settled.
    chat.setIdle(false); // Another extension immediately starts a run without input.
    if (switchDuring === "next preparation") bridge.setConsumer(id, consumer);
    chat.emit("before_agent_start", { messageType: "custom", message: { customType: "second-extension" } });
    chat.emit("agent_start");
    await assert.rejects(chat.tool("agent_pr_inbox", {}), /Close and reopen the chat/);
    await assert.rejects(chat.tool("agent_pr_ack", { all: true }), /Close and reopen the chat/);
    await assert.rejects(chat.tool("agent_pr_unwatch", { target: prUrl }), /Close and reopen the chat/);
    assert.deepEqual(await f.inbox(original), oldUnread);
    assert.deepEqual(await f.inbox(consumer), newUnread);
    for (const key of [original, consumer]) {
      assert.equal((await f.json<unknown[]>("watch", "list", "--consumer", key)).length, 1);
    }

    chat.setIdle(true);
    chat.emit("agent_settled", { aborted: false });
    chat.emit("session_shutdown");
    chat.start();
    chat.emit("input", { text: "retry" });
    chat.setIdle(false);
    chat.emit("before_agent_start", { messageType: "user" });
    chat.emit("agent_start");
    const result = await chat.tool("agent_pr_ack", { all: true });
    assert.deepEqual(JSON.parse(result.content[0].text), { consumer, acknowledged: newUnread.map(delivery => delivery.id) });
    assert.deepEqual(await f.inbox(original), oldUnread);
    assert.deepEqual(await f.inbox(consumer), []);
  });
}

test("an automatic wake after failed Pi preparation can use its current consumer's tools", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  const id = "wake-after-failed-preparation";
  const consumer = `project:${id}`;
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const snapshot = await gateCli(f, "wake-snapshot", ["events", "snapshot", "--after", "0"]);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: snapshot.wrapper, AGENT_PR_ALERTS_CONSUMER: consumer });
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await snapshot.entered();
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(f.inboxProbe(consumer), rows => rows.length === 1);

  // Pi can begin and fail another preparation during the fresh snapshot under the lease.
  const actual = globalThis.setTimeout;
  let raced = false;
  t.mock.method(globalThis, "setTimeout", (callback: Parameters<typeof actual>[0], delay?: number, ...args: unknown[]) => {
    if (delay === 0 && !raced && existsSync(wakeFile(f.dir, consumer, "sqlite3"))) {
      raced = true;
      return actual(() => {
        chat.setIdle(false);
        callback(...args);
        chat.setIdle(true); // Preparation failed without agent_settled, after the refresh began.
      }, delay);
    }
    return actual(callback, delay, ...args);
  });
  chat.setIdle(true);
  await snapshot.release();
  await eventually(() => chat.turns, turns => turns.length === 1);
  assert.equal(raced, true);
  const result = await chat.tool("agent_pr_ack", { all: true });
  assert.equal(JSON.parse(result.content[0].text).consumer, consumer);
  assert.deepEqual(await f.inbox(consumer), []);
});

test("a comment tracked before a consumer switch does not auto-ack in the new inbox", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const consumer = "project:echo-switch";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, "echo-switch");
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  chat.completeTool(directCreate("gh pr comment 1 --body test", `${prUrl}#issuecomment-1`));
  await chat.command(`consumer ${consumer}`);
  chat.emit("session_shutdown");
  chat.start();
  await chat.command(`unwatch ${issueUrl}`);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.equal((await f.inbox(consumer)).length, 1);
});

test("in-flight GitHub tool results do not auto-watch or suppress echoes after a bridge consumer switch", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_AUTO_WATCH: undefined });
  const id = "in-flight-consumer";
  const consumer = "project:in-flight-consumer";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });

  const commentResult = { ...directCreate("gh pr comment 1 --body test", `${prUrl}#issuecomment-1`), toolCallId: "comment" };
  const createResult = { ...mcpCreate("https://github.com/acme/demo/pull/3"), toolCallId: "script/1", parentToolCallId: "script" };
  chat.emit("tool_call", commentResult);
  chat.emit("tool_call", createResult);
  const bridge = (globalThis as Record<symbol, { setConsumer(id: string, consumer: string | undefined): void }>)[Symbol.for("pi.agent-pr-alerts.bridge.v1")];
  bridge.setConsumer(id, consumer);
  t.after(() => bridge.setConsumer(id, undefined));
  await chat.command(`unwatch ${issueUrl}`);
  chat.emit("tool_result", commentResult);
  chat.emit("tool_result", createResult);
  chat.emit("session_shutdown");
  chat.start();
  await chat.command(`unwatch ${issueUrl}`);
  chat.completeTool(directCreate("gh pr create", "https://github.com/acme/demo/pull/5"));

  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.equal((await f.inbox(consumer)).length, 1);
  const list = (name: string) => f.json<{ target: { number: number } }[]>("watch", "list", "--consumer", name);
  const watches = await eventually(() => list(consumer), rows => rows.some(watch => watch.target.number === 5));
  assert.deepEqual(watches.map(watch => watch.target.number).sort(), [1, 5]);
  assert.deepEqual(await list(`pi:${id}`), []);
});

test("suppresses self-authored gh pr comment echo wakes and respects pi.idle-wake.v1 reservations", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const chat = harness(f.dir, "echo-wake");
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });

  await chat.tool("agent_pr_watch", { target: prUrl });
  const ready = await f.waitForStatus(s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === epoch);
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);

  // Simulate this chat posting a `@codex review` comment via gh pr comment.
  const selfUrl = `${prUrl}#issuecomment-1`;
  chat.completeTool({
    toolName: "bash",
    isError: false,
    input: { command: "gh pr comment 1 --body '@codex review'" },
    content: [{ type: "text", text: `${selfUrl}\n` }],
  });

  const at1 = ready.coverage[0].next_poll_at;
  f.target(1).timeline = [comment(1, at1 - 1)];
  await f.time(at1);
  // Wait for the self-echo delivery to be auto-acked without waking the chat.
  await eventually(f.inboxProbe("pi:echo-wake", "--history"), rows => rows.length === 1 && rows[0].acked);
  assert.equal(chat.turns.length, 0);

  // Now reserve pi.idle-wake.v1 (simulating pi-subagents starting a turn) and trigger a real failure.
  const wakeSym = Symbol.for("pi.idle-wake.v1");
  const wakeMap = (globalThis as Record<symbol, WeakMap<object, { sessionId: string; sentAt?: number }>>)[wakeSym]
    ?? ((globalThis as Record<symbol, WeakMap<object, { sessionId: string; sentAt?: number }>>)[wakeSym] = new WeakMap());
  const next = await f.waitForStatus(s => s.coverage[0]?.last_ok_at === at1);
  const at2 = next.coverage[0].next_poll_at;
  wakeMap.set(chat.sessionManager, { sessionId: "echo-wake", sentAt: Date.now() });
  f.target(1).checks = [check(1, "FAILURE", at2 - 1)];
  await f.time(at2);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.equal(chat.turns[0].message.customType, "agent-pr-alerts");
  assert.deepEqual(chat.turns[0].options, { triggerTurn: false });
  const [external] = await f.inbox("pi:echo-wake");
  const cursor = wakeFile(f.dir, "pi:echo-wake", "cursor");
  assert.equal(existsSync(cursor), false, "a passive notice has not admitted a wake yet");
  chat.emit("agent_start");
  assert.equal(existsSync(cursor), false, "starting a turn alone does not confirm its context");
  chat.request([{ role: "custom", ...chat.turns[0].message }]);
  assert.equal(Number((await readFile(cursor, "utf8")).trim().split(" ")[1]), external.id);
  await chat.tool("agent_pr_unwatch", { target: issueUrl }); // Refresh without removing the PR watch.
  assert.equal(chat.turns.length, 1);
});

for (const claim of ["foreign", "owned", "replaced", "retimed"] as const) {
  test(`detaching Alerts clears only its exact idle reservation (${claim})`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    accelerateWakePolls(t);
    useFixtureEnv(t, f);
    const id = `detach-${claim}-reservation`;
    const consumer = `pi:${id}`;
    const chat = harness(f.dir, id);
    chat.save();
    chat.setWakeDelivery(false);
    const globals = globalThis as Record<symbol, WeakMap<object, { sessionId: string; sentAt?: number }>>;
    const reservations = globals[Symbol.for("pi.idle-wake.v1")] ??= new WeakMap();
    if (claim === "foreign") {
      reservations.set(chat.sessionManager, { sessionId: id, sentAt: Date.now() });
      chat.start({ reload: true });
    } else {
      await f.add(1, consumer);
      const ready = await f.waitForPoll(prUrl);
      chat.start();
      f.beforeStop(() => { chat.emit("session_shutdown"); });
      await chat.command(`unwatch ${issueUrl}`);
      f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
      await f.time(ready.next_poll_at);
      const [wake] = await eventually(() => chat.turns, rows => rows.length === 1);
      assert.deepEqual(wake.options, { triggerTurn: true, deliverAs: "followUp" });
      const original = reservations.get(chat.sessionManager)!;
      if (claim === "replaced") reservations.set(chat.sessionManager, { ...original });
      if (claim === "retimed") original.sentAt = original.sentAt! + 1;
    }
    const reservation = reservations.get(chat.sessionManager)!;
    const sentAt = reservation.sentAt;
    assert.equal(typeof sentAt, "number");
    chat.emit("session_shutdown");
    assert.equal(reservations.get(chat.sessionManager), reservation);
    assert.equal(reservation.sentAt, claim === "owned" ? undefined : sentAt);
  });
}

test("an idle passive wake notice is filtered after another chat acknowledges the feedback", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  useFixtureEnv(t, f);
  const id = "ack-before-passive-wake";
  const consumer = `pi:${id}`;
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  const g = globalThis as Record<symbol, WeakMap<object, { sessionId: string; sentAt?: number }>>;
  const reservations = g[Symbol.for("pi.idle-wake.v1")] ??= new WeakMap();
  reservations.set(chat.sessionManager, { sessionId: id, sentAt: Date.now() });

  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  const [turn] = await eventually(() => chat.turns, rows => rows.length === 1);
  assert.deepEqual(turn.options, { triggerTurn: false });
  const [delivery] = await f.inbox(consumer);
  await f.cli("events", "ack", String(delivery.id), "--consumer", consumer);
  await eventually(() => chat.stats.get("agent-pr-alerts"), value => value === undefined);

  chat.setIdle(false);
  const trigger = { role: "custom", customType: "another-extension", content: "scheduled work" };
  chat.emit("before_agent_start", { messageType: "custom", message: trigger });
  chat.emit("agent_start");
  assert.deepEqual(chat.emit("context", { messages: [{ role: "custom", ...turn.message }, trigger] }), { messages: [trigger] });
  assert.equal(existsSync(wakeFile(f.dir, consumer, "cursor")), false);
  assert.equal(wakeLocked(f.dir, consumer), false);
});

test("a saved passive wake notice stays out of context after a consumer switch or non-TUI resume", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const id = "stale-wake-notice";
  const consumer = `pi:${id}`;
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  const g = globalThis as Record<symbol, WeakMap<object, { sessionId: string; sentAt?: number }>>;
  const reservations = g[Symbol.for("pi.idle-wake.v1")] ??= new WeakMap();
  reservations.set(chat.sessionManager, { sessionId: id, sentAt: Date.now() });

  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.deepEqual(chat.turns[0].options, { triggerTurn: false });
  await chat.command("consumer project:after-switch");
  const trigger = { role: "custom", customType: "another-extension", content: "scheduled work" };
  const messages = [{ role: "custom", ...chat.turns[0].message }, trigger];
  chat.emit("agent_start");
  assert.deepEqual(chat.emit("context", { messages }), { messages: [trigger] });
  assert.equal(existsSync(wakeFile(f.dir, consumer, "cursor")), false);
  chat.emit("session_shutdown");

  for (const mode of ["print", "rpc"] as const) {
    const resumed = harness(f.dir, id, chat.entries, mode);
    resumed.start();
    assert.deepEqual(resumed.emit("context", { messages }), { messages: [trigger] }, `${mode} must drop only the stale alert`);
    assert.equal(resumed.emit("context", { messages: [trigger] }), undefined);
    resumed.emit("session_shutdown");
  }
});

for (const confirmation of ["filtered", "unknown", "unavailable"] as const) {
  test(`the ${confirmation} provider request path suppresses a replay without advancing the admitted cursor`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    accelerateWakePolls(t);
    useFixtureEnv(t, f);
    const id = `wake-provider-${confirmation}`;
    const consumer = `pi:${id}`;
    await f.add(1, consumer);
    const ready = await f.waitForPoll(prUrl);
    const chat = harness(f.dir, id);
    chat.setWakeDelivery(false);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    await eventually(() => chat.turns, rows => rows.length === 1);
    const cursor = wakeFile(f.dir, consumer, "cursor");
    function project(wake: typeof chat.turns[number]["message"]) {
      chat.setIdle(false);
      chat.emit("agent_start");
      const result = chat.emit("context", { messages: [{ role: "custom", ...wake }] }) as { messages: RequestMessage[] };
      assert.equal(existsSync(cursor), false, "context alone must not confirm the wake");
      assert.equal(result.messages.length, 1);
      const { id } = wake.details as { id: string };
      assert(!wake.content.includes(id), "the displayed/transcript notice does not contain the marker");
      assert(result.messages[0].content.includes(id), "the transient request carries the exact notice ID");
      return result.messages[0].content;
    }
    const first = project(chat.turns[0].message);
    if (confirmation === "filtered") {
      chat.emit("before_provider_request", { payload: { messages: [{ content: "another extension removed the notice" }] } });
    } else if (confirmation === "unknown") {
      let accessedAuthorization = false;
      const payload = { novelBody: { messages: [{ content: first }] }, get authorization() { accessedAuthorization = true; return "unused"; } };
      chat.emit("before_provider_request", { payload });
      assert.equal(accessedAuthorization, false);
    }
    assert.equal(existsSync(cursor), false);
    chat.setIdle(true);
    chat.emit("agent_settled", { aborted: false });
    assert.equal(wakeLocked(f.dir, consumer), false);

    await chat.command(`unwatch ${issueUrl}`);
    assert.equal(chat.stats.get("agent-pr-alerts"), "PR alerts: 1 unread");
    assert.equal(chat.notices.filter(notice => notice.includes("could not confirm a wake")).length, 1);
    assert.equal(chat.turns.length, 1);
    assert.equal((await f.inbox(consumer)).length, 1);
    const next = await f.waitForPoll(prUrl, ready.next_poll_at);
    f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
    await f.time(next.next_poll_at);
    await eventually(() => chat.turns, rows => rows.length === 2);
    const second = project(chat.turns[1].message);
    assert.notEqual(second, first);
    const payload = confirmation === "filtered" ? { input: [{ content: [{ type: "input_text", text: second }] }] }
      : confirmation === "unknown" ? { contents: [{ parts: [{ text: second }] }] }
      : { context: { messages: [{ content: [{ text: second }] }] } };
    chat.emit("before_provider_request", { payload });
    const deliveries = await f.inbox(consumer);
    assert.equal(deliveries.length, 2);
    assert.equal(Number((await readFile(cursor, "utf8")).trim().split(" ")[1]), deliveries.at(-1)!.id);
    assert.equal(wakeLocked(f.dir, consumer), false);
  });
}

for (const triggerTurn of [true, false]) {
  test(`a ${triggerTurn ? "triggering" : "passive"} wake survives slow Pi run preparation and daemon updates`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    accelerateWakePolls(t);
    const wrapper = join(f.dir, "updating-cli");
    const updating = join(f.dir, "updating");
    const observed = join(f.dir, "observed-update");
    await writeFile(wrapper, `#!/bin/sh
if [ "$1 $2" = 'events snapshot' ] && [ -f ${shellQuote(updating)} ]; then
  touch ${shellQuote(observed)}
  printf '%s\\n' '{"updating":true}'
  exit 0
fi
exec ${shellQuote(f.env.AGENT_PR_ALERTS_BIN)} "$@"
  `, { mode: 0o700 });
    useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: wrapper });
    const id = "slow-wake-preparation";
    const consumer = `pi:${id}`;
    await f.add(1, consumer);
    const ready = await f.waitForPoll(prUrl);
    const chat = harness(f.dir, id);
    chat.setWakeDelivery(false);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
    if (!triggerTurn) {
      const g = globalThis as Record<symbol, WeakMap<object, { sessionId: string; sentAt?: number }>>;
      const reservations = g[Symbol.for("pi.idle-wake.v1")] ??= new WeakMap();
      reservations.set(chat.sessionManager, { sessionId: id, sentAt: Date.now() });
    }
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    await eventually(() => chat.turns, rows => rows.length === 1);
    assert.deepEqual(chat.turns[0].options, triggerTurn ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: false });

    // Pi reports busy while preparing the run, before either lifecycle event has fired.
    chat.setIdle(false);
    const now = Date.now;
    t.mock.method(Date, "now", () => now() + 11_000);
    await chat.tool("agent_pr_unwatch", { target: issueUrl });
    assert.equal(wakeLocked(f.dir, consumer), true);
    await writeFile(updating, "");
    await chat.tool("agent_pr_unwatch", { target: issueUrl });
    assert.equal(existsSync(observed), true);
    assert.equal(wakeLocked(f.dir, consumer), true);
    chat.emit("agent_start");
    const message = { role: "custom", ...chat.turns[0].message };
    assert.equal(chat.request([message]).length, 1, "the wake notice stays in the request");
    const [delivery] = await f.inbox(consumer);
    assert.equal(Number((await readFile(wakeFile(f.dir, consumer, "cursor"), "utf8")).trim().split(" ")[1]), delivery.id);
    assert.equal(wakeLocked(f.dir, consumer), false);
    assert.equal(chat.turns.length, 1);
  });
}

for (const removeWatch of [false, true]) {
  test(`a dispatched wake stays in a preparing request after concurrent ${removeWatch ? "acknowledgement and unwatch" : "acknowledgement"}`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    accelerateWakePolls(t);
    useFixtureEnv(t, f);
    const id = "ack-during-wake-preparation";
    const consumer = `pi:${id}`;
    await f.add(1, consumer);
    const ready = await f.waitForPoll(prUrl);
    const chat = harness(f.dir, id);
    chat.setWakeDelivery(false);
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    const [turn] = await eventually(() => chat.turns, rows => rows.length === 1);
    assert.deepEqual(turn.options, { triggerTurn: true, deliverAs: "followUp" });
    chat.setIdle(false);
    const [delivery] = await f.inbox(consumer);
    if (removeWatch) await f.cli("watch", "remove", prUrl, "--consumer", consumer);
    await f.cli("events", "ack", String(delivery.id), "--consumer", consumer);
    await eventually(() => chat.stats.get("agent-pr-alerts"), value => value === undefined);

    assert.equal(wakeLocked(f.dir, consumer), true);
    chat.emit("before_agent_start", { messageType: "custom", message: turn.message });
    chat.emit("agent_start");
    assert.equal(chat.request([{ role: "custom", ...turn.message }]).length, 1);
    assert.equal(Number((await readFile(wakeFile(f.dir, consumer, "cursor"), "utf8")).trim().split(" ")[1]), delivery.id);
    assert.equal(wakeLocked(f.dir, consumer), false);
    assert.equal(chat.turns.length, 1);
  });
}

test("an unconfirmed wake survives shared handoff and reopen without replay, even if preparing the next marker fails", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  useFixtureEnv(t, f, { PI_PROJECT_SLUG: "unrelated-run" });
  const consumer = "project:unrelated-run";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const owner = harness(f.dir, "unrelated-run-owner");
  owner.setWakeDelivery(false);
  const waiting = harness(f.dir, "unrelated-run-waiting");
  waiting.setEditor("waiting on a draft");
  for (const chat of [owner, waiting]) {
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  }
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => owner.turns, rows => rows.length === 1);
  assert.equal(wakeLocked(f.dir, consumer), true);

  owner.setIdle(false);
  owner.emit("agent_start");
  owner.emit("context", { messages: [{ role: "user", content: "unrelated prompt" }] });
  assert.equal(wakeLocked(f.dir, consumer), false);
  assert.equal(existsSync(wakeFile(f.dir, consumer, "cursor")), false);
  const pending = wakeFile(f.dir, consumer, "pending");
  const attempt = await readFile(pending, "utf8");
  assert.match(attempt, /^unconfirmed /);
  owner.emit("session_shutdown");
  waiting.setEditor("");
  await eventually(() => waiting.stats.get("agent-pr-alerts"), status => status === "PR alerts: 1 unread");
  assert.deepEqual(waiting.turns, []);
  waiting.emit("session_shutdown");
  waiting.start();
  await eventually(() => waiting.stats.get("agent-pr-alerts"), status => status === "PR alerts: 1 unread");
  assert.deepEqual(waiting.turns, []);
  assert.equal((await f.inbox(consumer)).length, 1);

  const blockedWrite = `${pending}.tmp`;
  await mkdir(blockedWrite);
  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  await eventually(() => waiting.notices, rows => rows.some(row => row.includes("Could not prepare a wake")));
  assert.equal(await readFile(pending, "utf8"), attempt, "a failed write must not lose the earlier suppression");
  assert.deepEqual(waiting.turns, []);
  await rmdir(blockedWrite);
  await waiting.command(`unwatch ${issueUrl}`);
  await eventually(() => waiting.turns, rows => rows.length === 1);
  assert.equal(owner.turns.length, 1);
  assert.equal(existsSync(pending), false);
  assert.equal((await f.inbox(consumer)).length, 2);
});

test("reading unconfirmed wake feedback leaves only the unrelated unread count after reopen", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  useFixtureEnv(t, f);
  const id = "unconfirmed-wake-older-backlog";
  const consumer = `pi:${id}`;
  await f.add(1, consumer);
  const first = await f.waitForPoll(prUrl);
  f.target(1).timeline = [comment(1, first.next_poll_at - 1)];
  await f.time(first.next_poll_at);
  const [backlog] = await eventually(f.inboxProbe(consumer), rows => rows.length === 1);
  const next = await f.waitForPoll(prUrl, first.next_poll_at);
  const chat = harness(f.dir, id);
  chat.setWakeDelivery(false);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.get("agent-pr-alerts"), status => status === "PR alerts: 1 unread");

  f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  chat.setIdle(false);
  chat.emit("agent_start");
  chat.emit("context", { messages: [{ role: "user", content: "unrelated prompt" }] });
  chat.setIdle(true);
  const warningCount = () => chat.notices.filter(notice => notice.includes("could not confirm a wake")).length;
  const [, woken] = await f.inbox(consumer);
  await f.cli("events", "ack", String(woken.id), "--consumer", consumer);
  await chat.command(`unwatch ${issueUrl}`);
  assert.equal(chat.stats.get("agent-pr-alerts"), "PR alerts: 1 unread");
  assert.deepEqual((await f.inbox(consumer)).map(row => row.id), [backlog.id]);
  const attempt = await readFile(wakeFile(f.dir, consumer, "pending"), "utf8");
  assert.match(attempt, /^unconfirmed /);

  chat.emit("session_shutdown");
  chat.start();
  await eventually(() => chat.stats.get("agent-pr-alerts"), status => typeof status === "string");
  await chat.command(`unwatch ${issueUrl}`);
  assert.equal(chat.stats.get("agent-pr-alerts"), "PR alerts: 1 unread");
  assert.equal(warningCount(), 1);
  assert.equal(chat.turns.length, 1);
  assert.equal(await readFile(wakeFile(f.dir, consumer, "pending"), "utf8"), attempt);
});

test("an echo check rechecks unread feedback acknowledged while the lookup was pending", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  const lookup = await gateCli(f, "block-echo-until-ack", ["events", "inbox"]);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: lookup.wrapper });
  const id = "echo-concurrent-ack";
  const consumer = `pi:${id}`;
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  chat.completeTool(directCreate("gh pr comment 1 --body test", `${prUrl}#issuecomment-2`));
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await lookup.entered();
  const [delivery] = await f.inbox(consumer);
  await f.cli("events", "ack", String(delivery.id), "--consumer", consumer);
  await lookup.release();
  await chat.tool("agent_pr_unwatch", { target: issueUrl }); // Wait for the gated refresh.
  await eventually(() => chat.stats.get("agent-pr-alerts"), value => value === undefined);
  assert.deepEqual(chat.turns, []);
  assert.equal(wakeLocked(f.dir, consumer), false);
  assert.equal(existsSync(wakeFile(f.dir, consumer, "cursor")), false);
});

test("a slow post-echo snapshot rearms polling even when a timer fires during the read", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const snapshot = await gateCli(f, "slow-post-echo-snapshot", ["events", "snapshot", "--after", "0"]);
  const inboxRead = join(f.dir, "echo-inbox-read");
  const wrapper = join(f.dir, "delay-only-post-echo-snapshot");
  await writeFile(wrapper, `#!/bin/sh
if [ "$1 $2" = 'events inbox' ]; then touch ${shellQuote(inboxRead)}; fi
if [ -f ${shellQuote(inboxRead)} ]; then exec ${shellQuote(snapshot.wrapper)} "$@"; fi
exec ${shellQuote(f.env.AGENT_PR_ALERTS_BIN)} "$@"
`, { mode: 0o700 });
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: wrapper });
  const actual = globalThis.setTimeout;
  let timerFired = false;
  t.mock.method(globalThis, "setTimeout", (callback: Parameters<typeof actual>[0], delay?: number, ...args: unknown[]) =>
    delay === 2_000 ? actual(() => {
      if (existsSync(`${snapshot.wrapper}.entered`)) timerFired = true;
      callback(...args);
    }, 75) : actual(callback, delay, ...args));
  const id = "slow-post-echo-snapshot";
  const consumer = `pi:${id}`;
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  chat.completeTool(directCreate("gh pr comment 1 --body test", `${prUrl}#issuecomment-3`));
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await snapshot.entered();
  await eventually(() => timerFired, Boolean);
  await snapshot.release();
  await eventually(() => chat.turns, rows => rows.length === 1);

  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  await eventually(() => chat.stats.get("agent-pr-alerts"), value => value === "PR alerts: 2 unread");
});

async function gateFinalProfile(f: Awaited<ReturnType<typeof fixture>>, consumer: string) {
  const lease = wakeFile(f.dir, consumer, "sqlite3");
  const profile = await gateCli(f, "slow-final-profile-doctor", ["doctor", "--json"]);
  const snapshot = join(f.dir, "snapshot-under-lease");
  const wrapper = join(f.dir, "delay-only-final-profile");
  await writeFile(wrapper, `#!/bin/sh
if [ "$1 $2" = 'events snapshot' ] && [ -f ${shellQuote(lease)} ]; then touch ${shellQuote(snapshot)}; fi
if [ -f ${shellQuote(snapshot)} ]; then exec ${shellQuote(profile.wrapper)} "$@"; fi
exec ${shellQuote(f.env.AGENT_PR_ALERTS_BIN)} "$@"
`, { mode: 0o700 });
  return { ...profile, cli: wrapper };
}

test("a slow final profile lookup rearms polling after the in-flight timer fires", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const id = "slow-final-profile";
  const consumer = `pi:${id}`;
  const profile = await gateFinalProfile(f, consumer);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: profile.cli });
  const actual = globalThis.setTimeout;
  let timerFired = false;
  t.mock.method(globalThis, "setTimeout", (callback: Parameters<typeof actual>[0], delay?: number, ...args: unknown[]) =>
    delay === 2_000 ? actual(() => {
      if (existsSync(`${profile.wrapper}.entered`)) timerFired = true;
      callback(...args);
    }, 75) : actual(callback, delay, ...args));
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await chat.command(`unwatch ${issueUrl}`);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await profile.entered();
  await eventually(() => timerFired, Boolean);
  await profile.release();
  await eventually(() => chat.turns, rows => rows.length === 1);

  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 16_000);
  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 2);
});

test("acknowledgement during final profile lookup prevents an empty wake", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const id = "ack-during-final-profile";
  const consumer = `pi:${id}`;
  const profile = await gateFinalProfile(f, consumer);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: profile.cli });
  accelerateWakePolls(t);
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await chat.command(`unwatch ${issueUrl}`);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await profile.entered();
  const [delivery] = await f.inbox(consumer);
  await f.cli("events", "ack", String(delivery.id), "--consumer", consumer);
  await profile.release();
  await eventually(() => chat.stats.get("agent-pr-alerts"), value => value === undefined);
  assert.deepEqual(chat.turns, []);
  assert.equal(wakeLocked(f.dir, consumer), false);
  assert.equal(existsSync(wakeFile(f.dir, consumer, "cursor")), false);

  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
});

test("an echo check cannot dispatch after context releases its wake lease", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  const lookup = await gateCli(f, "block-echo-lookup", ["events", "inbox"]);
  useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: lookup.wrapper });
  const id = "echo-lost-lease";
  const consumer = `pi:${id}`;
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.setWakeDelivery(false);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  chat.completeTool(directCreate("gh pr comment 1 --body test", `${prUrl}#issuecomment-2`));
  const refresh = chat.tool("agent_pr_unwatch", { target: issueUrl });
  await lookup.entered();

  chat.setIdle(false);
  chat.emit("agent_start");
  chat.emit("context", { messages: [{ role: "user", content: "unrelated prompt" }] });
  chat.emit("agent_settled", { aborted: false });
  chat.setIdle(true);
  const nextOwner = new DatabaseSync(wakeFile(f.dir, consumer, "sqlite3"));
  try {
    nextOwner.exec("BEGIN EXCLUSIVE");
    await lookup.release();
    await refresh;
    assert.equal(chat.turns.length, 1);
    assert.match(await readFile(wakeFile(f.dir, consumer, "pending"), "utf8"), /^unconfirmed /);
  } finally { nextOwner.close(); }
});

for (const dispatch of ["no lifecycle", "throws"] as const) {
  test(`a triggering wake that ${dispatch === "throws" ? "throws" : "emits no lifecycle events"} does not trigger again for the same feedback`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    accelerateWakePolls(t);
    useFixtureEnv(t, f);
    const id = dispatch === "throws" ? "throwing-wake" : "wake-without-lifecycle";
    const consumer = `pi:${id}`;
    await f.add(1, consumer);
    const ready = await f.waitForPoll(prUrl);
    const chat = harness(f.dir, id);
    chat.setWakeDelivery(false);
    if (dispatch === "throws") chat.setWakeDispatchError(new Error("fixture threw during dispatch"));
    chat.save();
    chat.start();
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    await chat.command(`unwatch ${issueUrl}`);
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    if (dispatch === "no lifecycle") {
      await eventually(() => chat.turns, rows => rows.length === 1);
      const now = Date.now;
      t.mock.method(Date, "now", () => now() + 11_000);
    }
    const pending = wakeFile(f.dir, consumer, "pending");
    await eventually(() => chat.notices, notices => notices.some(notice => notice.includes("could not confirm a wake")));
    assert.equal(chat.stats.get("agent-pr-alerts"), "PR alerts: 1 unread");
    const previousTurns = dispatch === "throws" ? 0 : 1;
    assert.match(await readFile(pending, "utf8"), /^unconfirmed /);
    assert.equal(wakeLocked(f.dir, consumer), false);
    assert.equal(existsSync(wakeFile(f.dir, consumer, "cursor")), false);
    chat.setWakeDispatchError();
    chat.setWakeDelivery(true);
    await chat.command(`unwatch ${issueUrl}`);
    assert.equal(chat.turns.length, previousTurns);
    assert.equal((await f.inbox(consumer)).length, 1);

    const next = await f.waitForPoll(prUrl, ready.next_poll_at);
    f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
    await f.time(next.next_poll_at);
    await eventually(() => chat.turns, rows => rows.length === previousTurns + 1);
    assert.equal(existsSync(pending), false);
  });
}

test("an unconfirmed wake marker for another inbox identity cannot suppress new feedback", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const foreign = await fixture(t);
  accelerateWakePolls(t);
  useFixtureEnv(t, f);
  const id = "wake-attempt-former-inbox";
  const consumer = `pi:${id}`;
  await f.add(1, consumer);
  await foreign.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const other = fs.statSync(join(foreign.dir, "watch.sqlite3"), { bigint: true });
  const pending = wakeFile(f.dir, consumer, "pending");
  await writeFile(pending, `unconfirmed ${other.dev}:${other.ino} 9000\n`);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await chat.command(`unwatch ${issueUrl}`);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.equal(existsSync(pending), false);
  assert.equal((await f.inbox(consumer)).length, 1);
});

for (const failure of ["lease", "marker"] as const) {
  test(`a persistent wake ${failure} failure reports exhausted retries until polling recovers`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    const id = `${failure}-failure`;
    const consumer = `pi:${id}`;
    await f.add(1, consumer);
    const ready = await f.waitForPoll(prUrl);
    const { wrapper, observations } = await observeSnapshots(f);
    useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: wrapper });
    const lease = wakeFile(f.dir, consumer, "sqlite3");
    if (failure === "lease") await mkdir(lease); // The inbox is readable, but opening the lease must fail.
    const pending = wakeFile(fs.realpathSync.native(f.dir), consumer, "pending");
    let failMarker = failure === "marker";
    if (failMarker) {
      const write = fs.writeFileSync;
      const mock = t.mock.method(fs, "writeFileSync", (path: Parameters<typeof write>[0], data: Parameters<typeof write>[1], options?: Parameters<typeof write>[2]) => {
        if (failMarker && path === pending) throw new Error("fixture blocked wake marker write");
        return write(path, data, options);
      });
      syncBuiltinESMExports();
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    }
    const delays: number[] = [];
    const setTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (callback: Parameters<typeof setTimeout>[0], delay?: number, ...args: unknown[]) => {
      if (delay === 4_000 || delay === 8_000 || delay === 16_000 || delay === 32_000) {
        delays.push(delay);
        delay = 50;
      }
      return setTimeout(callback, delay, ...args);
    });
    const chat = harness(f.dir, id);
    chat.save();
    chat.start();
    t.after(() => { chat.emit("session_shutdown"); });

    await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);
    const failures = () => chat.notices.filter(row => /polling stopped after repeated errors.*agent-pr-alerts doctor.*reopen Pi/.test(row));
    await eventually(failures, rows => rows.length > 0);
    assert.equal((await observations()).filter(row => row.type === "reply" && JSON.parse(row.stdout).new_unread === 1).length,
      failure === "lease" ? 5 : 15); // Claim, lease recheck, and final unread recheck for each marker attempt.
    assert.deepEqual(delays, [4_000, 8_000, 16_000, 32_000]);
    assert.equal(failures().length, 1);
    const wakeProblem = failure === "marker" ? " · wake state unavailable" : "";
    assert.equal(chat.notices.some(row => row.includes(`Could not prepare a wake at ${pending}`)), failure === "marker");
    assert.equal(chat.stats.get("agent-pr-alerts"), `PR alerts: 1 unread · polling stopped${wakeProblem}`);
    assert.deepEqual(chat.turns, []);

    if (failure === "lease") await rmdir(lease);
    else failMarker = false;
    await chat.tool("agent_pr_unwatch", { target: issueUrl }); // Force a refresh without changing the PR watch.
    assert.equal(chat.stats.get("agent-pr-alerts"), `PR alerts: 1 unread${wakeProblem}`);
    assert.deepEqual(chat.turns, []);
  });
}

test("a chat without a model cannot hold the shared consumer's wake lease", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f, { PI_PROJECT_SLUG: "model-eligibility" });
  const consumer = "project:model-eligibility";
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const passive = harness(f.dir, "no-model");
  passive.setHasModel(false);
  passive.save();
  passive.start();
  t.after(() => { passive.emit("session_shutdown"); });
  await eventually(() => passive.stats.has("agent-pr-alerts"), Boolean);
  assert.equal(wakeLocked(f.dir, consumer), false);

  const eligible = harness(f.dir, "has-model");
  eligible.save();
  eligible.start();
  t.after(() => { eligible.emit("session_shutdown"); });
  await eventually(() => eligible.stats.has("agent-pr-alerts"), Boolean);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => eligible.turns, rows => rows.length === 1);
  await eventually(() => passive.stats.get("agent-pr-alerts"), value => value === "PR alerts: 1 unread");
  assert.equal(passive.turns.length, 0);
});

for (const result of ["completed", "aborted", "failed preparation"] as const) {
  test(`automatic wake admission while Pi reports idle (${result})`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    const { wrapper, observations } = await observeSnapshots(f);
    useFixtureEnv(t, f, { AGENT_PR_ALERTS_BIN: wrapper });
    accelerateWakePolls(t);
    const id = "wake-near-settlement";
    await f.add(1, `pi:${id}`);
    const ready = await f.waitForPoll(prUrl);
    const chat = harness(f.dir, id);
    chat.save();
    chat.start();
    chat.setWakeDelivery(false); // A premature send would become a deferred turn in Pi.
    f.beforeStop(() => { chat.emit("session_shutdown"); });
    await chat.command(`unwatch ${issueUrl}`);

    const prompt = "Review my inbox";
    chat.emit("input", { source: "interactive", text: prompt });
    chat.setIdle(false);
    chat.emit("before_agent_start", { messageType: "user", prompt });
    if (result !== "failed preparation") {
      chat.emit("agent_start");
      chat.emit("message_start", { message: { role: "user", content: [{ type: "text", text: prompt }] } });
    }
    chat.setIdle(true); // Pi reports idle before awaiting its agent_settled handlers.
    f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
    await f.time(ready.next_poll_at);

    if (result !== "failed preparation") {
      // Let polling process feedback and reach the wake boundary before delivering settlement.
      await eventually(observations, rows => rows.filter(row => row.type === "reply" && JSON.parse(row.stdout).new_unread === 1).length >= 3);
      await chat.command(`unwatch ${issueUrl}`);
      assert.deepEqual(chat.turns, [], "no wake is submitted during delayed settlement");
      chat.emit("agent_settled", { aborted: result === "aborted" });
    }
    if (result === "aborted") {
      await chat.command(`unwatch ${issueUrl}`);
      assert.deepEqual(chat.turns, [], "no deferred wake can run after the abort");
      assert.equal(chat.stats.get("agent-pr-alerts"), "PR alerts: 1 unread");
    } else {
      const [wake] = await eventually(() => chat.turns, rows => rows.length === 1);
      assert.deepEqual(wake.options, { triggerTurn: true, deliverAs: "followUp" });
    }
  });
}

test("adding a watch after an aborted turn does not replay deliveries received while stopped", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  useFixtureEnv(t, f);
  const id = "stopped-wake";
  const consumer = `pi:${id}`;
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  t.after(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  chat.emit("agent_settled", { aborted: true });
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => chat.stats.get("agent-pr-alerts"), value => value === "PR alerts: 1 unread");
  assert.equal(wakeLocked(f.dir, consumer), false);
  assert.equal(existsSync(wakeFile(f.dir, consumer, "cursor")), false, "stopped view did not announce anything");
  await chat.tool("agent_pr_watch", { target: "acme/demo#3" });
  await chat.tool("agent_pr_unwatch", { target: issueUrl });
  assert.equal(chat.turns.length, 0);
  const next = await f.waitForPoll(prUrl, ready.next_poll_at);
  f.target(1).timeline.push(comment(2, next.next_poll_at - 1));
  await f.time(next.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.equal((await f.inbox(consumer)).length, 2);
});

test("an idle reservation that never starts a turn produces one passive notice and then an actual wake", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  useFixtureEnv(t, f);
  const id = "idle-reservation-expiry";
  const consumer = `pi:${id}`;
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  const g = globalThis as Record<symbol, WeakMap<object, { sessionId: string; sentAt?: number }>>;
  const map = g[Symbol.for("pi.idle-wake.v1")] ??= new WeakMap();
  const reservation = { sessionId: id, sentAt: Date.now() };
  map.set(chat.sessionManager, reservation);
  f.target(1).timeline = [comment(1, ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.deepEqual(chat.turns[0].options, { triggerTurn: false });
  await chat.tool("agent_pr_unwatch", { target: issueUrl });
  assert.equal(chat.turns.length, 1, "refreshing while reserved doesn't repeat the notice");
  chat.setWakeDelivery(false);
  reservation.sentAt -= 15_000;
  await eventually(() => chat.turns, rows => rows.length === 2);
  assert.deepEqual(chat.turns[1].options, { triggerTurn: true, deliverAs: "followUp" });
  chat.emit("agent_start");
  const messages = chat.turns.map(({ message }) => ({ role: "custom", ...message }));
  const projected = chat.request(messages);
  assert.deepEqual(projected.map(message => message.details), [messages[1].details]);
  assert.deepEqual(chat.emit("context", { messages }), { messages: projected }, "retain the identical transient notice for provider continuations");
  assert.notEqual(projected[0].content, messages[1].content, "the transcript remains untagged");
  chat.emit("agent_settled", { aborted: false });
  assert.deepEqual(chat.emit("context", { messages }), { messages: [] });
});

test("pending-to-green checks_passed wakes an idle Pi chat and renders cleanly in inbox", {
  skip: !hasRollups, timeout: 35_000,
}, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  useFixtureEnv(t, f);
  const id = "checks-passed-wake";
  const consumer = `pi:${id}`;
  f.target(1).checks = [pendingCheck(1, epoch - 5), pendingCheck(2, epoch - 5)];
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  assert.equal(chat.turns.length, 0);

  f.target(1).checks = [check(1, "SUCCESS", ready.next_poll_at - 2), check(2, "SUCCESS", ready.next_poll_at - 1)];
  await f.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.deepEqual(chat.turns[0].options, { triggerTurn: true, deliverAs: "followUp" });
  const inboxText = (await chat.tool("agent_pr_inbox", {})).content[0].text;
  assert.match(inboxText, /"kind":"checks_passed"/);
  await chat.command("inbox");
  assert.match(chat.confirmations.at(-1)!, /acme\/demo#1: all checks passed \(2 passed\)/);
  assert.deepEqual(await f.inbox(consumer), []);
});

test("reaction_added wakes an idle Pi chat and renders emoji, author, and subject cleanly in inbox", {
  skip: !hasReactions, timeout: 35_000,
}, async t => {
  const f = await fixture(t);
  accelerateWakePolls(t);
  useFixtureEnv(t, f);
  const id = "reaction-wake";
  const consumer = `pi:${id}`;
  const pr = f.target(1);
  await f.add(1, consumer);
  const ready = await f.waitForPoll(prUrl);
  const chat = harness(f.dir, id);
  chat.save();
  chat.start();
  f.beforeStop(() => { chat.emit("session_shutdown"); });
  await eventually(() => chat.stats.has("agent-pr-alerts"), Boolean);
  assert.equal(chat.turns.length, 0);

  pr.reactions.push(reaction("r-pi-1", "THUMBS_UP", ready.next_poll_at - 1, "chatgpt-codex-connector[bot]"));
  await f.time(ready.next_poll_at);
  await eventually(() => chat.turns, rows => rows.length === 1);
  assert.deepEqual(chat.turns[0].options, { triggerTurn: true, deliverAs: "followUp" });
  const inboxText = (await chat.tool("agent_pr_inbox", {})).content[0].text;
  assert.match(inboxText, /"kind":"reaction_added"/);
  await chat.command("inbox");
  assert.match(chat.confirmations.at(-1)!, /acme\/demo#1: reaction added \(👍 by chatgpt-codex-connector\[bot\] on PR\)/);
  assert.deepEqual(await f.inbox(consumer), []);
});
