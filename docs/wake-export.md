# Agent Wake durable shadow outbox

Agent PR Alerts can export newly committed non-script alerts into a separate [Agent Wake](https://github.com/rwjblue/agent-wake) store through a local, durable, reversible SQLite outbox (`wake_outbox`, schema v5).

## Store boundary and one-way dependency

- **Separate SQLite stores:** Agent PR Alerts owns `watch.sqlite3` (watches, GitHub poll checkpoints, events, per-consumer deliveries, and `wake_outbox`). Agent Wake owns its own state directory and inbox database.
- **CLI-only handoff:** Agent PR Alerts never reads or writes Agent Wake's SQLite files and never imports Agent Wake internals. Every handoff runs `agent-wake [--state-dir <DIR>] --profile <PROFILE> --producer <NS> wire` (or `--as-producer <PROFILE>` when configured) using Agent Wake's `cli_direct` v1 `events.publish` protocol.
- **Sanitized child environment:** The exporter strips `GH_TOKEN`, `GITHUB_TOKEN`, and `AGENT_PR_ALERTS_TOKEN` before spawning `agent-wake`, and passes only opaque GitHub metadata references (no comment/review bodies, no tokens).

## Single authority epoch and no-double-wake invariants

During shadow export, Agent PR Alerts remains the sole authoritative wake and ACK owner (`wake_authority.authority = 'alerts'`, `authority_epoch = 1`):

1. **Hard `inbox_only` ceiling:** Schema v5 constrains `wake_outbox.requested_policy IN ('inbox_only')`, and the exporter always sends `"policy": "inbox_only"` so Agent Wake records the event without waking or interrupting any live session. Under default `--producer <NS>` mode, this ceiling is enforced on the Alerts side; passing `--as-producer <PROFILE>` lets Agent Wake also enforce registered-producer policy ceilings and allowlists on its side (note that Agent Wake's current `allowed_consumers` list is exact-match, so dynamic `shadow:<consumer>` names require prefix allowlist or per-producer ceiling support in Agent Wake before `#59` cutover).
2. **Isolated shadow recipients:** Every exported consumer is prefixed (default `shadow:<consumer>`, bounded to 128 bytes with a deterministic SHA-256 suffix for long consumer names) so shadow inbox rows never collide with active consumers or legacy Pi sessions.
3. **Never ACKs Alerts deliveries:** Recording a Wake delivery receipt updates only `wake_outbox`; `deliveries.acked` remains owned exclusively by Alerts consumers.
4. **Script watches stay local:** `--script` watches (`script:sha256:...`) are excluded from `wake_outbox` and continue using the bounded in-memory script dispatcher.

## Atomic enqueue, crash recovery, and idempotency

When `wake enable` is active, `Store::save` inserts each newly committed non-script delivery and its `wake_outbox` row in the same SQLite transaction.

- **Idempotency key:** `pr-alerts:<store_incarnation>:delivery:<delivery_id>:<wake_consumer>` (at most ~207 bytes, within Agent Wake's 256-byte limit because `wake_consumer` is capped at 128 bytes). `store_incarnation` is generated once in `metadata` during migration and can be rotated with `agent-pr-alerts wake rotate-incarnation` after restoring an older backup so reissued `deliveries` IDs do not collide with prior Agent Wake receipts (`idempotency_conflict`). Already-enqueued outbox rows keep their frozen key.
- **Crash before Wake commit & bounded outage liveness:** The outbox row stays `pending` and retries with bounded exponential backoff (`2s`–`300s`). While wake export is enabled and pending rows remain, the Alerts daemon stays running even after all watches end (including after a terminal `merged`/`closed` event) until the outbox drains or reaches the 30-day `OUTBOX_MAX_AGE` expiry ceiling, after which it idle-exits normally. Reconfiguring via `wake enable` immediately resets backoff for pending rows.
- **Ordering and at-least-once retries:** Due rows and `wake drain` attempts are ordered by outbox `id` (chronological source delivery order). When an earlier row is temporarily backed off while a newer row is immediately due, delivery is at-least-once and the newer row may land first; once both are due (or during outage recovery / `wake drain`), source order is preserved.
- **Version skew recovery:** Protocol or schema version-skew replies (`protocol_version != 1`, `unsupported_protocol_version`, `unsupported_schema_version`) remain retryable so pending rows recover automatically once the `agent-wake` binary is upgraded.
- **Crash after Wake commit, before Alerts receipt commit:** The next retry resends the exact same `idempotency_key`; Agent Wake deduplicates it and returns `duplicate: true` with the original Wake `delivery_id`/`event_id`, which Alerts records as `delivered` with zero duplicate Wake events.

## Pre-export ACK and watch-removal gates

- **Pre-export ACK (`attempts == 0`):** If a delivery is already ACKed in Alerts before any Wake publish attempt (including Pi self-comment echo ACKs and manual `events ack`), the exporter marks the outbox row `skipped` without publishing to Wake. Note that during shadow mode this gate is advisory/best-effort because the background exporter wakes immediately after commit and typically wins the race against an out-of-band ACK; this is safe in shadow mode because nothing wakes. Before active wake cutover (`#59`), self-comment echo suppression must be enforced before dispatch (for example via an Alerts-side echo classifier or policy decided at enqueue time, or a held-back dispatch window).
- **Removed watch (`attempts == 0`):** If the watch was explicitly removed (`reason = 'removed'`) before the first attempt, the row is marked `skipped`.
- **Terminal watches (`closed`, `merged`, `expired`):** Terminal alerts are still exported so final lifecycle notifications are never dropped.
- **Ambiguous retry (`attempts > 0`):** Once an attempt has started, retries reconcile idempotently against Wake even if the user ACKed locally afterward.

## Retention, 7-day prune protection, and 30-day bounded outage

- `wake_outbox` has no `ON DELETE CASCADE` from `events` or `deliveries`.
- `Store::prune` protects source `events` referenced by `pending` outbox rows past Alerts' normal 7-day retention window so a multi-week Agent Wake outage never silently deletes undelivered outbox rows.
- Pending rows older than 30 days (`OUTBOX_MAX_AGE`) transition explicitly to `status = 'expired'` with a diagnostic `last_error` recording the expiry reason (and preserving any prior retry error), unblocking source event pruning.
- Settled receipts (`delivered`, `skipped`, `expired`, `failed_permanent`) are retained for 30 days (`OUTBOX_RETENTION`). If a caller requests `events show` for a delivery pruned after local retention whose outbox record remains, Alerts reports `"delivery not found for this consumer (expired after local retention)"`.

## CLI controls and reversible rollback

- `agent-pr-alerts wake status [--json]` — read-only configuration, authority epoch, and outbox counts (never starts the daemon or mutates the database; reports `initialized: false` on uninitialized or pre-v5 databases).
- `agent-pr-alerts wake outbox [--status ...] [--consumer ...] [--limit N] [--json]` — read-only inspection of outbox rows.
- `agent-pr-alerts wake enable [--binary PATH] [--state-dir DIR] [--profile NAME] [--producer NS | --as-producer PROFILE] [--consumer-prefix PREFIX] [--json]` — enables non-waking shadow export.
- `agent-pr-alerts wake disable [--json]` — immediately and reversibly stops new outbox enqueues and background export while leaving Alerts local delivery and existing outbox rows intact.
- `agent-pr-alerts wake drain [--delivery-id ID] [--json]` — immediately attempts due pending rows in source order (ignoring backoff) or replays one `--delivery-id` idempotently. Respects `service stop` pause state.
- `agent-pr-alerts wake rotate-incarnation [--json]` — rotates `store_incarnation` for future deliveries (recommended after restoring an older v5 backup).
