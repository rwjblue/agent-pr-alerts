const { execFile, spawn } = require("node:child_process");
const { isAbsolute } = require("node:path");
const { createInterface } = require("node:readline");
const { promisify } = require("node:util");
const exec = promisify(execFile);

const validKey = (key) => typeof key === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(key);
const validTarget = (target) => /^(?:https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues)\/[1-9][0-9]*|[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*)$/.test(target);
const clean = (s) => String(s ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 180);
const validNumber = (n) => Number.isSafeInteger(n) && n >= 0;

function bind(key, { onStatus, onFresh }) {
  if (!validKey(key)) throw new Error("Use a named inbox of up to 96 letters, digits, dots, underscores, colons, or dashes.");
  const bin = process.env.AGENT_PR_ALERTS_BIN || "agent-pr-alerts";
  if (bin !== "agent-pr-alerts" && !isAbsolute(bin)) throw new Error("AGENT_PR_ALERTS_BIN must be an absolute path.");
  const abort = new AbortController();
  let child, timer, batch;
  let attempts = 0, revision = 0;
  let cursor;
  let requested = 0, applied = 0;
  const live = () => !abort.signal.aborted;

  async function call(...args) {
    const { stdout } = await exec(bin, [...args, "--consumer", key], {
      cwd: "/", signal: abort.signal, encoding: "utf8", timeout: 22_000, maxBuffer: 1024 * 1024,
    });
    return JSON.parse(stdout);
  }

  async function refresh(notice = false) {
    const seq = ++requested;
    const args = ["events", "snapshot"];
    if (cursor !== undefined) args.push("--after", String(cursor));
    const snapshot = await call(...args);
    if (!live() || seq < applied) return;
    if (!validNumber(snapshot.cursor) || !validNumber(snapshot.unread) ||
        !validNumber(snapshot.active_watches) || typeof snapshot.paused !== "boolean") throw new Error("Invalid snapshot");
    const fresh = cursor !== undefined && snapshot.cursor > cursor && snapshot.unread > 0;
    cursor = Math.max(cursor ?? 0, snapshot.cursor);
    applied = seq;
    onStatus(snapshot);
    if (notice && fresh) onFresh(snapshot.unread);
    return snapshot;
  }

  const unavailable = () => { if (live()) onStatus(undefined); };

  function start() {
    if (!live() || child) return;
    clearTimeout(timer);
    const started = revision;
    const running = spawn(bin, ["events", "follow", "--consumer", key], {
      cwd: "/", signal: abort.signal, stdio: ["ignore", "pipe", "ignore"],
    });
    child = running;
    const lines = createInterface({ input: running.stdout, crlfDelay: Infinity });
    lines.on("line", line => {
      if (!live() || line.length > 64_000) return;
      let delivery;
      try { delivery = JSON.parse(line); } catch { return; }
      if (delivery?.version !== 1 || delivery.consumer !== key || !validNumber(delivery.id) || delivery.id <= cursor) return;
      attempts = 0;
      batch ??= setTimeout(() => { batch = undefined; void refresh(true).catch(unavailable); }, 450);
    });
    running.on("error", unavailable);
    running.once("close", code => {
      lines.close();
      if (child === running) child = undefined;
      if (!live()) return;
      if (code === 0) {
        void refresh().catch(unavailable);
        if (started !== revision) start();
      }
      else if (attempts < 5) timer = setTimeout(start, 1000 * (2 ** attempts++));
    });
  }

  return {
    key, live, call, refresh,
    async attach() {
      const row = await refresh().catch(unavailable);
      if (row?.active_watches && !row.paused) start();
    },
    async watch(target) {
      if (!validTarget(target) || target.length > 240) throw new Error("Use an exact GitHub PR/issue URL or OWNER/REPO#NUMBER.");
      const row = await call("watch", "add", "--json", target);
      if (live()) { ++revision; attempts = 0; start(); }
      return row;
    },
    dispose() { abort.abort(); clearTimeout(timer); clearTimeout(batch); },
  };
}
module.exports = { bind, clean, validKey, validNumber, validTarget };
