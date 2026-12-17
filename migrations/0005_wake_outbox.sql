-- Durable non-waking shadow outbox and authority state for Agent Wake handoff (AW-14).
-- Deliberately omits ON DELETE CASCADE from deliveries/events so the 7-day
-- events retention prune cannot silently drop unsettled outbox entries.
CREATE TABLE wake_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_id INTEGER NOT NULL UNIQUE,
    watch_id INTEGER NOT NULL,
    event_id INTEGER NOT NULL,
    consumer TEXT NOT NULL,
    wake_consumer TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    requested_policy TEXT NOT NULL CHECK (requested_policy IN ('inbox_only')),
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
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
    wake_quarantine_reason TEXT
);
CREATE INDEX wake_outbox_due ON wake_outbox (next_attempt_at, id) WHERE status = 'pending';
CREATE INDEX wake_outbox_consumer ON wake_outbox (consumer, delivery_id);
CREATE INDEX wake_outbox_retention ON wake_outbox (settled_at) WHERE status != 'pending';

CREATE TABLE wake_authority (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    authority TEXT NOT NULL DEFAULT 'alerts' CHECK (authority IN ('alerts')),
    authority_epoch INTEGER NOT NULL DEFAULT 1 CHECK (authority_epoch >= 1),
    freshness_watermark_delivery_id INTEGER NOT NULL DEFAULT 0
        CHECK (freshness_watermark_delivery_id >= 0),
    min_cutover_generation INTEGER NOT NULL DEFAULT 0
        CHECK (min_cutover_generation >= 0)
);
INSERT INTO wake_authority(id) VALUES (1);
