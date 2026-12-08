#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Install two trusted native archives and verify the managed handoff"
//[MISE] depends=["setup"]

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { command } from "../../../scripts/command.ts";
import { nativeBinary, nativePlatform } from "../../../scripts/native-archive.ts";

const [from, to, schemaArg, toSchemaArg, ...extra] = process.argv.slice(2);
const relative = toSchemaArg === undefined && (schemaArg === "same-schema" || schemaArg === "next-schema");
const [exactFrom, exactTo] = [Number(schemaArg), Number(toSchemaArg)];
assert(from && to && !extra.length && (relative ||
  (Number.isSafeInteger(exactFrom) && exactFrom >= 2 && Number.isSafeInteger(exactTo) && exactTo >= exactFrom)),
  "Usage: mise run release:accept-upgrade <from.tar.gz> <to.tar.gz> (same-schema | next-schema | <from-schema> <to-schema>)");
const platform = nativePlatform();
const scratch = mkdtempSync("/tmp/apa-native-");
const install = join(scratch, "bin");
const profile = join(scratch, "state");
const database = join(profile, "watch.sqlite3");
const binary = join(install, nativeBinary);
const consumer = "acceptance";
mkdirSync(install, { mode: 0o700 });

// No inherited tokens, proxies, GitHub CLI, or development transport overrides.
const env = { PATH: install, HOME: scratch, XDG_CONFIG_HOME: scratch, TMPDIR: scratch, AGENT_PR_ALERTS_STATE_DIR: profile };
const cli = (...args: string[]) => execFileSync(binary, args, { cwd: scratch, env, encoding: "utf8", timeout: 12_000 });
const json = <T>(...args: string[]): T => JSON.parse(cli(...args, "--json"));
const version = () => cli("--version").trim().replace(/^agent-pr-alerts /, "");

type Build = { release: string; generation: number; schema: number };
type Serving = Build & { instance: string; phase: string };
type Status = { running: boolean; installed: Build; serving: Serving | null };
const status = () => json<Status>("service", "status");
const list = () => json<{ id: number; expires_at: number; next_poll_at: number }[]>("watch", "list", "--consumer", consumer);
const inbox = (...args: string[]) => json<{ id: number; acked: boolean }[]>("events", "inbox", "--consumer", consumer, ...args);
const snapshot = () => JSON.parse(cli("events", "snapshot", "--consumer", consumer, "--after", "38"));

function unpack(archive: string, dest: string) {
  assert.equal(execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim(), nativeBinary,
    "Expected exactly one native release binary");
  command("tar", ["-xzf", archive, "-C", dest]);
  assert(lstatSync(join(dest, nativeBinary)).isFile(), "Expected a regular executable, not a link");
}

async function stop() {
  const deadline = performance.now() + 12_000;
  do {
    try {
      // Stop waits out any elected launch. An offline status alone doesn't
      // establish that a detached child isn't still preparing to serve.
      json("service", "stop");
      while (performance.now() < deadline) {
        if (!status().running) return;
        await delay(25);
      }
    } catch {
      await delay(50);
    }
  } while (performance.now() < deadline);
  throw new Error(`Could not confirm shutdown; preserved the disposable profile at ${profile}`);
}

function seed() {
  // Fabricate input only, using the schema initialized by A. No state writes
  // after A starts the handoff; everything observable below uses the CLI.
  const now = Math.trunc(Date.now() / 1000);
  const due = now + 86_400;
  const expires = due + 60;
  const target = { id: "fixture-1", owner: "fixture", repo: "sample", kind: "issue", number: 1 };
  const poll = {
    state: "open", checks: {}, failures: {}, ci_next_full: due, timeline_checkpoint: now,
    inline_checkpoint: now, next_poll: due, next_sweep: due, last_change: now, last_ok: now,
  };
  const db = new DatabaseSync(database);
  try {
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    db.prepare("INSERT INTO targets(id,target,generation,poll) VALUES(?,?,1,?)")
      .run(target.id, JSON.stringify(target), JSON.stringify(poll));
    db.prepare(`INSERT INTO watches(id,target_id,consumer,registered,expires,until_rule,groups)
      VALUES(17,?,?,?,?,'"expiry"','["comments"]')`).run(target.id, consumer, now, expires);
    for (const [event, id, acked] of [[3, 38, now], [4, 42, null]] as const) {
      const key = `comment-${event}`;
      const fact = { key, kind: "comment_created", source_at: now, node_id: null, details: { author: "fixture" } };
      db.prepare("INSERT INTO events(id,target_id,key,observed,fact) VALUES(?,?,?,?,?)")
        .run(event, target.id, key, now, JSON.stringify(fact));
      db.prepare("INSERT INTO deliveries(id,watch_id,event_id,consumer,acked) VALUES(?,17,?,?,?)")
        .run(id, event, consumer, acked);
    }
    db.exec("UPDATE sqlite_sequence SET seq=50 WHERE name='deliveries'; COMMIT");
  } finally {
    db.close();
  }
  return { due, expires, now };
}

function verifyRecovery(before: Serving, toSchema: number, now: number) {
  const backups = join(profile, "backups");
  if (before.schema === toSchema) {
    assert(!existsSync(backups), "A binary-only swap must not create a schema backup");
    return;
  }
  const entries = readdirSync(backups);
  assert.equal(entries.length, 1, "Expected exactly one standalone migration backup");
  assert(entries[0].endsWith(".sqlite3"));
  const db = new DatabaseSync(join(backups, entries[0]), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, before.schema);
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.prepare("SELECT generation FROM service_control").get()?.generation, before.generation);
    assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='deliveries'").get()?.seq, 50);
    assert.deepEqual(db.prepare("SELECT id,acked FROM deliveries ORDER BY id").all().map(row => [row.id, row.acked]),
      [[38, now], [42, null]]);
  } finally {
    db.close();
  }
}

let installed = false;
try {
  unpack(resolve(from), install);
  installed = true;
  const fromVersion = version();
  const fromSchema = status().installed.schema;
  assert(Number.isSafeInteger(fromSchema) && fromSchema >= 2, "Expected a managed source schema");
  if (!relative) assert.equal(fromSchema, exactFrom);
  const toSchema = relative ? fromSchema + (schemaArg === "next-schema" ? 1 : 0) : exactTo;
  json("service", "start");
  await stop();
  const { due, expires, now } = seed();
  json("service", "start");
  const before = status().serving;
  assert(before && before.phase === "ready");
  assert.equal(before.schema, fromSchema);
  assert.equal(before.release, fromVersion);
  const watches = list();
  assert.deepEqual(watches.map(w => [w.id, w.expires_at, w.next_poll_at]), [[17, expires, due]]);
  const history = inbox("--history");
  assert.deepEqual(history.map(row => [row.id, row.acked]), [[38, true], [42, false]]);
  const pending = inbox();
  assert.deepEqual(pending.map(row => row.id), [42]);

  // Install B over A at the same path without stopping the running A.
  const staged = join(scratch, "staged");
  mkdirSync(staged);
  unpack(resolve(to), staged);
  renameSync(join(staged, nativeBinary), binary);
  const toVersion = version();
  assert.notEqual(toVersion, fromVersion);
  const installedB = status();
  assert.equal(installedB.installed.release, toVersion);
  assert.equal(installedB.installed.schema, toSchema);
  assert.deepEqual(installedB.serving, before, "Installing and inspecting B must leave A running");

  const started = performance.now();
  assert.deepEqual(list(), watches, "The first stateful command on B must wait for the handoff");
  const elapsed = performance.now() - started;
  const after = status().serving;
  assert(after && after.phase === "ready");
  assert.equal(after.release, toVersion);
  assert.equal(after.schema, toSchema);
  assert.equal(after.generation, installedB.installed.generation);
  assert(after.generation > before.generation);
  assert.notEqual(after.instance, before.instance);
  assert.deepEqual(inbox(), pending);
  assert.deepEqual(inbox("--history"), history);
  assert.deepEqual(snapshot(), { unread: 1, active_watches: 1, cursor: 42, new_unread: 1, paused: false });
  verifyRecovery(before, toSchema, now);
  assert.deepEqual(json("events", "ack", "42", "--consumer", consumer), { acked: [42] });
  assert.deepEqual(inbox(), []);
  console.log(`${platform}: ${fromVersion} → ${toVersion}, schema ${fromSchema} → ${toSchema}: verified handoff + watch list ${elapsed.toFixed(1)} ms`);
} catch (error) {
  const log = join(profile, "startup.log");
  if (existsSync(log)) console.error(readFileSync(log, "utf8").slice(-8192));
  throw error;
} finally {
  if (installed) await stop();
  rmSync(scratch, { recursive: true, force: true });
}
