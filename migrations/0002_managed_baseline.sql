CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE targets (id TEXT PRIMARY KEY, target TEXT NOT NULL, generation INTEGER NOT NULL, poll TEXT NOT NULL);
CREATE TABLE aliases (name TEXT NOT NULL, target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE, PRIMARY KEY (name, target_id));
CREATE TABLE watches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id TEXT NOT NULL REFERENCES targets(id), consumer TEXT NOT NULL,
    registered INTEGER NOT NULL, expires INTEGER NOT NULL, until_rule TEXT NOT NULL, groups TEXT NOT NULL,
    reason TEXT, cutoff INTEGER, drain_until INTEGER, ended INTEGER, incomplete INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX active_watch ON watches (target_id, consumer) WHERE ended IS NULL;
CREATE INDEX watch_consumer ON watches (consumer, ended, expires);
CREATE INDEX watch_target ON watches (target_id, ended, expires);
CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id TEXT NOT NULL REFERENCES targets(id), key TEXT NOT NULL, observed INTEGER NOT NULL,
    fact TEXT NOT NULL, UNIQUE (target_id, key)
);
CREATE INDEX event_retention ON events (observed);
CREATE TABLE deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    watch_id INTEGER NOT NULL REFERENCES watches(id), event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    consumer TEXT NOT NULL, acked INTEGER, UNIQUE (watch_id, event_id)
);
CREATE INDEX pending_deliveries ON deliveries (consumer, id) WHERE acked IS NULL;

CREATE TABLE service_control (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    generation INTEGER NOT NULL CHECK (generation > 0),
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
    pause_epoch INTEGER NOT NULL DEFAULT 0 CHECK (pause_epoch >= 0)
);
