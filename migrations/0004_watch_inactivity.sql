-- Existing registrations cannot distinguish an explicit 7d TTL from the old default.
ALTER TABLE watches ADD COLUMN renew_on_activity INTEGER NOT NULL DEFAULT 0
    CHECK (renew_on_activity IN (0, 1));
