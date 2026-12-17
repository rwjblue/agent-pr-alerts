import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { check, cliPath, comment, eventually, fixture, iso } from "./github-fixture.ts";

const exec = promisify(execFile);
const timed = { timeout: 45_000 };
const realWakeBin = process.env.AGENT_WAKE_TEST_BIN;

// Stay within Agent Wake's 24h future clock-skew limit so payloads are valid against real `agent-wake`.
function recentEpoch(): number {
  return Math.floor(Date.now() / 1000) - 3_600;
}

interface FakeWakeEvent {
  delivery_id: number;
  event_id: string;
  idempotency_key: string;
  consumer_id: string;
  policy: string;
  producer: string | null;
  as_producer: string | null;
  profile: string;
  state_dir: string | null;
  event: {
    kind: string;
    occurred_at: string;
    subject_ref: string;
    summary: string;
    details: Record<string, unknown>;
  };
}

interface FakeWakeState {
  store_incarnation_id: string;
  next_id: number;
  events: FakeWakeEvent[];
  attempts: Array<{
    mode: string;
    idempotency_key: string;
    consumer_id: string;
    producer: string | null;
    as_producer: string | null;
    env_leaked: string[];
  }>;
}

interface OutboxRow {
  id: number;
  delivery_id: number;
  watch_id: number;
  event_id: number;
  consumer: string;
  wake_consumer: string;
  idempotency_key: string;
  requested_policy: string;
  status: string;
  attempts: number;
  last_error: string | null;
  wake_delivery_id: number | null;
  wake_event_id: string | null;
  wake_store_incarnation_id: string | null;
}

interface DrainReport {
  attempted: number;
  delivered: number;
  duplicates: number;
  skipped: number;
  expired: number;
  retryable_failures: number;
  permanent_failures: number;
  pending_remaining: number;
  results: Array<{
    outbox_id: number;
    delivery_id: number;
    status: string;
    wake_delivery_id: number | null;
    duplicate: boolean | null;
    error: string | null;
  }>;
}

async function createFakeWake(dir: string) {
  const scriptPath = join(dir, "fake-agent-wake");
  const statePath = join(dir, "fake-wake-store.json");
  const modePath = join(dir, "fake-wake-mode.txt");
  const wakeStateDir = join(dir, "separate-wake-state");

  await writeFile(modePath, "ok\n");
  await writeFile(
    scriptPath,
    `#!${process.execPath}
const fs = require("node:fs");
const crypto = require("node:crypto");

const statePath = ${JSON.stringify(statePath)};
const modePath = ${JSON.stringify(modePath)};

const args = process.argv.slice(2);
let stateDir = null;
let profile = "default";
let producer = null;
let asProducer = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--state-dir") stateDir = args[++i];
  else if (args[i] === "--profile") profile = args[++i];
  else if (args[i] === "--as-producer") asProducer = args[++i];
  else if (args[i] === "--producer") producer = args[++i];
}

const chunks = [];
process.stdin.on("data", chunk => chunks.push(chunk));
process.stdin.on("end", () => {
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  const req = JSON.parse(raw);

  const mode = fs.existsSync(modePath) ? fs.readFileSync(modePath, "utf8").trim() : "ok";
  let state = fs.existsSync(statePath)
    ? JSON.parse(fs.readFileSync(statePath, "utf8"))
    : { store_incarnation_id: "wake_inc_test_001", next_id: 1, events: [], attempts: [] };

  const leaked = ["GH_TOKEN", "GITHUB_TOKEN", "AGENT_PR_ALERTS_TOKEN", "WAKE_ENV_SENTINEL"].filter(k => process.env[k] !== undefined);
  state.attempts.push({
    mode,
    idempotency_key: req.idempotency_key,
    consumer_id: req.consumer_id,
    producer,
    as_producer: asProducer,
    env_leaked: leaked,
  });

  function saveState(s) {
    const tmp = statePath + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
    fs.renameSync(tmp, statePath);
  }

  if (mode === "retryable") {
    saveState(state);
    process.stdout.write(JSON.stringify({
      protocol_version: 1,
      ok: false,
      error: { code: "busy", retryable: true, message: "wake store temporarily unavailable" },
    }) + "\\n");
    process.exitCode = 1;
    return;
  }

  if (mode === "version_skew") {
    saveState(state);
    process.stdout.write(JSON.stringify({
      protocol_version: 2,
      ok: false,
      error: { code: "unsupported_protocol_version", retryable: false, message: "v2 only" },
    }) + "\\n");
    process.exitCode = 1;
    return;
  }

  if (mode === "permanent") {
    saveState(state);
    process.stdout.write(JSON.stringify({
      protocol_version: 1,
      ok: false,
      error: { code: "invalid_request", retryable: false, message: "rejected by schema" },
    }) + "\\n");
    process.exitCode = 1;
    return;
  }

  if (req.policy !== "inbox_only") {
    process.stdout.write(JSON.stringify({
      protocol_version: 1,
      ok: false,
      error: { code: "policy_denied", retryable: false, message: "shadow mode requires inbox_only" },
    }) + "\\n");
    process.exitCode = 1;
    return;
  }

  let existing = state.events.find(e => e.idempotency_key === req.idempotency_key);
  let duplicate = false;
  if (existing) {
    duplicate = true;
  } else {
    const delivery_id = state.next_id++;
    existing = {
      delivery_id,
      event_id: "ev_" + String(delivery_id).padStart(4, "0"),
      idempotency_key: req.idempotency_key,
      consumer_id: req.consumer_id,
      policy: req.policy,
      producer,
      as_producer: asProducer,
      profile,
      state_dir: stateDir,
      event: req.event,
    };
    state.events.push(existing);
  }
  saveState(state);

  if (mode === "crash_after_commit") {
    fs.writeFileSync(modePath, "ok\\n");
    process.stderr.write("simulated crash after wake commit before receipt return\\n");
    process.exitCode = 70;
    return;
  }

  const sha = crypto.createHash("sha256").update(JSON.stringify(req.event)).digest("hex");
  process.stdout.write(JSON.stringify({
    protocol_version: 1,
    ok: true,
    store_incarnation_id: state.store_incarnation_id,
    delivery_id: existing.delivery_id,
    event_id: existing.event_id,
    producer_namespace: producer ?? asProducer ?? "agent-pr-alerts",
    requested_policy: req.policy,
    effective_policy: "inbox_only",
    canonical_sha256: sha,
    duplicate,
  }) + "\\n");
});
`,
  );
  await chmod(scriptPath, 0o700);

  return {
    scriptPath,
    wakeStateDir,
    setMode: (mode: string) => writeFile(modePath, `${mode}\n`),
    readState: (): FakeWakeState =>
      existsSync(statePath)
        ? (JSON.parse(readFileSync(statePath, "utf8")) as FakeWakeState)
        : { store_incarnation_id: "", next_id: 1, events: [], attempts: [] },
  };
}

async function waitForWakeEvents(
  f: Awaited<ReturnType<typeof fixture>>,
  wake: Awaited<ReturnType<typeof createFakeWake>>,
  expectedCount: number,
  condition = `${expectedCount} wake event(s)`,
): Promise<FakeWakeEvent[]> {
  try {
    return await eventually(() => wake.readState().events, rows => rows.length === expectedCount, {
      timeout: 12_000,
      condition,
    });
  } catch (error) {
    const outbox = await f.json<OutboxRow[]>("wake", "outbox").catch(e => `outbox error: ${String(e)}`);
    const startupLog = existsSync(join(f.dir, "startup.log"))
      ? readFileSync(join(f.dir, "startup.log"), "utf8").slice(0, 800)
      : "";
    throw new Error(
      `${String(error)}\noutbox: ${JSON.stringify(outbox)}\nattempts: ${JSON.stringify(wake.readState().attempts)}\nstartup.log: ${startupLog}`,
    );
  }
}

test("shadow outbox delivers with recipient parity, excludes scripts, sanitizes env, and keeps Alerts authoritative", timed, async t => {
  const baseAt = recentEpoch();
  const f = await fixture(t, { initialAt: baseAt });
  const wake = await createFakeWake(f.dir);
  const scriptCallback = join(f.dir, "callback.sh");
  await writeFile(scriptCallback, "#!/bin/sh\ncat >/dev/null\n", { mode: 0o700 });

  // Read-only commands on a fresh profile must not create state files.
  const initialStatus = await f.json<{ enabled: boolean; initialized: boolean }>("wake", "status");
  assert.equal(initialStatus.enabled, false);
  assert.equal(initialStatus.initialized, false);
  assert.equal(existsSync(join(f.dir, "watch.sqlite3")), false);

  // Enable shadow export before starting the daemon.
  const enabled = await f.json<{ enabled: boolean; policy_ceiling: string; authority: { authority: string; authority_epoch: number } }>(
    "wake",
    "enable",
    "--binary",
    wake.scriptPath,
    "--state-dir",
    wake.wakeStateDir,
    "--profile",
    "shadow-test",
  );
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.policy_ceiling, "inbox_only");
  assert.equal(enabled.authority.authority, "alerts");
  assert.equal(enabled.authority.authority_epoch, 1);

  const env = { ...f.env, GH_TOKEN: "fixture-secret-token", GITHUB_TOKEN: "fixture-secret-token-2" };
  await exec(cliPath, ["watch", "add", "acme/demo#1", "--consumer", "pi:session-a", "--json"], { env });
  await exec(cliPath, ["watch", "add", "acme/demo#1", "--consumer", "ci-only", "--events", "ci", "--json"], { env });
  await exec(cliPath, ["watch", "add", "acme/demo#1", "--script", scriptCallback, "--json"], { env });

  const ready = await f.waitForStatus(s => s.active_watches === 3 && s.coverage[0]?.last_ok_at === baseAt);

  // Comment arrives: should match pi:session-a and scriptCallback, NOT ci-only;
  // Wake outbox should only enqueue pi:session-a (scripts are excluded).
  f.target(1).timeline = [comment(10, baseAt + 1)];
  let at = ready.coverage[0].next_poll_at;
  await f.time(at);
  await waitForWakeEvents(f, wake, 1, "first shadow comment event");

  // CI failure arrives: should match both pi:session-a and ci-only -> 2 more Wake events (3 total).
  f.target(1).checks = [check(1, "FAILURE", baseAt + 2)];
  at += 60;
  await f.time(at);
  const events = await waitForWakeEvents(f, wake, 3, "three shadow events after CI failure");

  // Repeated poll with no new facts must NOT emit any duplicate events.
  at += 60;
  await f.time(at);
  await f.waitForStatus(s => s.coverage[0]?.last_ok_at === at);
  assert.equal(wake.readState().events.length, 3);

  // Verify strict shadow isolation, inbox_only ceiling, opaque payload, and env sanitization.
  assert.deepEqual(
    events.map(e => e.consumer_id).sort(),
    ["shadow:ci-only", "shadow:pi:session-a", "shadow:pi:session-a"],
  );
  for (const ev of events) {
    assert.equal(ev.policy, "inbox_only");
    assert.equal(ev.profile, "shadow-test");
    assert.equal(ev.state_dir, wake.wakeStateDir);
    assert.equal(ev.producer, "agent-pr-alerts");
    assert.equal(ev.as_producer, null);
    assert.equal("body" in ev.event.details, false);
  }
  for (const attempt of wake.readState().attempts) {
    assert.deepEqual(attempt.env_leaked, []);
  }

  // Alerts inbox must remain unread (Wake publication must NEVER ACK Alerts deliveries).
  assert.equal((await f.inbox("pi:session-a")).length, 2);
  assert.equal((await f.inbox("ci-only")).length, 1);

  const outbox = await f.json<OutboxRow[]>("wake", "outbox");
  assert.equal(outbox.length, 3);
  assert(outbox.every(row => row.status === "delivered" && row.wake_delivery_id !== null));
});

test("crash after Wake commit reconciles idempotently with zero duplicate Wake events", timed, async t => {
  const baseAt = recentEpoch();
  const f = await fixture(t, { initialAt: baseAt });
  const wake = await createFakeWake(f.dir);
  await f.json(
    "wake",
    "enable",
    "--binary",
    wake.scriptPath,
    "--state-dir",
    wake.wakeStateDir,
    "--profile",
    "shadow-crash",
  );
  await wake.setMode("crash_after_commit");

  await f.add(1, "agent-a");
  const ready = await f.waitForStatus(s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === baseAt);
  f.target(1).timeline = [comment(20, baseAt + 1)];
  await f.time(ready.coverage[0].next_poll_at);

  // Wait until crash_after_commit has fired: Wake committed event #1, Alerts recorded a retryable error.
  await waitForWakeEvents(f, wake, 1, "crash_after_commit initial Wake commit");
  const pendingRows = await eventually(
    () => f.json<OutboxRow[]>("wake", "outbox", "--status", "pending"),
    rows => rows.length === 1 && rows[0].attempts >= 1,
  );
  const deliveryId = pendingRows[0].delivery_id;
  const originalKey = pendingRows[0].idempotency_key;

  // Next drain reconciles against Wake: duplicate=true, same Wake delivery_id, still 1 Wake event.
  const drain = await f.json<DrainReport>("wake", "drain");
  assert.equal(drain.delivered, 1);
  assert.equal(drain.duplicates, 1);
  assert.equal(drain.pending_remaining, 0);
  assert.equal(wake.readState().events.length, 1);

  const settled = await f.json<OutboxRow[]>("wake", "outbox", "--status", "delivered");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].idempotency_key, originalKey);
  assert.equal(settled[0].wake_delivery_id, 1);

  // Explicit replay of the same delivery ID must also deduplicate with zero extra events.
  const replay = await f.json<DrainReport>("wake", "drain", "--delivery-id", String(deliveryId));
  assert.equal(replay.delivered, 1);
  assert.equal(replay.duplicates, 1);
  assert.equal(wake.readState().events.length, 1);
});

test("temporary Agent Wake unavailability queues durably and drains once recovered, and rollback is reversible", timed, async t => {
  const baseAt = recentEpoch();
  const f = await fixture(t, { initialAt: baseAt });
  const wake = await createFakeWake(f.dir);
  await wake.setMode("retryable");
  await f.json(
    "wake",
    "enable",
    "--binary",
    wake.scriptPath,
    "--state-dir",
    wake.wakeStateDir,
    "--profile",
    "shadow-outage",
  );

  await f.add(1, "agent-b");
  const ready = await f.waitForStatus(s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === baseAt);
  f.target(1).timeline = [comment(30, baseAt + 1)];
  let at = ready.coverage[0].next_poll_at;
  await f.time(at);

  // Alerts inbox receives the event immediately even while Agent Wake is unavailable.
  const inbox = await eventually(() => f.inbox("agent-b"), rows => rows.length === 1);
  assert.equal(inbox.length, 1);

  // Outbox stays durably pending with recorded error; Wake has 0 events.
  const queued = await eventually(
    () => f.json<OutboxRow[]>("wake", "outbox", "--status", "pending"),
    rows => rows.length === 1 && rows[0].attempts >= 1 && rows[0].last_error !== null,
  );
  assert.equal(wake.readState().events.length, 0);
  assert.equal(queued[0].delivery_id, inbox[0].id);

  // Pause safety: stopping the service blocks wake drain, while wake status/outbox/disable still work without unpausing.
  await f.json("service", "stop");
  await assert.rejects(f.cli("wake", "drain", "--json"), /service was stopped/);
  assert.equal((await f.json<{ counts: { pending: number } }>("wake", "status")).counts.pending, 1);
  await f.json("service", "start");

  // Recover Agent Wake and drain -> pending alert lands in Wake store cleanly.
  await wake.setMode("ok");
  const drained = await f.json<DrainReport>("wake", "drain");
  assert.equal(drained.delivered, 1);
  assert.equal(drained.duplicates, 0);
  assert.equal(drained.pending_remaining, 0);
  assert.equal(wake.readState().events.length, 1);

  // Reversible rollback: disable Wake export; subsequent alerts keep landing in Alerts inbox only.
  const disabled = await f.json<{ enabled: boolean }>("wake", "disable");
  assert.equal(disabled.enabled, false);
  f.target(1).timeline = [comment(30, baseAt + 1), comment(31, baseAt + 2)];
  at += 60;
  await f.time(at);
  await eventually(() => f.inbox("agent-b"), rows => rows.length === 2);
  assert.equal(wake.readState().events.length, 1);
  assert.equal((await f.json<OutboxRow[]>("wake", "outbox")).length, 1);

  // Terminal watch alert still delivers when Wake export is re-enabled.
  await f.json("wake", "enable");
  f.target(1).state = "MERGED";
  f.target(1).mergedAt = iso(baseAt + 10);
  at += 60;
  await f.time(at);
  await waitForWakeEvents(f, wake, 2, "terminal merged event after re-enable");
  assert.equal(wake.readState().events[1].event.kind, "pr_alert.merged");
});

test("daemon stays alive after final terminal watch while pending outbox rows exist and drains automatically in source order", timed, async t => {
  const baseAt = recentEpoch();
  const f = await fixture(t, { initialAt: baseAt });
  const wake = await createFakeWake(f.dir);
  await f.json(
    "wake",
    "enable",
    "--binary",
    "/nonexistent/agent-wake",
    "--state-dir",
    wake.wakeStateDir,
    "--profile",
    "shadow-idle",
  );

  await f.add(1, "agent-idle");
  const ready = await f.waitForStatus(s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === baseAt);

  // First event: comment fails against missing binary and backs off.
  f.target(1).timeline = [comment(40, baseAt + 1)];
  let at = ready.coverage[0].next_poll_at;
  await f.time(at);
  await eventually(
    () => f.json<OutboxRow[]>("wake", "outbox", "--status", "pending"),
    rows => rows.length === 1 && rows[0].attempts >= 1,
  );

  // Second event: terminal MERGED ends the only active watch while both outbox rows stay pending.
  const pr = f.target(1);
  pr.state = "MERGED";
  at += 60;
  pr.mergedAt = iso(at - 1);
  await f.time(at);
  await eventually(() => f.inbox("agent-idle"), rows => rows.length === 2);
  await eventually(
    () => f.json<OutboxRow[]>("wake", "outbox", "--status", "pending"),
    rows => rows.length === 2 && rows.every(r => r.attempts >= 1),
  );

  // Wait past IDLE (4s): daemon MUST remain running with active_watches === 0 while pending outbox rows remain.
  await delay(5_000);
  const alive = await f.status();
  assert.equal(alive.running, true);
  assert.equal(alive.active_watches, 0);

  // Fixing the binary via `wake enable` automatically drains BOTH rows in chronological order without manual `wake drain`.
  await f.json("wake", "enable", "--binary", wake.scriptPath);
  const events = await waitForWakeEvents(f, wake, 2, "automatic drain after terminal watch and binary recovery");
  assert.deepEqual(
    events.map(e => e.event.kind),
    ["pr_alert.comment_created", "pr_alert.merged"],
  );

  // Once pending drops to 0 and active_watches === 0, the daemon idle-exits cleanly.
  await f.waitForStop(false, 15_000);
});

test("version skew remains retryable, --as-producer passes registered profile, and rotate-incarnation updates future keys", timed, async t => {
  const baseAt = recentEpoch();
  const f = await fixture(t, { initialAt: baseAt });
  const wake = await createFakeWake(f.dir);
  await wake.setMode("version_skew");
  await f.json(
    "wake",
    "enable",
    "--binary",
    wake.scriptPath,
    "--state-dir",
    wake.wakeStateDir,
    "--profile",
    "shadow-registered",
    "--as-producer",
    "alerts-shadow-prod",
  );

  await f.add(1, "agent-v");
  const ready = await f.waitForStatus(s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === baseAt);
  f.target(1).timeline = [comment(50, baseAt + 1)];
  let at = ready.coverage[0].next_poll_at;
  await f.time(at);

  // Version skew keeps the row pending (NOT failed_permanent) and passes --as-producer.
  const skewed = await eventually(
    () => f.json<OutboxRow[]>("wake", "outbox", "--status", "pending"),
    rows => rows.length === 1 && rows[0].attempts >= 1 && (rows[0].last_error ?? "").includes("unsupported_protocol_version"),
  );
  assert.equal(wake.readState().attempts[0].as_producer, "alerts-shadow-prod");
  assert.equal(wake.readState().attempts[0].producer, null);
  const firstKey = skewed[0].idempotency_key;

  // Upgrading the Wake binary recovers the pending row cleanly without manual per-row replay.
  await wake.setMode("ok");
  const drained = await f.json<DrainReport>("wake", "drain");
  assert.equal(drained.delivered, 1);
  assert.equal(drained.pending_remaining, 0);
  assert.equal(wake.readState().events[0].as_producer, "alerts-shadow-prod");

  // Rotating store incarnation changes future idempotency keys without altering prior rows.
  const rotated = await f.json<{ previous_store_incarnation: string; store_incarnation: string }>(
    "wake",
    "rotate-incarnation",
  );
  assert.notEqual(rotated.previous_store_incarnation, rotated.store_incarnation);
  assert(firstKey.includes(rotated.previous_store_incarnation));

  f.target(1).timeline = [comment(50, baseAt + 1), comment(51, baseAt + 2)];
  at += 60;
  await f.time(at);
  const events = await waitForWakeEvents(f, wake, 2, "second event after store incarnation rotation");
  assert(events[1].idempotency_key.includes(rotated.store_incarnation));
  assert.equal(events[0].idempotency_key, firstKey);
});

test(
  "real agent-wake binary end-to-end shadow handoff (opt-in via AGENT_WAKE_TEST_BIN)",
  { ...timed, skip: !realWakeBin && process.env.AGENT_WAKE_REQUIRE_REAL_BIN !== "1" },
  async t => {
    assert(realWakeBin, "AGENT_WAKE_TEST_BIN is required when AGENT_WAKE_REQUIRE_REAL_BIN=1");
  const baseAt = recentEpoch();
  const f = await fixture(t, { initialAt: baseAt });
  const wakeDir = join(f.dir, "real-wake-state");
  await f.json(
    "wake",
    "enable",
    "--binary",
    realWakeBin!,
    "--state-dir",
    wakeDir,
    "--profile",
    "shadow-real",
  );

  await f.add(1, "pi:real");
  const ready = await f.waitForStatus(s => s.active_watches === 1 && s.coverage[0]?.last_ok_at === baseAt);
  f.target(1).timeline = [comment(60, baseAt + 1)];
  await f.time(ready.coverage[0].next_poll_at);

  const outbox = await eventually(
    () => f.json<OutboxRow[]>("wake", "outbox"),
    rows => rows.length === 1 && rows[0].status === "delivered",
    15_000,
  );
  assert.equal(outbox[0].wake_delivery_id, 1);

  const { stdout } = await exec(realWakeBin!, [
    "--state-dir",
    wakeDir,
    "--profile",
    "shadow-real",
    "--json",
    "events",
    "list",
    "--consumer",
    "shadow:pi:real",
  ]);
  const list = JSON.parse(stdout) as { deliveries: Array<{ effective_policy: string; acked_at: string | null }> };
  assert.equal(list.deliveries.length, 1);
  assert.equal(list.deliveries[0].effective_policy, "inbox_only");
  assert.equal(list.deliveries[0].acked_at ?? null, null);
  assert.equal((await f.inbox("pi:real")).length, 1);
});
