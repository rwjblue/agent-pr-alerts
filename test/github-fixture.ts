import assert from "node:assert/strict";
import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const cliPath = process.env.AGENT_PR_ALERTS_TEST_BIN ?? resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug", "agent-pr-alerts");
export const epoch = 1_800_000_000;

const activeFixtureCleanups = new Set<() => void>();
let signalHandlersInstalled = false;

function runEmergencyFixtureCleanup() {
  for (const cleanup of [...activeFixtureCleanups]) {
    activeFixtureCleanups.delete(cleanup);
    try { cleanup(); } catch { /* Best-effort teardown during interruption. */ }
  }
}

function installSignalCleanupHandlers() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      runEmergencyFixtureCleanup();
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  }
  process.on("exit", () => {
    runEmergencyFixtureCleanup();
  });
}

export function registerActiveDaemonCleanup(cleanupSync: () => void): () => void {
  installSignalCleanupHandlers();
  activeFixtureCleanups.add(cleanupSync);
  return () => { activeFixtureCleanups.delete(cleanupSync); };
}

export function forceKillPid(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL") {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
  try { process.kill(pid, signal); } catch { /* Already exited. */ }
}

function killChildOrGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (child.pid && child.pid > 0) {
    try { process.kill(-child.pid, signal); return; } catch { /* Not a process group leader; fall back to child.kill. */ }
  }
  try { child.kill(signal); } catch { /* Already exited. */ }
}

const syncSleepBuf = new Int32Array(new SharedArrayBuffer(4));

function waitPidExitSync(pid: number | undefined, timeoutMs: number): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return true;
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") return true;
    }
    Atomics.wait(syncSleepBuf, 0, 0, 5);
  }
  return false;
}

export function stopDaemonSync(binary: string, env: NodeJS.ProcessEnv, fallbackPid?: number) {
  let observedPid = fallbackPid;
  try {
    const out = execFileSync(binary, ["doctor", "--json"], { env, timeout: 1_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const row = JSON.parse(out) as { running?: boolean; pid?: number };
    if (row.running && typeof row.pid === "number") observedPid = row.pid;
    if (!row.running) return;
  } catch { /* Proceed to stop/kill fallback. */ }
  try {
    execFileSync(binary, ["service", "stop", "--json"], { env, timeout: 1_500, stdio: "ignore" });
    if (waitPidExitSync(observedPid, 1_000)) return;
  } catch { /* Fall through to direct kill if graceful stop failed or timed out. */ }
  forceKillPid(observedPid, "SIGKILL");
  waitPidExitSync(observedPid, 500);
}
export const iso = (at: number) => new Date(at * 1_000).toISOString();
type Node = Record<string, unknown>;
type ReactionNode = { id: string; content: string; createdAt: string; user: { login: string } | null };
type Target = {
  number: number; kind: "PullRequest" | "Issue"; id: string; state: string; head: string;
  timeline: Node[]; checks: Node[]; reviews: Node[]; inline: Node[]; closedAt?: string; mergedAt?: string;
  mergeSha?: string; testMergeSha?: string; baseTip?: string; headRepo?: string;
  mergeable?: string | null;
  reactions: ReactionNode[];
  commentReactions: Map<string, ReactionNode[]>;
};
type Commit = { sha: string; checks: Node[] | null };

type Wait = { timeout?: number; condition: string };

export async function eventually<T>(check: (remaining: number) => Promise<T> | T, ok: (data: T) => boolean,
  wait: number | (Wait & { retryOn?: (error: unknown) => boolean }) = 9_000) {
  const { timeout = 9_000, condition, retryOn } = typeof wait === "number" ? { timeout: wait, condition: "fixture" } : wait;
  const end = performance.now() + timeout;
  let last: T | undefined;
  let lastRetry: unknown;
  while (end > performance.now()) {
    let observed: { value: T } | undefined;
    try {
      observed = { value: await check(Math.max(1, Math.ceil(end - performance.now()))) };
    } catch (error) {
      // A subprocess can use up the remaining wait budget. Report the wait
      // timeout with the last successful probe, not the subprocess's SIGTERM.
      if (performance.now() >= end && error instanceof Error && "timedOut" in error && error.timedOut === true) break;
      if (!retryOn?.(error)) throw error;
      lastRetry = error;
    }
    if (observed) {
      last = observed.value;
      if (ok(last)) return last;
    }
    // Don't start another probe in the last sliver of the budget.
    const remaining = end - performance.now();
    if (remaining <= 40) break;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${condition}; last value: ${String(JSON.stringify(last)).slice(0, 1600)}` +
    (lastRetry ? `; last retry: ${String(lastRetry).slice(0, 800)}` : ""));
}

export function waitForDoctor<T>(probe: (remaining: number) => Promise<T>, ok: (row: T) => boolean, wait: Wait) {
  return eventually(probe, ok, { ...wait, retryOn: error =>
    error instanceof Error && "stderr" in error && typeof error.stderr === "string" &&
    error.stderr.trim() === "agent-pr-alerts: service status unavailable: deadline has elapsed" });
}

function connection<T>(nodes: T[], start: number, length: number) {
  const end = start + length;
  return { nodes: nodes.slice(start, end), totalCount: nodes.length,
    pageInfo: { hasNextPage: end < nodes.length, endCursor: String(end) } };
}
function contexts(target: { checks: Node[] }, after = 0, size = 25) {
  const counts = (type: string, which: string) => Object.entries(target.checks.reduce<Record<string, number>>((result, node) => {
    if (node.__typename === type) {
      const value = String(node[which]);
      result[value] = (result[value] ?? 0) + 1;
    }
    return result;
  }, {})).sort().map(([state, count]) => ({ state, count }));
  return { ...connection(target.checks, after, size), checkRunCountsByState: counts("CheckRun", "status"),
    statusContextCountsByState: counts("StatusContext", "state") };
}

const REACTION_CONTENTS = ["THUMBS_UP", "THUMBS_DOWN", "LAUGH", "HOORAY", "CONFUSED", "HEART", "ROCKET", "EYES"] as const;
function reactionGroups(reactions: ReactionNode[]) {
  const counts = new Map<string, number>();
  for (const item of reactions) counts.set(item.content, (counts.get(item.content) ?? 0) + 1);
  return REACTION_CONTENTS.map(content => ({ content, reactors: { totalCount: counts.get(content) ?? 0 } }));
}

export function reaction(id: string, content: string, at: number, login = "octocat"): ReactionNode {
  return { id, content, createdAt: iso(at), user: { login } };
}
export function comment(n: number, at: number) {
  return { __typename: "IssueComment", id: `comment-${n}`, createdAt: iso(at),
    url: `https://github.com/acme/demo/issues/${n}#issuecomment-1`, author: { login: "octocat" } };
}
export function check(n: number, verdict: string, at: number) {
  return { __typename: "CheckRun", id: `check-${n}`, name: `job-${n}`, status: "COMPLETED", conclusion: verdict,
    completedAt: iso(at), detailsUrl: `https://github.com/acme/demo/actions/runs/${n}`, checkSuite: { app: { slug: "actions" } } };
}
export function pendingCheck(n: number, at: number) {
  return { __typename: "CheckRun", id: `check-${n}`, name: `job-${n}`, status: "IN_PROGRESS", conclusion: null,
    startedAt: iso(at), completedAt: null, detailsUrl: `https://github.com/acme/demo/actions/runs/${n}`, checkSuite: { app: { slug: "actions" } } };
}
export function legacy(n: number, state: string, at: number) {
  return { __typename: "StatusContext", id: `status-${n}`, context: `legacy-${n}`, state, createdAt: iso(at) };
}

type Build = { release: string; generation: number; schema: number; rpc: number[] };
export type Hello = Build & { instance: string; phase: string; pause_epoch: number };
export type ServiceStatus = { running: boolean; installed: Build; serving: Hello | null; pid?: number };
type ReadyOptions = { generation?: number; instance?: string; previousInstance?: string; child?: ChildProcess; env?: NodeJS.ProcessEnv; timeout?: number };

interface Status {
  pid?: number;
  running: boolean;
  active_watches: number;
  targets: number;
  explicitly_stopped?: boolean;
  rate: { graphql: { requests_since_start: number; spent_last_hour: number }; rest: { requests_since_start: number; spent_last_hour: number }; paused_until: number | null } | null;
  coverage: Array<{ target: string; last_ok_at: number | null; next_poll_at: number; ci_paging: boolean; ci_error: string | null; base_error: string | null; hydrate_error: string | null; failing_checks?: string[] }>;
}
export interface Delivery {
  version: number; id: number; event_id: number; watch_id: number; consumer: string; kind: string; target_url: string;
  source_at: number | null; observed_at: number; details: Record<string, unknown>; acked: boolean;
}

type FixtureContext = { after(fn: () => void | Promise<void>): void; diagnostic(message: string): void };
type FixtureOptions = { binary?: string; baseEnv?: NodeJS.ProcessEnv; initialAt?: number };

export async function fixture(t: FixtureContext, { binary = cliPath, baseEnv = process.env, initialAt = epoch }: FixtureOptions = {}) {
  const dir = await mkdtemp("/tmp/apa-fixture-");
  const clock = join(dir, "clock");
  const targets = new Map<number, Target>();
  const repositories = new Map<string, Map<string, Commit>>();
  const badCommitPage = new Set<string>();
  const heldResolves = new Map<number, Promise<void>>();
  const requestLog: Array<{ query: string; at: number; ids: string[] }> = [];
  const hidden = new Set<string>();
  const badTimeline = new Set<string>();
  const badMergeability = new Set<string>();
  const badCheckPage = new Set<string>();
  const badReview = new Set<string>();
  let at = initialAt;
  let actor = "fixture-viewer";
  let unavailable = false;
  let throttle = false;
  let restNotModified = 0;
  const beforeStop: Array<() => void | Promise<void>> = [];
  const beforeStopSync: Array<() => void> = [];
  const children: Array<() => Promise<void>> = [];
  const trackedChildren = new Set<ChildProcess>();
  let lastObservedPid: number | undefined;
  const server = createServer((request, response) => {
    void handle(request, response).catch(err => {
      t.diagnostic(String(err));
      response.writeHead(500).end(JSON.stringify({ message: "fixture failed" }));
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const env = { ...baseEnv, AGENT_PR_ALERTS_STATE_DIR: dir, AGENT_PR_ALERTS_TEST_API: `http://127.0.0.1:${address.port}`,
    AGENT_PR_ALERTS_TEST_CLOCK: clock, AGENT_PR_ALERTS_BIN: binary, NO_PROXY: "127.0.0.1" };
  await writeFile(clock, String(at));

  const run = async (args: string[], budget = 25_000, overrides: NodeJS.ProcessEnv = env) => (await exec(binary, args, { env: overrides, timeout: budget })).stdout;
  const invoke = async (args: string[], budget = 9_000) => {
    const deadline = performance.now() + budget;
    for (;;) {
      try {
        return await run(args, Math.max(1, Math.ceil(deadline - performance.now())));
      } catch (error) {
        // Retry only a readiness failure that proves no application request
        // was sent. Receipt and application errors still fail immediately.
        if (deadline - performance.now() <= 40 ||
          !/service is still updating(?: or starting)?; request was not sent: deadline has elapsed/.test(String(error))) throw error;
        await delay(40);
        if (performance.now() >= deadline) throw error;
      }
    }
  };
  const cli = (...args: string[]) => invoke(args);
  const jsonProbe = <T>(...args: string[]) => async (budget?: number) => JSON.parse(await invoke([...args, "--json"], budget)) as T;
  const json = <T>(...args: string[]) => jsonProbe<T>(...args)();
  const inboxProbe = (consumer: string, ...args: string[]) => jsonProbe<Delivery[]>("events", "inbox", "--consumer", consumer, "--limit", "100", ...args);
  const status = async (budget = 1_500) => JSON.parse(await run(["doctor", "--json"], budget)) as Status;
  const waitForStatus = (ok: (row: Status) => boolean, condition = "daemon status") =>
    waitForDoctor(status, row => Array.isArray(row.coverage) && ok(row), { condition });
  const serviceStatus = async (budget = 1_500, overrides: NodeJS.ProcessEnv = env) => {
    const row = JSON.parse(await run(["service", "status", "--json"], budget, overrides)) as ServiceStatus;
    assert(typeof row.running === "boolean" && Number.isSafeInteger(row.installed?.generation) && Array.isArray(row.installed.rpc), "Invalid installed service status");
    assert(row.serving === null || (Number.isSafeInteger(row.serving?.generation) && typeof row.serving.instance === "string" &&
      typeof row.serving.phase === "string" && Array.isArray(row.serving.rpc)), "Invalid serving service status");
    return row;
  };
  const startupLog = async () => (await readFile(join(dir, "startup.log"), "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    return String(error);
  })).slice(-4096);

  async function waitForDaemonReady({ generation, instance, previousInstance, child, env: overrides = env, timeout }: ReadyOptions = {}) {
    const expected = [generation ?? "installed generation", instance, previousInstance && `replacing ${previousInstance}`, child && `pid ${child.pid}`].filter(Boolean);
    const condition = `daemon ready (${expected.join(", ")})`;
    const checkChild = () => {
      if (child && (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)) {
        throw new Error(`Foreground daemon exited before readiness (code ${child.exitCode}, signal ${child.signalCode})`);
      }
    };
    let last: ServiceStatus | undefined;
    try {
      const row = await eventually(async remaining => {
        checkChild();
        last = await serviceStatus(remaining, overrides);
        checkChild();
        return last;
      }, ({ running, installed, serving, pid }) => running && serving?.phase === "ready" &&
        serving.generation === (generation ?? installed.generation) && (!instance || serving.instance === instance) &&
        serving.instance !== previousInstance &&
        installed.rpc.some(version => serving.rpc.includes(version)) && (!child || pid === child.pid), { condition, timeout });
      assert(row.serving);
      return { ...row, serving: row.serving };
    } catch (error) {
      throw new Error(`Waiting for ${condition}: ${error}\nLast status: ${JSON.stringify(last)}\nStartup log: ${await startupLog()}`, { cause: error });
    }
  }

  async function waitForPoll(target: string, clockTime = at) {
    const matches = (row: Status) => row.coverage?.find(coverage => coverage.target === target && coverage.last_ok_at === clockTime);
    const row = await eventually(status, row => matches(row) !== undefined, { condition: `poll of ${target} at ${clockTime}` });
    return matches(row)!;
  }

  const stoppingStatus = async (remaining: number) => {
    try { return await status(remaining); }
    catch (error) {
      // Older fixture binaries can disconnect during the status RPC.
      if (!String(error).includes("service disconnected before returning a result")) throw error;
    }
  };
  const waitForStop = (explicit = false, timeout = 9_000) => eventually(stoppingStatus,
    row => !!row && !row.running && (!explicit || row.explicitly_stopped === true), { condition: explicit ? "explicit daemon stop" : "daemon offline", timeout });

  async function startupGate() {
    const gate = join(dir, "startup-gate");
    await mkdir(gate);
    const release = () => writeFile(join(gate, "release"), "");
    beforeStop.push(release);
    beforeStopSync.push(() => { try { writeFileSync(join(gate, "release"), ""); } catch { /* Best-effort gate release. */ } });
    return {
      env: { AGENT_PR_ALERTS_TEST_STARTUP_GATE: gate }, release,
      entered: () => eventually(() => readFile(join(gate, "entered"), "utf8").catch(error => {
        if (error.code === "ENOENT") return "";
        throw error;
      }), Boolean, { condition: "replacement startup gate", timeout: 5_000 }),
    };
  }

  function trackChild<T extends ChildProcess>(child: T) {
    let closed = false;
    trackedChildren.add(child);
    child.on("error", error => t.diagnostic(String(error)));
    child.once("close", () => { closed = true; trackedChildren.delete(child); });
    children.push(async () => {
      if (closed) return;
      killChildOrGroup(child, "SIGTERM");
      try {
        await eventually(() => closed, Boolean, { condition: `child ${child.pid} to close`, timeout: 1_500 });
      } catch {
        killChildOrGroup(child, "SIGKILL");
        await eventually(() => closed, Boolean, { condition: `child ${child.pid} to be reaped`, timeout: 1_500 });
      }
    });
    return child;
  }

  const unregisterCleanup = registerActiveDaemonCleanup(() => {
    for (const release of beforeStopSync) release();
    for (const child of trackedChildren) killChildOrGroup(child, "SIGKILL");
    stopDaemonSync(binary, env, lastObservedPid);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Best-effort temp cleanup. */ }
    try { server.closeAllConnections(); server.close(); } catch { /* Best-effort server close. */ }
  });

  t.after(async () => {
    try {
      for (const release of beforeStop) await release();
      const reaped = await Promise.allSettled(children.map(stop => stop()));
      // `service stop` checks the launch gate when offline. A bare status probe
      // can see a gap while a detached replacement still owns that gate.
      let stopAcknowledged = false;
      await eventually(async remaining => {
        const end = performance.now() + remaining;
        const row = await stoppingStatus(remaining);
        if (row?.running && typeof row.pid === "number") lastObservedPid = row.pid;
        const left = Math.ceil(end - performance.now());
        if (!row || left <= 0 || (row.running && stopAcknowledged)) return false;
        try {
          const reply = JSON.parse(await run(["service", "stop", "--json"], left));
          assert(typeof reply.stopped === "boolean", "Invalid service stop response");
          stopAcknowledged = reply.stopped;
          return !row.running && !reply.stopped;
        } catch (error) {
          if (!String(error).includes("service is still updating or starting; request was not sent")) throw error;
          return false;
        }
      }, Boolean, { condition: "daemon and its launcher to stop", timeout: 12_000 });
      for (const result of reaped) if (result.status === "rejected") throw result.reason;
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      for (const child of trackedChildren) killChildOrGroup(child, "SIGKILL");
      stopDaemonSync(binary, env, lastObservedPid);
      throw new Error(`Fixture cleanup did not confirm shutdown; preserved ${dir}\nStartup log: ${await startupLog()}`, { cause: error });
    } finally {
      unregisterCleanup();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });

  function target(number: number): Target {
    if (!targets.has(number)) targets.set(number, {
      number, kind: number % 2 === 1 ? "PullRequest" : "Issue", id: `target-${number}`,
      state: "OPEN", head: `head-${number}`, timeline: [], checks: [], reviews: [], inline: [],
      reactions: [], commentReactions: new Map(),
    });
    return targets.get(number)!;
  }

  function commit(sha: string, repo = "acme/demo"): Commit {
    if (!repositories.has(repo)) repositories.set(repo, new Map());
    const objects = repositories.get(repo)!;
    if (!objects.has(sha)) objects.set(sha, { sha, checks: null });
    return objects.get(sha)!;
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    assert.equal(request.headers.authorization, "Bearer fixture-token");
    const send = (value: object, status = 200, headers: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": "application/json", "x-ratelimit-remaining": "4900",
        "x-ratelimit-reset": String(at + 3_600), ...headers });
      response.end(status === 304 ? undefined : JSON.stringify(value));
    };
    const url = new URL(request.url!, "http://127.0.0.1");
    if (url.pathname !== "/graphql") {
      const match = /^\/repos\/acme\/demo\/pulls\/(\d+)\/(reviews|comments)$/.exec(url.pathname);
      assert(match, `Invalid REST fixture URL: ${url}`);
      const item = target(Number(match[1]));
      requestLog.push({ query: match[2], at, ids: [item.id] });
      const page = Number(url.searchParams.get("page") ?? 1);
      const data = match[2] === "reviews" ? item.reviews : item.inline
        .filter(row => Date.parse(String(row.updated_at)) >= Date.parse(url.searchParams.get("since")!));
      const entries = data.slice((page - 1) * 100, page * 100);
      const tag = `"${createHash("sha256").update(JSON.stringify(entries)).digest("hex")}"`;
      if (request.headers["if-none-match"] === tag) { restNotModified++; return send({}, 304, { etag: tag }); }
      const more = page * 100 < data.length;
      return send(entries, 200, { etag: tag, ...(more ? { link: '<http://127.0.0.1>; rel="next"' } : {}) });
    }

    const chunks = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { query, variables: v } = JSON.parse(Buffer.concat(chunks).toString()) as { query: string; variables: Record<string, unknown> };
    const name = /\bquery\s+(\w+)/.exec(query)?.[1];
    assert(name, query);
    const ids = (v.ids ?? Object.keys(v).filter(key => /^[ir]\d+$/.test(key)).map(key => v[key])) as string[];
    requestLog.push({ query: name, at, ids });
    const data = (value: object, errors?: object[]) => send({ data: { ...value, rateLimit: { cost: 1 } }, errors });
    const nums = (id: string) => target(Number(id.split("-").at(-1)));
    const allReviews = () => [...targets.values()].flatMap(item => item.reviews);
    const allInline = () => [...targets.values()].flatMap(item => item.inline);
    switch (name) {
      case "Identity": return unavailable ? send({ message: "Bad credentials" }, 401) : data({ viewer: { id: actor } });
      case "Resolve": {
        const item = target(Number(v.number));
        await heldResolves.get(item.number);
        const repository = { name: "demo", owner: { login: "acme" } };
        return data({ repository: { issueOrPullRequest: { __typename: item.kind, id: item.id, number: item.number, repository,
          ...(v.merge === true && item.kind === "PullRequest" && {
            state: item.state, baseRepository: repository, baseRefOid: item.baseTip, headRefOid: item.head,
            potentialMergeCommit: item.testMergeSha ? { oid: item.testMergeSha } : null,
            headRepository: item.headRepo, mergeCommit: item.mergeSha ? { oid: item.mergeSha } : null,
          }),
        } } });
      }
      case "ResolveCommit": {
        assert.match(query, /object\(oid:\$sha\)/);
        const path = `${v.owner}/${v.repo}`.toLowerCase();
        const [login, name] = path.split("/");
        const objects = repositories.get(path);
        const commit = objects?.get(String(v.sha));
        return data({ repository: objects ? { id: `repo:${path}`, owner: { login }, name, object: commit ? { oid: commit.sha } : null } : null });
      }
      case "CommitChecks": {
        const errors: object[] = [];
        const aliases = ids.map((id, i) => {
          assert(query.includes(`a${i}: node(id:$r${i})`) && query.includes(`object(oid:$s${i})`), query);
          const key = `a${i}`;
          const repo = id.slice("repo:".length);
          const commit = repositories.get(repo)?.get(String(v[`s${i}`]));
          const oid = commit?.sha;
          const cursor = v[`c${i}`];
          const deep = cursor != null;
          assert.equal(v.size, deep ? 100 : 25);
          if (hidden.has(id) || (deep && badCommitPage.has(repo))) {
            errors.push({ path: [key, "object", "statusCheckRollup"], message: "commit checks inaccessible" });
            return [key, { id, object: { id: `git:${id}:${oid}`, oid, statusCheckRollup: null } }];
          }
          const statusCheckRollup = commit?.checks
            ? { contexts: contexts({ checks: commit.checks }, Number(cursor ?? 0), Number(v.size)) } : null;
          return [key, { id, object: commit ? { id: `git:${id}:${oid}`, oid, statusCheckRollup } : null }];
        });
        return data(Object.fromEntries(aliases), errors);
      }
      case "Poll": {
        if (throttle) {
          throttle = false;
          return send({ errors: [{ type: "RATE_LIMITED", message: "secondary rate limit fixture" }] }, 200, { "retry-after": "130" });
        }
        const errors: object[] = [];
        const requestsMergeability = /\bmergeable\b/.test(query);
        const result = ids.map((id, i) => {
          if (hidden.has(id)) { errors.push({ path: ["nodes", i], type: "FORBIDDEN", message: "access lost" }); return null; }
          const item = nums(id);
          const timeline = item.timeline.filter(node => Date.parse(String(node.submittedAt ?? node.createdAt)) >= Date.parse(String(v.since)));
          if (badTimeline.has(id)) errors.push({ path: ["nodes", i, "timelineItems"], type: "INTERNAL", message: "timeline unavailable" });
          if (requestsMergeability && badMergeability.has(id)) errors.push({ path: ["nodes", i, "mergeable"], type: "INTERNAL", message: "mergeability unavailable" });
          return { id, __typename: item.kind, state: item.state, closedAt: item.closedAt, mergedAt: item.mergedAt,
            reactionGroups: reactionGroups(item.reactions),
            comments: {
              nodes: item.timeline
                .filter(node => node.__typename === "IssueComment")
                .slice(-10)
                .map(node => ({
                  id: node.id,
                  url: node.url,
                  createdAt: node.createdAt,
                  reactionGroups: reactionGroups(item.commentReactions.get(String(node.id)) ?? []),
                })),
            },
            timelineItems: badTimeline.has(id) ? null : connection(timeline, Number(v.after ?? 0), 20),
            ...(item.kind === "PullRequest" && {
              mergeable: requestsMergeability ? item.mergeable : undefined, headRefOid: item.head, commits: { nodes: [{ commit: {
                oid: item.head, id: `commit-${item.number}`, statusCheckRollup: { contexts: contexts(item) },
              } }] },
            }),
          };
        });
        return data({ nodes: result }, errors);
      }
      case "Reactions": {
        const nodes = ids.map(id => {
          for (const item of targets.values()) {
            if (item.id === id) {
              return { __typename: item.kind, id, reactions: { nodes: item.reactions.slice(-20) } };
            }
            const found = item.timeline.find(node => node.__typename === "IssueComment" && node.id === id);
            if (found) {
              return { __typename: "IssueComment", id, reactions: { nodes: (item.commentReactions.get(id) ?? []).slice(-20) } };
            }
          }
          return null;
        });
        return data({ nodes });
      }
      case "CheckPages": {
        const errors: object[] = [];
        const aliases = ids.map((id, i) => {
          if (badCheckPage.has(id)) { errors.push({ path: [`a${i}`], type: "INTERNAL", message: "page not ready" }); return [`a${i}`, null]; }
          return [`a${i}`, { id, statusCheckRollup: { contexts: contexts(nums(id), Number(v[`c${i}`]), 100) } }];
        });
        return data(Object.fromEntries(aliases), errors);
      }
      case "Inline": {
        const errors: object[] = [];
        const nodes = ids.map((id, i) => {
          if (badReview.has(id)) { errors.push({ path: ["nodes", i], type: "INTERNAL", message: "review not ready" }); return null; }
          return allReviews().some(row => row.node_id === id) ? { id, comments: connection(allInline()
            .filter(row => (row.node as Node).pullRequestReview && ((row.node as Node).pullRequestReview as Node).id === id)
            .map(row => row.node), 0, 30) } : null;
        });
        return data({ nodes }, errors);
      }
      case "InlineById": return data({ nodes: ids.map(id => allInline().find(row => row.node_id === id)?.node ?? null) });
      case "Detail": return data({ node: { body: "Fixture review text (untrusted)." } });
      default: throw new Error(`Unknown fixture query ${name}`);
    }
  }

  return {
    dir, env, cli, json, jsonProbe, status, waitForStatus, serviceStatus, waitForDaemonReady, waitForPoll, waitForStop, startupGate, trackChild,
    beforeStop: (cleanup: () => void | Promise<void>) => beforeStop.push(cleanup),
    target, commit, hidden, badTimeline, badMergeability, badCheckPage, badCommitPage, badReview, requestLog,
    get now() { return at; }, get notModified() { return restNotModified; },
    setUnavailable(value: boolean) { unavailable = value; }, setActor(value: string) { actor = value; },
    throttleNext() { throttle = true; },
    holdResolve(number: number) {
      const { promise, resolve } = Promise.withResolvers<void>();
      heldResolves.set(number, promise);
      return () => { heldResolves.delete(number); resolve(); };
    },
    async time(value: number) {
      at = value;
      await writeFile(`${clock}.tmp`, String(value));
      await rename(`${clock}.tmp`, clock);
    },
    add(n: number, consumer: string, ...args: string[]) { return json<{ id: number; expires_at: number }>("watch", "add", `acme/demo#${n}`, "--consumer", consumer, ...args); },
    inboxProbe,
    inbox(consumer: string, ...args: string[]) { return inboxProbe(consumer, ...args)(); },
  };
}
