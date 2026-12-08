import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { command } from "./command.ts";
import { nativeBinary } from "./native-archive.ts";

export type Build = { release: string; generation: number; schema: number };
export type Serving = Build & { instance: string; phase: string };
export type NativeStatus = { running: boolean; pid?: number; installed: Build; serving: Serving | null };
export type SchemaPair = "same-schema" | "next-schema" | { from: number; to: number };
export type UpgradeSize = "smoke" | "reference";

export function unpackNativeArchive(archive: string, dest: string) {
  assert.equal(execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim(), nativeBinary,
    "Expected exactly one native release binary");
  command("tar", ["-xzf", archive, "-C", dest]);
  assert(lstatSync(join(dest, nativeBinary)).isFile(), "Expected a regular executable, not a link");
}

function nativeProfile(installedBinary?: string) {
  const scratch = mkdtempSync("/tmp/apa-native-");
  const install = installedBinary ? dirname(installedBinary) : join(scratch, "bin");
  const profile = join(scratch, "state");
  const database = join(profile, "watch.sqlite3");
  const binary = installedBinary ?? join(install, nativeBinary);
  if (!installedBinary) mkdirSync(install, { mode: 0o700 });

  // No inherited tokens, proxies, gh, or development transport overrides.
  const env = { PATH: install, HOME: scratch, XDG_CONFIG_HOME: scratch, TMPDIR: scratch, AGENT_PR_ALERTS_STATE_DIR: profile };
  const cli = (args: string[], timeout = 12_000) => execFileSync(binary, args, { cwd: scratch, env, encoding: "utf8", timeout });
  const json = <T>(...args: string[]): T => JSON.parse(cli([...args, "--json"]));
  const version = () => cli(["--version"]).trim().replace(/^agent-pr-alerts /, "");
  const status = () => json<NativeStatus>("service", "status");

  async function stop() {
    const end = performance.now() + 12_000;
    while (performance.now() < end) {
      try {
        // Offline status alone does not prove the launch gate is free.
        cli(["service", "stop", "--json"], Math.max(1, Math.ceil(end - performance.now())));
        const remaining = Math.ceil(end - performance.now());
        if (remaining > 0 && !JSON.parse(cli(["service", "status", "--json"], remaining)).running) return;
      } catch {
        // Disposable cleanup only; the actual sample is never retried.
      }
      if (end - performance.now() > 25) await delay(25);
      else break;
    }
    throw new Error(`Could not confirm shutdown; preserved the disposable profile at ${profile}`);
  }

  let attemptedBoot = false;
  return {
    profile, database, status, version, cli, json, stop,
    install(archive: string, replacement = false) {
      assert(!installedBinary, "An existing installation is read-only for the test");
      if (!replacement) unpackNativeArchive(resolve(archive), install);
      else {
        const staged = join(scratch, "staged");
        mkdirSync(staged);
        unpackNativeArchive(resolve(archive), staged);
        renameSync(join(staged, nativeBinary), binary);
      }
    },
    start() {
      attemptedBoot = true;
      const started = performance.now();
      const stdout = cli(["service", "start", "--json"]);
      return { elapsedMs: performance.now() - started, receipt: JSON.parse(stdout) as { running: boolean; pid: number } };
    },
    async dispose() {
      if (attemptedBoot) await stop();
      rmSync(scratch, { recursive: true, force: true });
    },
    reportStartupLog() {
      const log = join(profile, "startup.log");
      if (existsSync(log)) console.error(readFileSync(log, "utf8").slice(-8192));
    },
  };
}

export async function measureNativeStart(binary: string, reopen = false) {
  const f = nativeProfile(binary);
  try {
    if (reopen) {
      f.start();
      await f.stop();
    } else {
      assert(!existsSync(f.profile), "Fresh sample must not have existing state");
    }
    const { elapsedMs, receipt } = f.start();
    const status = f.status();
    assert(receipt.running && status.running && status.serving?.phase === "ready");
    assert.equal(status.pid, receipt.pid);
    assert.equal(status.serving.generation, status.installed.generation);
    assert.equal(status.serving.schema, status.installed.schema);
    assert(!existsSync(join(f.profile, "backups")), "A startup sample must not migrate an existing DB");
    return { elapsedMs, dbBytes: statSync(f.database).size, schema: status.installed.schema };
  } catch (error) {
    f.reportStartupLog();
    throw error;
  } finally {
    await f.dispose();
  }
}

const consumer = "acceptance";

function seed(database: string, size: UpgradeSize) {
  // Fabricate input only in A's schema while the service is stopped.
  const now = Math.trunc(Date.now() / 1000);
  const due = now + 86_400;
  const expires = due + 60;
  const watchCount = size === "smoke" ? 1 : 30;
  const deliveryCount = size === "smoke" ? 2 : 1_000;
  const watches: Array<[number, number, number]> = [];
  const deliveries: Array<[number, number | null]> = [];
  const db = new DatabaseSync(database);
  try {
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    const addTarget = db.prepare("INSERT INTO targets(id,target,generation,poll) VALUES(?,?,1,?)");
    const addWatch = db.prepare(`INSERT INTO watches(id,target_id,consumer,registered,expires,until_rule,groups)
      VALUES(?,?,?,?,?,'"expiry"','["comments"]')`);
    const addEvent = db.prepare("INSERT INTO events(id,target_id,key,observed,fact) VALUES(?,?,?,?,?)");
    const addDelivery = db.prepare("INSERT INTO deliveries(id,watch_id,event_id,consumer,acked) VALUES(?,?,?,?,?)");
    for (let i = 0; i < watchCount; i++) {
      const target = { id: `fixture-${i + 1}`, owner: "fixture", repo: "sample", kind: "issue", number: i + 1 };
      const poll = { state: "open", checks: {}, failures: {}, ci_next_full: due, timeline_checkpoint: now,
        inline_checkpoint: now, next_poll: due, next_sweep: due, last_change: now, last_ok: now };
      addTarget.run(target.id, JSON.stringify(target), JSON.stringify(poll));
      addWatch.run(17 + i, target.id, consumer, now, expires);
      watches.unshift([17 + i, expires, due]);
    }
    for (let i = 0; i < deliveryCount; i++) {
      const target = i % watchCount;
      const key = `comment-${i + 3}`;
      const fact = { key, kind: "comment_created", source_at: now, node_id: null, details: { author: "fixture" } };
      const id = 38 + i * 4;
      const acked = i % 2 === 0 ? now : null;
      addEvent.run(i + 3, `fixture-${target + 1}`, key, now, JSON.stringify(fact));
      addDelivery.run(id, 17 + target, i + 3, consumer, acked);
      deliveries.push([id, acked]);
    }
    const seq = deliveries.at(-1)![0] + 8;
    db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='deliveries'").run(seq);
    db.exec("COMMIT");
    return { watches, deliveries, seq };
  } finally {
    db.close();
  }
}

function verifyLedger(database: string, build: Build, input: ReturnType<typeof seed>, integrity: boolean) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, build.schema);
    assert.equal(db.prepare("SELECT generation FROM service_control").get()?.generation, build.generation);
    assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='deliveries'").get()?.seq, input.seq);
    assert.deepEqual(db.prepare("SELECT id,acked FROM deliveries ORDER BY id").all().map(row => [row.id, row.acked]), input.deliveries);
    if (integrity) {
      assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    }
  } finally {
    db.close();
  }
}

type Watch = { id: number; expires_at: number; next_poll_at: number };
type Delivery = { id: number; acked: boolean };

export async function acceptUpgrade(from: string, to: string, schemas: SchemaPair, size: UpgradeSize = "smoke") {
  const f = nativeProfile();
  const list = () => f.json<Watch[]>("watch", "list", "--consumer", consumer);
  const inbox = (...args: string[]) => f.json<Delivery[]>("events", "inbox", "--consumer", consumer, "--limit", "100", ...args);
  try {
    f.install(from);
    const fromVersion = f.version();
    const fromSchema = f.status().installed.schema;
    assert(Number.isSafeInteger(fromSchema) && fromSchema >= 2, "Expected a managed source schema");
    if (typeof schemas === "object") assert.equal(fromSchema, schemas.from);
    const toSchema = typeof schemas === "object" ? schemas.to : fromSchema + Number(schemas === "next-schema");
    f.start();
    await f.stop();
    const input = seed(f.database, size);
    const dbBytes = statSync(f.database).size;
    f.start();
    const before = f.status().serving;
    assert(before?.phase === "ready");
    assert.equal(before.schema, fromSchema);
    assert.equal(before.release, fromVersion);
    const watches = list();
    assert.deepEqual(watches.map(w => [w.id, w.expires_at, w.next_poll_at]), input.watches);
    const history = inbox("--history");
    assert.deepEqual(history.map(row => [row.id, row.acked]), input.deliveries.slice(0, 100).map(([id, acked]) => [id, acked !== null]));
    const pending = inbox();
    const unread = input.deliveries.filter(([, acked]) => acked === null);
    assert.deepEqual(pending.map(row => row.id), unread.slice(0, 100).map(([id]) => id));

    f.install(to, true);
    const toVersion = f.version();
    assert.notEqual(toVersion, fromVersion);
    const installedB = f.status();
    assert.equal(installedB.installed.release, toVersion);
    assert.equal(installedB.installed.schema, toSchema);
    assert.deepEqual(installedB.serving, before, "Installing and inspecting B must leave A running");

    const started = performance.now();
    const stdout = f.cli(["watch", "list", "--consumer", consumer, "--json"]);
    const elapsedMs = performance.now() - started;
    assert.deepEqual(JSON.parse(stdout), watches, "The first stateful command must wait for the actual handoff");
    const after = f.status().serving;
    assert(after?.phase === "ready");
    assert.equal(after.release, toVersion);
    assert.equal(after.schema, toSchema);
    assert.equal(after.generation, installedB.installed.generation);
    assert(after.generation > before.generation);
    assert.notEqual(after.instance, before.instance);
    assert.deepEqual(inbox(), pending);
    assert.deepEqual(inbox("--history"), history);
    const snapshot = JSON.parse(f.cli(["events", "snapshot", "--consumer", consumer, "--after", "38"]));
    assert.deepEqual(snapshot, { unread: unread.length, active_watches: watches.length,
      cursor: unread.at(-1)![0], new_unread: unread.length, paused: false });
    verifyLedger(f.database, after, input, false);
    const backups = join(f.profile, "backups");
    if (before.schema === after.schema) {
      assert(!existsSync(backups), "A binary-only swap must not create a schema backup");
    } else {
      const entries = readdirSync(backups);
      assert.equal(entries.length, 1, "Expected exactly one standalone migration backup");
      assert(entries[0].endsWith(".sqlite3"));
      verifyLedger(join(backups, entries[0]), before, input, true);
    }
    assert.deepEqual(f.json("events", "ack", "42", "--consumer", consumer), { acked: [42] });
    assert.deepEqual(inbox().map(row => row.id), unread.slice(1, 101).map(([id]) => id));
    return { elapsedMs, fromVersion, toVersion, fromSchema, toSchema, dbBytes };
  } catch (error) {
    f.reportStartupLog();
    throw error;
  } finally {
    await f.dispose();
  }
}
