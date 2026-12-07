import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { eventually } from "./github-fixture.ts";

const a = "aaaaaaaa-1234-4321-1234-aaaaaabbcccc";
const b = "bbbbbbbb-1234-4321-1234-aaaaaabbcccc";
const uri = "ui://agent-pr-alerts/footer";

test("Codex advertises and supplies a cached count scoped to the displayed thread", { timeout: 9_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pr-alerts-codex-fixture-"));
  const calls = join(dir, "calls");
  const cli = join(dir, "alerts");
  await writeFile(cli, `#!/bin/sh
printf '%s\n' "$*" >> "$CALLS"
case "$*" in
'events snapshot --consumer codex:${a}') echo '{"unread":3,"paused":false}' ;;
'events snapshot --consumer codex:${b}') echo '{"unread":0,"paused":false}' ;;
*) exit 2 ;;
esac
`, { mode: 0o700 });
  const processHandle = spawn(process.execPath, ["packages/codex/statusline.mjs"], {
    env: { ...process.env, AGENT_PR_ALERTS_BIN: cli, CALLS: calls }, stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: processHandle.stdout })[Symbol.asyncIterator]();
  t.after(async () => { processHandle.kill(); await rm(dir, { recursive: true, force: true }); });
  let seq = 0;
  async function send(method: string, params = {}) {
    const id = ++seq;
    processHandle.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
    const line = await lines.next();
    assert.equal(line.done, false);
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    return reply.result;
  }
  assert.equal((await send("initialize", { protocolVersion: "2025-11-25" })).protocolVersion, "2025-11-25");
  assert.deepEqual((await send("tools/list")).tools[0]._meta["openai/ui"].entrypoints, [{ type: "statusline", resourceUri: uri }]);
  async function count(id: string) {
    const res = await send("resources/read", { uri, _meta: { "com.openai/codex-statusline-state": { thread: { id } } } });
    assert.equal(res.contents[0].uri, uri);
    return JSON.parse(res.contents[0].text);
  }
  assert.equal(await count("not a thread"), null);
  await eventually(() => count(a), row => row === "PR alerts: 3 unread");
  await eventually(() => count(b), row => row === null);
  assert.equal(await count(a), "PR alerts: 3 unread");
  assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n"), [
    `events snapshot --consumer codex:${a}`, `events snapshot --consumer codex:${b}`,
  ]);
});
