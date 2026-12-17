# Agent PR Alerts architecture

This document describes the managed upgrade contract. It applies from the schema-2 baseline onward.

## What happens when the new CLI runs `watch add`?

Example: release B is installed and daemon A is still running. A's executable might have been removed from disk, or it might still exist but no longer be on `PATH`. The handoff doesn't look for it. Both builds implement the managed control contract.

1. **Discover A over the socket.** B parses and holds the watch request. It connects to the private `rpc.sock` for the selected state directory and sends `{"control":1,"op":"hello"}`. A replies with its release/build, monotonic daemon generation, supported application RPC versions, current SQLite schema, random per-start instance ID, phase (`ready` or `draining`), and the current pause epoch. B compares A's generation with the one compiled into B. Same ready generation and compatible RPC: dispatch immediately. A compatible *newer* daemon can serve B; B must never replace it with an older binary. The SQLite version alone doesn't tell us if the daemon is old.
2. **Elect one launcher, even if two B CLIs see A as ready.** Every launcher must acquire `launch.lock` before spawning or sending `prepare_upgrade`. CLI 1 wins and rechecks the socket under the lock; it reuses a compatible ready daemon of the same or newer generation. It replaces only an older managed daemon; it fails without takeover on a newer incompatible or unrecognized listener. To replace A, it starts **replacement daemon B** detached, passing the same locked file description (no unlock/reacquire gap) and a private startup pipe. B holds the lock until ready, offline completion, or exit, including if CLI 1 goes away. CLI 2 gets `WouldBlock` and waits/re-probes within its own 3 s foreground budget; it never spawns or tells A to drain without the lock. `hello: draining` is a useful hint, not the lock. If B exits early and CLI 2 then wins the gate, it rechecks state and waits out an already-armed drain instead of issuing a second one. B preflights local prerequisites before stopping a healthy A.
3. **Tell A to stop over its existing connection.** Replacement daemon B sends `{"control":1,"op":"prepare_upgrade","instance":"<A's instance>","target_generation":<B's generation>}`. A validates the instance and forward generation, closes admission, stops taking new poll work, and arms a **150 ms grace period** before acknowledging `draining`. The deadline runs from admission closing. A doesn't change user pause and **exits even if work is still in flight**. Cancel poll fetches without advancing uncommitted checkpoints. Graceful exit closes SQLite and removes A's listener while holding `service.lock`, then releases it and sends `drained`. At the deadline A's own watchdog hard-exits it if still running. SQLite recovers uncommitted work and keeps committed work, even if A never delivered the reply.
4. **Take ownership, update, and signal ready.** B acquires the same `service.lock` before any writable open. A `drained` frame, EOF, or missing socket is not ownership: only winning that lock permits storage work. B holds it through migration, startup, serving, and shutdown. Once storage is committed and validated, the RPC handler can admit work, and the scheduler is initialized, B sends `READY` on the private pipe and releases `launch.lock`. The waiting CLI verifies B on `rpc.sock`, then submits the original watch against B's instance. If B exits or times out first, report startup failure, not a successful registration. At no point do A and B both write the DB or poll GitHub.

## Architecture: A → B upgrade sequence

```mermaid
sequenceDiagram
    participant C as New CLI 1
    participant W as New CLI 2
    participant A as Running daemon A
    participant B as Replacement daemon B
    participant S as SQLite and service.lock
    C->>A: Control hello on rpc.sock
    A-->>C: ready, generation A, instance A, RPC caps
    C->>B: Win launch.lock and recheck; spawn B with lock and pipe
    Note over W: launch.lock busy; wait, do not spawn or drain
    Note over C: Hold Add locally; up to 3 s for readiness
    B->>A: prepare_upgrade for instance A, target generation B
    A-->>B: draining; stop admission and poll scheduling
    alt Drained within 150 ms
        A->>S: Close DB and release writer lock
        A-->>B: drained, then exit
    else Grace expires
        Note over A: Watchdog hard-exits A; OS releases its lock
        A-->>B: EOF (not proof of ownership)
    end
    B->>S: Acquire writer lock; recover WAL; backup/migrate if needed
    S-->>B: Valid committed schema and generation B
    B-->>C: READY over private pipe; release launch.lock
    W->>B: hello; verify ready B, no second launch
    C->>B: hello; verify B instance, then Add / AddCommit
    B->>S: Commit the watch after GitHub resolution
    B-->>C: Positive application result; exit 0
```

Foreground commands start one absolute **3 s** readiness deadline before discovery. If admission closes after `hello`, the CLI can retry a known-unsent request or a typed `not_admitted` rejection within the original budget. If the time expires before dispatch, it exits non-zero and reports that the request was not sent. B can finish on its separate **10 s** startup budget. The normal application timeout starts on dispatch. Snapshots and status probes use separate **500 ms** budgets, and follower maintenance reconnect has **11 s**. The **500 ms** healthy upgrade target is a performance goal, not the foreground cutoff.

A partial send, disconnect, or timeout after dispatch leaves the mutation's outcome unknown: exit non-zero and check saved state rather than replaying it. `watch add` exits zero only on a positive reply for a committed watch, never on readiness or receipt of the request alone.

## Architecture: normal RPC path

```mermaid
flowchart LR
    U[Shell or Pi] --> C[Agent PR Alerts CLI]
    C <-->|hello then application request / reply| D[Ready daemon]
    D <-->|watch state, checkpoints, events, ACKs| S[(SQLite)]
    D <-->|resolve, poll, fetch body| G[GitHub API]
    C -->|events snapshot: read only| S
```

The bootstrap `hello` is separate from application RPC. A normal call sends `hello`, selects a supported application `version`, and sends one instance-bound request such as `{"version":2,"instance":"<ready instance>","op":"remove","target":"42","consumer":"pi:chat"}`. Resume-capable operations also include the observed `pause_epoch`, so a later pause cannot be undone by a parked request. Unary operations return `ok` or an error; `follow` streams events. `existing` means a compatible running service or lazy start for an existing unpaused profile; `resume` allows initialization or explicit resumption. Only control calls go to an older daemon selected for replacement.

### Watches

| CLI | Application RPC | Happy path |
| --- | --- | --- |
| `watch add` for PR/issue | `add {target, consumer, ttl?, until, groups, all_groups?}` (resume) | Daemon checks GitHub actor and resolves the selector, then commits the consumer's watch and signals the scheduler. Returns the committed watch ID. An already-active target/consumer keeps its expiry policy, current deadline, and stop rule; an explicit filter updates its saved groups in place. |
| `watch add` for SHA or `--merge-commit` | `add_commit {target, consumer, ttl, merge_commit}` (resume) | Daemon resolves the exact commit or the recorded landing commit, commits a CI-only watch, and returns its ID. Never reinterpret this as `add` on an older daemon. |
| `watch add --script PATH` | `add_script {target, script, ttl?, until, groups, all_groups?, merge_commit}` (resume) | Stores the path on the watch and scopes deliveries by an internal key derived from that exact absolute path. Older daemons must not accept it as an ordinary watch. |
| `watch list [--history]` | `list {consumer, history}` (existing) | Daemon queries saved watches and status for this consumer; renders active watches or includes history. No GitHub request. |
| `watch remove` | `remove {target, consumer}` (existing) | Daemon resolves the saved alias or ID locally and commits the removal. Future polling for that watch stops; inbox deliveries remain. `removed:false` is an authoritative no-match, not a timeout fallback. |

### Inbox and streams

| CLI | Application RPC | Happy path |
| --- | --- | --- |
| `events inbox` | `inbox {consumer, limit, history}` (existing) | Reads a consumer's pending deliveries, optionally including ACKed history. Doesn't ACK. |
| `events count` | `count {consumer}` (existing) | Reads unread and active-watch counts, returns JSON. Zero must mean an actual empty result, not maintenance. |
| `events show ID` | `show {consumer, id, body}` (existing) | Reads scoped delivery metadata; fetches the current comment/review body from GitHub if requested and available. `--metadata-only` sets `body:false`. Doesn't ACK. |
| `events ack ID…` | `ack {consumer, ids}` (existing) | Commits ACK timestamps for scoped deliveries, then returns confirmed IDs. Reading an event never sends `ack` implicitly. |
| `events follow` | `follow {consumer}` (existing, streaming) | Sends pending then newly committed deliveries as event frames. CLI prints delivery-only JSON Lines. A pause or no further active watches ends the stream. An admitted stream allows up to 11 seconds to reconnect during maintenance. It can replay unacknowledged IDs. |
| `events snapshot --consumer NAME [--after ID]` | No application RPC | Reads unread, active count and cursor in one SQLite read transaction. It may coordinate upgrade but never starts a poller just to read. During maintenance Pi retains its last unread count and cursor and continues refreshing on a retryable updating result. |

### Control, diagnostics, and adapters

| CLI or entry point | Calls | Happy path |
| --- | --- | --- |
| `service status`, `doctor` | `hello` + compatible `status` if serving | Reports installed vs serving version, state and coverage; no start/replacement. A non-running result isn't readiness. |
| `service start` | Ensure-ready gate + instance-bound application `resume` | Ensures a compatible daemon, applies explicit pause removal, and confirms readiness. |
| `service stop` | `stop` on existing service only | Persists **user** pause and stops polling; watches/ACKs remain. Does not spawn. Not the same as `prepare_upgrade`. |
| `service run` | No application RPC | Debug foreground start takes both ownership locks and serves the socket if no service is running. Internal detached invocation starts the elected replacement daemon, not a separate public path. |
| `wake status`, `wake outbox`, `wake enable`, `wake disable`, `wake cutover`, `wake rollback`, `wake drain` | Read-only SQLite or `wake_configure` / `wake_cutover` / `wake_rollback` / `wake_drain` | Configures, cuts over, rolls back, inspects, or drains the durable Agent Wake outbox and per-consumer wake authority into a separate Agent Wake store. See [Agent Wake integration](wake-export.md). |
| `skill show`, `skill install`, `--help`, `--version` | None | Bundled text, local skill files or binary metadata only. |
| Pi slash commands/tools and auto-watch | CLI commands above with `--consumer pi:<saved-session-id>` | Watch/unwatch/list/ack go to their CLI equivalents. Inbox UI reads `inbox`, then `show`, then `ack` only on confirmation. PR auto-watch is on by default, with a launch default override and a saved-chat preference. Only recognized successful creation tool results qualify, including nested results. Wake refresh uses `snapshot`. No second daemon control implementation in Pi. |

An empty stored `groups` array means the target's default groups; watch responses report the effective list. An optional `all_groups: true` request resets a watch to that marker, whereas an omitted filter leaves its saved groups in place. Filter updates only affect new deliveries and don't reset target polling or remove inbox history.

For new PR registrations, omitted `ttl` means a seven-day inactivity window. An explicit TTL, an issue or commit target, or a watch migrated from the previous schema keeps a fixed deadline. The independent poller reads due jobs from SQLite, fetches GitHub state, then commits deduplicated facts, deadline extensions, per-consumer deliveries, and checkpoints together. A new fact can renew an active, non-stopping PR watch even if its filter suppresses the delivery. The deadline moves to seven days after the event time (observation time if GitHub supplies none), but never backward. It signals followers only after commit. Registration doesn't wait for a completed poll, and inbox reads don't initiate one themselves.

For script watches, only freshly committed delivery IDs go to a bounded
in-memory dispatcher. It checks the inbox for a manual ACK or watch removal,
prepares stdin off the reactor, checks admission again, and ACKs after a
successful spawn. It doesn't replay the inbox, wait for a child's exit
before ACK, or make extra GitHub requests. Launching and reaping children
aren't part of shutdown or upgrade readiness.

Under `service.lock`, validate the existing schema before changing it. Refuse pre-baseline schema 1 and unsupported schemas even if there is no running daemon; do not migrate or reset them. A supported schema change requires a verified SQLite-aware backup before the transactional migration. Failure leaves the store and any verified backup in place for diagnosis; it does not silently restore or reset the profile.

## Control and readiness contracts

- **Keep the bootstrap protocol small and stable.** Parse lifecycle frames independently of the versioned application RPC so a new client can still say `hello` and `prepare_upgrade` even when it can't send A a watch. Control is available only on the owned, private socket. Bind upgrade and dispatch to the observed instance: a probe followed by a restart is not permission to send to any process that happens to answer. Use the same socket across normal upgrades. Only the `service.lock` owner may repair a verified stale socket; never delete a lock file, unlink a live listener, or signal a guessed PID.
- **Readiness is an event, not an assumed sleep.** `READY` includes the actual child instance, generation, wire capabilities, and schema. The initiating CLI awaits that pipe event or a typed error/EOF with a deadline, and checks `hello` on that exact instance before dispatch. Mere socket connect isn't enough. Concurrent callers can use a bounded, jittered check of the launch gate and then `hello`; that check only waits for the elected attempt, it doesn't decide readiness. Paused/offline maintenance emits a distinct completion event, not `READY`. Ready means the local service can take work; it doesn't wait for the first GitHub API call.
- **Expose the two versions separately.** Keep `--version` as the installed executable's version (no socket side effects). `service status --json` shows the installed build and supported RPC versions separately from the serving build, generation, supported RPCs, current schema, instance and phase. It doesn't start or upgrade anything; neither do help or skill text. If we expose a support `service upgrade` option, it uses the same coordinator, not an alternate deployment path.
- **Bound A's drain independently of async work.** Use a process-local watchdog armed before `draining`, initially budget **150 ms** for managed A to exit, and keep it armed until exit. If SQLite or the reactor stalls, the watchdog hard-exits its **own** process without destructors; B never kills a PID learned from `status`. If A never accepts the drain, is externally suspended, or the OS still holds its lock, B fails closed. Only actual lock acquisition after graceful or forced termination authorizes migration. Do not force a WAL checkpoint or delete sidecars to speed takeover.
- **Persist a generation floor without pinning an executable path.** Store the chosen generation in SQLite, and check it under `service.lock` before any daemon can write or serve. Advance it with schema changes in the same transaction, or in a small control-only transaction on a binary-only upgrade. So a downgraded launcher can't reclaim the database after idle exit or crash. Stamp a higher generation into each new native release; RPC and schema versions only change when those contracts change. Explicit pause remains independent and is serialized with admission: a parked request cannot undo a later committed pause. A fresh read creates nothing, and an idle/paused profile doesn't start polling just to show its inbox.

## Migration and recovery

The service writer owns `service.lock` across storage validation, backup, migration, and serving. Migrations are append-only embedded SQL with `rusqlite_migration` tracking `PRAGMA user_version`. Version 1 is a reserved slot, not an upgrade path. The baseline starts at version 2. For each new schema, the final migration hook validates invariants after data transforms and advances the generation in the same transaction as the schema stamp. A binary-only upgrade advances the generation without making a backup.

Before changing a supported schema, the writer publishes a private, verified SQLite Backup API copy in `backups/`. A backup failure blocks migration. Migration failure rolls back the pending chain and leaves the database and backup available for diagnosis. Do not delete WAL/SHM files, automatically restore, or recreate a mismatched database. For support-only recovery, stop all database users, keep the failed state, and account for any watches and acknowledgments newer than the backup before restoring it.

After readiness the unpaused poller evaluates saved due times immediately. It does not reset schedules or replay every missed tick.

See [the CLI commands](../src/main.rs), [wire definitions](../src/protocol.rs), and [scheduler](../src/poller.rs).
