CREATE TABLE wake_consumers (
    consumer TEXT PRIMARY KEY,
    authority TEXT NOT NULL DEFAULT 'alerts' CHECK (authority IN ('alerts', 'wake')),
    authority_epoch INTEGER NOT NULL DEFAULT 1 CHECK (authority_epoch >= 1),
    freshness_watermark_delivery_id INTEGER NOT NULL DEFAULT 0
        CHECK (freshness_watermark_delivery_id >= 0),
    updated_at INTEGER NOT NULL
);

CREATE TABLE wake_outbox_v6 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_id INTEGER NOT NULL UNIQUE,
    watch_id INTEGER NOT NULL,
    event_id INTEGER NOT NULL,
    consumer TEXT NOT NULL,
    wake_consumer TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    requested_policy TEXT NOT NULL
        CHECK (requested_policy IN ('inbox_only', 'wake_if_open')),
    authority_epoch INTEGER NOT NULL DEFAULT 1 CHECK (authority_epoch >= 1),
    payload TEXT NOT NULL,
    status TEXT NOT NULL
        CHECK (status IN ('pending', 'delivered', 'skipped', 'expired', 'failed_permanent')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    settled_at INTEGER,
    last_error TEXT,
    wake_store_incarnation_id TEXT,
    wake_delivery_id INTEGER,
    wake_event_id TEXT,
    wake_canonical_sha256 TEXT,
    wake_effective_policy TEXT,
    wake_duplicate INTEGER CHECK (wake_duplicate IS NULL OR wake_duplicate IN (0, 1)),
    wake_quarantine_reason TEXT,
    ack_sync_status TEXT NOT NULL DEFAULT 'none'
        CHECK (ack_sync_status IN ('none', 'pending', 'synced', 'failed_permanent')),
    ack_sync_attempts INTEGER NOT NULL DEFAULT 0 CHECK (ack_sync_attempts >= 0),
    ack_sync_armed_at INTEGER,
    ack_sync_next_attempt_at INTEGER,
    ack_synced_at INTEGER,
    ack_sync_last_error TEXT
);

INSERT INTO wake_outbox_v6 (
    id, delivery_id, watch_id, event_id, consumer, wake_consumer,
    idempotency_key, requested_policy, authority_epoch, payload, status,
    attempts, next_attempt_at, created_at, updated_at, settled_at, last_error,
    wake_store_incarnation_id, wake_delivery_id, wake_event_id,
    wake_canonical_sha256, wake_effective_policy, wake_duplicate,
    wake_quarantine_reason
)
SELECT
    id, delivery_id, watch_id, event_id, consumer, wake_consumer,
    idempotency_key, requested_policy, 1, payload, status,
    attempts, next_attempt_at, created_at, updated_at, settled_at, last_error,
    wake_store_incarnation_id, wake_delivery_id, wake_event_id,
    wake_canonical_sha256, wake_effective_policy, wake_duplicate,
    wake_quarantine_reason
FROM wake_outbox;

DROP TABLE wake_outbox;
ALTER TABLE wake_outbox_v6 RENAME TO wake_outbox;

CREATE INDEX wake_outbox_due
    ON wake_outbox(next_attempt_at, id)
    WHERE status = 'pending';

CREATE INDEX wake_outbox_consumer
    ON wake_outbox(consumer, status, id);

CREATE INDEX wake_outbox_retention
    ON wake_outbox(settled_at)
    WHERE status != 'pending';

CREATE INDEX wake_outbox_ack_due
    ON wake_outbox(ack_sync_next_attempt_at, id)
    WHERE ack_sync_status = 'pending';

CREATE TABLE wake_authority_v6 (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    authority TEXT NOT NULL DEFAULT 'alerts'
        CHECK (authority IN ('alerts', 'mixed', 'wake')),
    authority_epoch INTEGER NOT NULL DEFAULT 1 CHECK (authority_epoch >= 1),
    freshness_watermark_delivery_id INTEGER NOT NULL DEFAULT 0
        CHECK (freshness_watermark_delivery_id >= 0),
    min_cutover_generation INTEGER NOT NULL DEFAULT 0
        CHECK (min_cutover_generation >= 0)
);

INSERT INTO wake_authority_v6 (
    id, authority, authority_epoch, freshness_watermark_delivery_id, min_cutover_generation
)
SELECT
    id, authority, authority_epoch, freshness_watermark_delivery_id, min_cutover_generation
FROM wake_authority;

DROP TABLE wake_authority;
ALTER TABLE wake_authority_v6 RENAME TO wake_authority;
