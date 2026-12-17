# Agent Wake integration: shadow outbox and per-consumer cutover

Agent PR Alerts integrates with [Agent Wake](https://github.com/rwjblue/agent-wake) across two reversible stages built on `watch.sqlite3` (`wake_outbox`, `wake_authority`, and `wake_consumers`, schema v6):

1. **Shadow export (`wake enable`):** exports newly committed non-script alerts to isolated `shadow:<consumer>` recipients with `policy: "inbox_only"` while Agent PR Alerts remains wake authority.
2. **Per-consumer cutover (`wake cutover`):** transfers wake delivery for a chosen consumer onto Agent Wake (`policy: "wake_if_open"`, exact `consumer_id`) while preserving existing watches, unread backlog, and offline-capable rollback (`wake rollback`).

## Store boundary and one-way dependency

- **Strict one-way dependency:** `agent-pr-alerts` depends on `agent-wake`, never the reverse. Generic Agent Wake timers and wake flows continue to work with zero GitHub credentials (`GH_TOKEN`, `GITHUB_TOKEN`, `AGENT_PR_ALERTS_TOKEN`).
- **Separate SQLite stores:** Agent PR Alerts owns `watch.sqlite3` (watches, GitHub poll checkpoints, events, deliveries, `wake_outbox`, `wake_authority`, `wake_consumers`). Agent Wake owns its own state directory and SQLite store.
- **CLI-only handoff:** Agent PR Alerts and its Pi extension never read or write Agent Wake's SQLite files directly and never import Agent Wake internals. Every handoff invokes `agent-wake [--state-dir <DIR>] --profile <PROFILE> wire` over Agent Wake's versioned `protocol_version: 1` CLI wire contract.
- **Operator authority scope:** The Pi extension invokes `agent-wake wire` under the local user's operator authority (without `--as-adapter`), matching local single-user trust on the same machine where `agent-pr-alerts` and Pi already run. Both Rust and Pi invoke the resolved absolute `agent-wake` binary path persisted at `wake cutover` (without following symlinks, preserving `mise` shims, Homebrew, and Nix wrapper links).
- **Sanitized child environment:** Both the Rust CLI exporter and the Pi extension strip `GH_TOKEN`, `GITHUB_TOKEN`, and `AGENT_PR_ALERTS_TOKEN` before spawning `agent-wake`, and pass only opaque GitHub metadata references (no comment/review bodies, no tokens).

## Single authoritative read state and ACK convergence

- **Authoritative read state:** `watch.sqlite3` (`deliveries.acked`) remains the single source of truth for PR alert read/ACK state across cutover, mixed-version operation, and rollback. Historical unread feedback stays readable via `events inbox` / `agent_pr_inbox` even if it was never exported to Agent Wake.
- **Durable mapping:** `wake_outbox` durably maps each exported `(delivery_id, wake_consumer)` to `(wake_store_incarnation_id, wake_delivery_id, wake_event_id)` plus ACK convergence state (`ack_sync_status`: `none` | `pending` | `synced` | `failed_permanent`).
- **Legacy CLI ACK and Pi ACK convergence:** Whenever a delivery is ACKed in Agent PR Alerts (`events ack` or `agent_pr_ack` in Pi), Alerts commits `deliveries.acked = 1` immediately and arms `ack_sync_status = 'pending'` on any delivered `wake_outbox` row. The background exporter (and `wake drain`) converges the ACK into Agent Wake via `events.ack`.
- **Offline outage resilience:** If Agent Wake is offline when the user ACKs in Agent PR Alerts, the local ACK still succeeds immediately; `ack_sync_status = 'pending'` retries with bounded backoff (`2s`–`300s`) and converges once Agent Wake is reachable again. Pending ACK syncs record `ack_sync_armed_at` when first armed and expire to `failed_permanent` after 30 days (`OUTBOX_MAX_AGE`) regardless of retry attempts, and pending ACK syncs no longer hold the daemon open once all consumers are rolled back and shadow export is disabled. If a delivery is ACKed locally while its initial publish is still in flight, recording the publish receipt immediately arms `ack_sync_status = 'pending'` so the convergence is never lost.

## Per-consumer fenced cutover and policy ceiling

- **Preflight & absolute binary resolution:** `agent-pr-alerts wake cutover --consumer <CONSUMER>` resolves `--binary` to an absolute lexical path (without following symlinks, preserving `mise`/Homebrew/Nix shims) and probes `agent-wake wire` (`status`) first. If `agent-wake` is missing, unreachable, unhealthy, or speaks an unsupported `protocol_version`, cutover fails closed with zero state change.
- **Guard against silent global retargeting:** While any consumer is cut over (`authority = 'wake'`), running `wake cutover` or `wake enable` with a different `--binary`, `--state-dir`, or `--profile` fails closed unless `--retarget` is explicitly passed (or existing consumers are rolled back first), preventing accidental stranding of already-cut-over consumers.
- **Single authority epoch per consumer:** Each consumer has an explicit `wake_consumers` row with `authority` (`alerts` or `wake`), monotonically increasing `authority_epoch`, and `freshness_watermark_delivery_id` frozen at cutover/rollback.
  - When `authority = 'wake'`, `Store::save` enqueues new non-script deliveries into `wake_outbox` with `wake_consumer = <consumer>` and `requested_policy = 'wake_if_open'`.
  - `Store::snapshot` returns `new_unread = 0` alongside `wake_authority: "wake"`, `authority_epoch`, `freshness_watermark_delivery_id`, and `wake_target` (`binary`, optional `state_dir`, `profile`).
  - Pre-cutover unread items stay preserved in `watch.sqlite3` without replaying wakes.
- **Closed chats never launch:** Schema v6 constrains `wake_outbox.requested_policy IN ('inbox_only', 'wake_if_open')`, and `resume_if_closed` is rejected everywhere. Alerts arriving while a PR chat is closed stay in the inbox until the chat reopens and inspects unread feedback.
- **Script watches stay local:** `--script` watches (`script:sha256:...`) never enter `wake_outbox`.

## Pi extension under Agent Wake authority

When `events snapshot` reports `wake_authority: "wake"` with a valid `wake_target`:

- Pi releases any legacy `pi-wake-*.sqlite3` lease and never creates legacy `pi-wake-*` files for the cut-over consumer.
- Pi attaches to Agent Wake (`session.attach` with `attach_mode: "reconnect"` on `/reload`, `"ordinary_reopen"` otherwise), heartbeats, enforces every local safety guard (editor draft, busy turn, queued input, prompt preflight, UI dialog, no model, consumer-switch reopen fence, host idle reservation, cooldown), defers via `wake.defer`, claims via `wake.claim`, suppresses verified self-comment echoes via `wake.release_unsent` after ACKing Alerts + Wake, marks dispatching (`wake.mark_dispatching`), runs a zero-await synchronous post-await revalidation right before `pi.sendMessage` (`customType: "agent-wake:notice"`), filters foreign/forked notices in `context`, confirms via `wake.confirm` (`payload_marker_observed`) in `before_provider_request`, and reports `wake.turn_settled` + `session.stop` (on abort) in `agent_settled`.
- **Fail closed when Agent Wake is unavailable:** If Agent Wake becomes offline, corrupted, or version-skewed while a consumer is cut over, Pi pauses automatic wakes (`wake state unavailable`) and never falls back to legacy `pi-wake-*` files. Alert tools (`agent_pr_inbox`, `agent_pr_ack`, `agent_pr_watch`, `agent_pr_unwatch`) and `/agent-pr-alerts` commands continue working against `watch.sqlite3`.
- **Pi operator commands:**
  - `/agent-pr-alerts wake status` — inspects local wake authority, attachment lease role, stop state, and interrupted attempts.
  - `/agent-pr-alerts wake recover <attempt_id> dismiss|retry [--verified-old-sender-stopped]` — runs Agent Wake recovery (`wake.recover`) for an interrupted wake attempt. `retry` requires `--verified-old-sender-stopped` (or interactive confirmation) before requeuing.

## Rollback and compatibility matrix

| Combination / Condition | Expected Behavior |
|---|---|
| **Old Pi × New CLI (consumer on `alerts` or rolled back)** | `events snapshot` emits the exact legacy 5-key JSON (`unread`, `active_watches`, `cursor`, `new_unread`, `paused`). Legacy Pi continues working unchanged. |
| **Old Pi × New CLI (consumer on `wake`)** | `events snapshot` returns `new_unread = 0` (while keeping accurate `unread` and `cursor`). Old Pi cannot double-wake because `new_unread` is fenced to `0`, while manual `agent_pr_inbox` / `agent_pr_ack` continue working. |
| **New Pi × Old CLI (pre-v6)** | `events snapshot` omits `wake_authority`; New Pi stays on legacy Alerts wake behavior without requiring Agent Wake. |
| **New Pi × New CLI (consumer on `wake`)** | New Pi delegates wake leases, guards, claims, confirmation, and Stop state to Agent Wake (`agent-wake:notice`, citing exact Agent PR Alerts delivery IDs plus `agent_pr_inbox` / `agent_pr_ack`), never creates `pi-wake-*` files, and ACKs converge from `watch.sqlite3` to Agent Wake. |
| **Mixed views on one cut-over consumer (Old Pi + New Pi)** | Old Pi is fenced by `new_unread = 0`; only New Pi views attach to Agent Wake, where one owner holds the session lease and standby views wait for detach/expiry promotion. Zero double wakes. |
| **Agent Wake absent / offline / incompatible at cutover** | `wake cutover` preflight fails closed before mutating `wake_consumers` or `wake_authority`. |
| **Agent Wake offline after cutover** | Outbox rows and pending ACK syncs stay durable in `watch.sqlite3` and retry with bounded backoff (expiring after 30 days from initial enqueue/arm); Pi fails closed on wakes without falling back to `pi-wake-*`; `events inbox`, `events ack`, and `wake rollback` keep working offline. |
| **Offline rollback (`wake rollback --consumer <C>` or `--all`)** | Works with Agent Wake completely absent or offline. Sets consumer `authority = 'alerts'`, bumps `authority_epoch`, advances `freshness_watermark_delivery_id` to current max delivery ID (so pre-rollback items never replay), skips unsent `wake_if_open` outbox rows from the rolled-back epoch, releases daemon keepalive once no consumers remain on Wake and shadow export is disabled, and preserves all watches and unread deliveries. |
| **Downgrading the `agent-pr-alerts` CLI binary after v6 upgrade** | An older CLI binary (v0.3.1 / schema v5 or earlier) refuses to open a schema v6 `watch.sqlite3` with `unsupported watch database version 6`. In-place rollback uses `agent-pr-alerts wake rollback` on the v6 binary; downgrading the binary itself requires stopping the service and restoring the automatic pre-upgrade backup from `<state-dir>/backups/schema-5-*.sqlite3` (followed by `wake rotate-incarnation` if re-enabling export later). |

## Atomic enqueue, idempotency, retention, and shadow mode

- **Idempotency key:** `pr-alerts:<store_incarnation>:delivery:<delivery_id>:<wake_consumer>` (at most ~207 bytes, within Agent Wake's 256-byte limit). Rotate with `agent-pr-alerts wake rotate-incarnation` after restoring an older backup.
- **Shadow mode (`wake enable`):** exports non-cutover consumers to `shadow:<consumer>` with `requested_policy = 'inbox_only'` while leaving Alerts as wake authority.
- **Pre-export gates (`attempts == 0`):** If a delivery is ACKed or its watch was explicitly removed before the first publish attempt, the outbox row is marked `skipped`. Terminal watch events (`closed`, `merged`, `expired`) are still exported.
- **Retention & 30-day bounded outage:** `Store::prune` protects source `events` referenced by `pending` outbox rows past Alerts' normal 7-day retention window up to the 30-day `OUTBOX_MAX_AGE` expiry ceiling. Settled receipts are retained for 30 days (`OUTBOX_RETENTION`).

## CLI controls

- `agent-pr-alerts wake status [--consumer <CONSUMER>] [--json]` — read-only configuration, authority state, per-consumer authority epochs, and outbox/ACK-sync counts.
- `agent-pr-alerts wake cutover --consumer <CONSUMER> [--binary PATH] [--state-dir DIR] [--profile NAME] [--producer NS | --as-producer PROFILE] [--retarget] [--json]` — resolves `--binary` to a canonical path, preflights Agent Wake, and transfers wake authority for one consumer onto Agent Wake (`wake_if_open`). Pass `--retarget` only when intentionally changing target settings while consumers are already cut over.
- `agent-pr-alerts wake rollback (--consumer <CONSUMER> | --all) [--json]` — offline-capable rollback to Alerts wake authority, preserving watches and unread backlog without replaying pre-rollback deliveries.
- `agent-pr-alerts wake outbox [--status ...] [--consumer ...] [--limit N] [--json]` — read-only inspection of outbox and ACK-sync rows.
- `agent-pr-alerts wake enable [--binary PATH] [--state-dir DIR] [--profile NAME] [--producer NS | --as-producer PROFILE] [--consumer-prefix PREFIX] [--retarget] [--json]` — enables non-waking `inbox_only` shadow export for non-cutover consumers.
- `agent-pr-alerts wake disable [--json]` — disables shadow export (does not affect consumers already cut over via `wake cutover`; use `wake rollback` to return them to Alerts).
- `agent-pr-alerts wake drain [--delivery-id ID] [--json]` — immediately drains due pending publish and ACK-sync rows in source order (or replays one `--delivery-id` idempotently).
- `agent-pr-alerts wake rotate-incarnation [--json]` — rotates `store_incarnation` for future deliveries.
