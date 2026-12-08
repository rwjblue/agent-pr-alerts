import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { TestContext } from "node:test";

const exec = promisify(execFile);
export const cliPath = process.env.AGENT_PR_ALERTS_TEST_BIN ?? resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug", "agent-pr-alerts");
export const epoch = 1_800_000_000;
export const iso = (at: number) => new Date(at * 1_000).toISOString();
type Node = Record<string, unknown>;
type Target = {
  number: number; kind: "PullRequest" | "Issue"; id: string; state: string; head: string;
  timeline: Node[]; checks: Node[]; reviews: Node[]; inline: Node[]; closedAt?: string; mergedAt?: string;
  mergeSha?: string; testMergeSha?: string; baseTip?: string; headRepo?: string;
  mergeable?: string | null;
};
type Commit = { sha: string; checks: Node[] | null };

export async function eventually<T>(check: () => Promise<T> | T, ok: (data: T) => boolean, timeout = 9_000) {
  const end = Date.now() + timeout;
  let value: T;
  do {
    value = await check();
    if (ok(value)) return value;
    await delay(40);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for fixture; last value: ${JSON.stringify(value).slice(0, 1600)}`);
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

export function comment(n: number, at: number) {
  return { __typename: "IssueComment", id: `comment-${n}`, createdAt: iso(at),
    url: `https://github.com/acme/demo/issues/${n}#issuecomment-1`, author: { login: "octocat" } };
}
export function check(n: number, verdict: string, at: number) {
  return { __typename: "CheckRun", id: `check-${n}`, name: `job-${n}`, status: "COMPLETED", conclusion: verdict,
    completedAt: iso(at), detailsUrl: `https://github.com/acme/demo/actions/runs/${n}`, checkSuite: { app: { slug: "actions" } } };
}
export function legacy(n: number, state: string, at: number) {
  return { __typename: "StatusContext", id: `status-${n}`, context: `legacy-${n}`, state, createdAt: iso(at) };
}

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

export async function fixture(t: TestContext) {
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
  let at = epoch;
  let actor = "fixture-viewer";
  let unavailable = false;
  let throttle = false;
  let pid: number | undefined;
  let restNotModified = 0;
  const server = createServer((request, response) => {
    void handle(request, response).catch(err => {
      t.diagnostic(String(err));
      response.writeHead(500).end(JSON.stringify({ message: "fixture failed" }));
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const env = { ...process.env, AGENT_PR_ALERTS_STATE_DIR: dir, AGENT_PR_ALERTS_TEST_API: `http://127.0.0.1:${address.port}`,
    AGENT_PR_ALERTS_TEST_CLOCK: clock, AGENT_PR_ALERTS_BIN: cliPath, NO_PROXY: "127.0.0.1" };
  await writeFile(clock, String(at));

  const cli = async (...args: string[]) => (await exec(cliPath, args, { env, timeout: 25_000 })).stdout;
  const json = async <T>(...args: string[]) => JSON.parse(await cli(...args, "--json")) as T;
  const status = async () => {
    const result = await json<Status>("doctor");
    if (result.pid) pid = result.pid;
    return result;
  };
  const waitForStop = (explicit = false, timeout = 9_000) => eventually(async () => {
    try {
      const row = await status();
      return !row.running && (!explicit || row.explicitly_stopped === true);
    } catch (error) {
      // doctor may connect just before the stopping daemon drops its socket.
      if (!String(error).includes("service disconnected before returning a result")) throw error;
      return false;
    }
  }, stopped => stopped, timeout);
  t.after(async () => {
    try {
      await cli("service", "stop");
      await waitForStop(false, 6_000);
    } catch {
      if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  function target(number: number): Target {
    if (!targets.has(number)) targets.set(number, {
      number, kind: number % 2 === 1 ? "PullRequest" : "Issue", id: `target-${number}`,
      state: "OPEN", head: `head-${number}`, timeline: [], checks: [], reviews: [], inline: [],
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
    dir, env, cli, json, status, waitForStop, target, commit, hidden, badTimeline, badMergeability, badCheckPage, badCommitPage, badReview, requestLog,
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
    inbox(consumer: string, ...args: string[]) { return json<Delivery[]>("events", "inbox", "--consumer", consumer, "--limit", "100", ...args); },
  };
}
