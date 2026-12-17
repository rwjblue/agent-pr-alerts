use crate::{
    model::*,
    wake::{self, OutboxCounts, OutboxEntry, OutboxStatus, WakeAuthority, WakeConfig, WakeReceipt},
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, Row, params, types::Type};
use serde::de::DeserializeOwned;
use serde_json::{Value, json as json_value};
use std::path::Path;

pub mod migrations;

pub struct Store(Connection);

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SaveOutcome {
    pub scripts: Vec<i64>,
    pub wake_enqueued: usize,
}

#[derive(Clone, Debug)]
pub enum OutboxAttemptAction {
    Send(OutboxEntry),
    Skipped { entry: OutboxEntry, reason: String },
    Expired { entry: OutboxEntry, reason: String },
    AlreadySettled(OutboxEntry),
    NotFound,
}

pub struct Subscription<'a> {
    pub consumer: &'a str,
    pub ttl: Option<i64>,
    pub until: Until,
    pub groups: &'a [Group],
    pub all_groups: bool,
    pub script: Option<&'a str>,
}

impl<'a> Subscription<'a> {
    pub fn new(consumer: &'a str, ttl: Option<i64>, until: Until, groups: &'a [Group]) -> Self {
        Self {
            consumer,
            ttl,
            until,
            groups,
            all_groups: false,
            script: None,
        }
    }

    pub fn with_explicit_all(mut self, all_groups: bool) -> Self {
        self.all_groups = all_groups;
        self
    }

    pub fn with_script(mut self, path: &'a str) -> Self {
        self.script = Some(path);
        self
    }
}

fn json<T: DeserializeOwned>(row: &Row<'_>, index: usize) -> rusqlite::Result<T> {
    serde_json::from_str(&row.get::<_, String>(index)?)
        .map_err(|e| rusqlite::Error::FromSqlConversionFailure(index, Type::Text, Box::new(e)))
}

const WATCH: &str = "SELECT w.id,t.target,w.consumer,w.registered,w.expires,w.until_rule,w.groups,w.reason,w.drain_until,w.incomplete,t.poll,w.script FROM watches w JOIN targets t ON w.target_id=t.id";

fn watch(row: &Row<'_>) -> rusqlite::Result<Watch> {
    let poll: PollState = json(row, 10)?;
    let failing_checks = poll.failing_checks().map(str::to_owned).collect();
    let target: Target = json(row, 1)?;
    let groups: Vec<Group> = json(row, 6)?;
    let groups = target.kind.effective_groups(&groups).to_vec();
    Ok(Watch {
        id: row.get(0)?,
        target,
        consumer: row.get(2)?,
        script: row.get(11)?,
        registered_at: row.get(3)?,
        expires_at: row.get(4)?,
        until: json(row, 5)?,
        groups,
        end_reason: row.get(7)?,
        finalizing_until: row.get(8)?,
        final_incomplete: row.get(9)?,
        state: poll.state,
        head_sha: poll.head,
        failing_checks,
        last_ok_at: poll.last_ok,
        next_poll_at: poll.next_poll,
        last_error: poll
            .base_error
            .or(poll.ci_error)
            .or(poll.sweep_error)
            .or(poll.hydrate_error),
    })
}

const DELIVERY: &str = "SELECT d.id,d.watch_id,d.event_id,d.consumer,d.acked,t.target,e.observed,e.fact FROM deliveries d JOIN events e ON d.event_id=e.id JOIN targets t ON e.target_id=t.id";

fn delivery(row: &Row<'_>) -> rusqlite::Result<(Delivery, Option<String>)> {
    let target: Target = json(row, 5)?;
    let fact: Fact = json(row, 7)?;
    Ok((
        Delivery {
            version: 1,
            id: row.get(0)?,
            watch_id: row.get(1)?,
            event_id: row.get(2)?,
            consumer: row.get(3)?,
            acked: row.get::<_, Option<i64>>(4)?.is_some(),
            target_url: target.url(),
            target,
            observed_at: row.get(6)?,
            kind: fact.kind,
            source_at: fact.source_at,
            details: fact.details,
        },
        fact.node_id,
    ))
}

const OUTBOX: &str = "SELECT id,delivery_id,watch_id,event_id,consumer,wake_consumer,idempotency_key,requested_policy,payload,status,attempts,next_attempt_at,created_at,updated_at,settled_at,last_error,wake_store_incarnation_id,wake_delivery_id,wake_event_id,wake_canonical_sha256,wake_effective_policy,wake_duplicate,wake_quarantine_reason FROM wake_outbox";

fn outbox_entry(row: &Row<'_>) -> rusqlite::Result<OutboxEntry> {
    let status_text: String = row.get(9)?;
    let status = OutboxStatus::from_sql(&status_text)
        .map_err(|e| rusqlite::Error::FromSqlConversionFailure(9, Type::Text, e.into()))?;
    Ok(OutboxEntry {
        id: row.get(0)?,
        delivery_id: row.get(1)?,
        watch_id: row.get(2)?,
        event_id: row.get(3)?,
        consumer: row.get(4)?,
        wake_consumer: row.get(5)?,
        idempotency_key: row.get(6)?,
        requested_policy: row.get(7)?,
        payload: json(row, 8)?,
        status,
        attempts: row.get(10)?,
        next_attempt_at: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
        settled_at: row.get(14)?,
        last_error: row.get(15)?,
        wake_store_incarnation_id: row.get(16)?,
        wake_delivery_id: row.get(17)?,
        wake_event_id: row.get(18)?,
        wake_canonical_sha256: row.get(19)?,
        wake_effective_policy: row.get(20)?,
        wake_duplicate: row.get::<_, Option<i64>>(21)?.map(|v| v != 0),
        wake_quarantine_reason: row.get(22)?,
    })
}

fn store_incarnation_from(db: &Connection) -> Result<String> {
    db.query_row(
        "SELECT value FROM metadata WHERE key='store_incarnation'",
        [],
        |r| r.get(0),
    )
    .context("missing persisted store_incarnation")
}

fn wake_config_from(db: &Connection) -> Result<WakeConfig> {
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM metadata WHERE key='wake_export_config'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    match raw {
        Some(text) => {
            let cfg: WakeConfig =
                serde_json::from_str(&text).context("parse saved wake_export_config")?;
            cfg.validate()?;
            Ok(cfg)
        }
        None => Ok(WakeConfig::default()),
    }
}

fn wake_authority_from(db: &Connection) -> Result<WakeAuthority> {
    db.query_row(
        "SELECT authority, authority_epoch, freshness_watermark_delivery_id, min_cutover_generation
         FROM wake_authority WHERE id=1",
        [],
        |r| {
            Ok(WakeAuthority {
                authority: r.get(0)?,
                authority_epoch: r.get(1)?,
                freshness_watermark_delivery_id: r.get(2)?,
                min_cutover_generation: r.get(3)?,
            })
        },
    )
    .context("read wake_authority record")
}

fn outbox_counts_from(db: &Connection) -> Result<OutboxCounts> {
    let mut stmt = db.prepare("SELECT status, COUNT(*) FROM wake_outbox GROUP BY status")?;
    let mut counts = OutboxCounts::default();
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
    for row in rows {
        let (status, count) = row?;
        match status.as_str() {
            "pending" => counts.pending = count,
            "delivered" => counts.delivered = count,
            "skipped" => counts.skipped = count,
            "expired" => counts.expired = count,
            "failed_permanent" => counts.failed_permanent = count,
            _ => {}
        }
    }
    Ok(counts)
}

fn outbox_list_from(
    db: &Connection,
    status: Option<OutboxStatus>,
    to: Option<&str>,
    limit: u32,
) -> Result<Vec<OutboxEntry>> {
    if let Some(to) = to {
        consumer(to)?;
    }
    let status_str = status.map(OutboxStatus::as_str);
    let mut stmt = db.prepare(&format!(
        "{OUTBOX} WHERE (?1 IS NULL OR status=?1) AND (?2 IS NULL OR consumer=?2) ORDER BY id ASC LIMIT ?3"
    ))?;
    Ok(stmt
        .query_map(params![status_str, to, limit.clamp(1, 100)], outbox_entry)?
        .collect::<rusqlite::Result<_>>()?)
}

fn wake_status_from(db: &Connection) -> Result<Value> {
    let config = wake_config_from(db)?;
    let authority = wake_authority_from(db)?;
    let store_incarnation = store_incarnation_from(db)?;
    let counts = outbox_counts_from(db)?;
    Ok(json_value!({
        "enabled": config.enabled,
        "policy_ceiling": wake::HARD_POLICY,
        "store_incarnation": store_incarnation,
        "config": config,
        "authority": authority,
        "counts": counts,
    }))
}

impl Store {
    #[cfg(test)]
    pub fn open(path: &Path) -> Result<Self> {
        let path = path
            .parent()
            .context("no test database directory")?
            .canonicalize()?
            .join(path.file_name().context("no test database name")?);
        Self::open_managed(&path, crate::protocol::generation())
    }

    pub(crate) fn open_managed(path: &Path, generation: i64) -> Result<Self> {
        Ok(Self(migrations::open(path, generation)?))
    }

    pub(crate) fn control(&self) -> Result<migrations::Control> {
        Ok(migrations::control(&self.0)?)
    }

    pub(crate) fn set_pause(&self, paused: bool) -> Result<migrations::Control> {
        Ok(migrations::set_pause(&self.0, paused)?)
    }

    pub(crate) fn read_inbox(
        db: Connection,
        to: &str,
        after: i64,
        limit: u32,
        history: bool,
    ) -> Result<Vec<Delivery>> {
        // Validate the same SQLite snapshot the cursor query will read. The daemon
        // can migrate after the caller's initial saved-state check.
        let tx = db.unchecked_transaction()?;
        let rows = if migrations::inspect(&tx, i64::MAX)?.is_some() {
            Self::inbox_from(&tx, to, after, limit, history)?
        } else {
            Vec::new()
        };
        tx.commit()?;
        Ok(rows)
    }

    pub(crate) fn read_snapshot(
        db: Connection,
        to: &str,
        at: i64,
        after: Option<i64>,
    ) -> Result<InboxSnapshot> {
        Self(db).snapshot(to, at, after)
    }

    pub(crate) fn read_wake_status(db: Connection) -> Result<Option<Value>> {
        let tx = db.unchecked_transaction()?;
        let status = if migrations::inspect(&tx, i64::MAX)?.is_some()
            && migrations::version(&tx)? >= wake::SCHEMA
        {
            Some(wake_status_from(&tx)?)
        } else {
            None
        };
        tx.commit()?;
        Ok(status)
    }

    pub(crate) fn read_wake_outbox(
        db: Connection,
        status: Option<OutboxStatus>,
        to: Option<&str>,
        limit: u32,
    ) -> Result<Vec<OutboxEntry>> {
        let tx = db.unchecked_transaction()?;
        let rows = if migrations::inspect(&tx, i64::MAX)?.is_some()
            && migrations::version(&tx)? >= wake::SCHEMA
        {
            outbox_list_from(&tx, status, to, limit)?
        } else {
            Vec::new()
        };
        tx.commit()?;
        Ok(rows)
    }

    pub fn store_incarnation(&self) -> Result<String> {
        store_incarnation_from(&self.0)
    }

    pub fn rotate_store_incarnation(&mut self) -> Result<Value> {
        let next = wake::new_store_incarnation()?;
        let tx = self.0.transaction()?;
        let previous = store_incarnation_from(&tx)?;
        tx.execute(
            "INSERT INTO metadata(key, value) VALUES ('store_incarnation', ?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [&next],
        )?;
        let mut status = wake_status_from(&tx)?;
        status["previous_store_incarnation"] = Value::String(previous);
        tx.commit()?;
        Ok(status)
    }

    pub fn wake_config(&self) -> Result<WakeConfig> {
        wake_config_from(&self.0)
    }

    pub fn wake_authority(&self) -> Result<WakeAuthority> {
        wake_authority_from(&self.0)
    }

    pub fn wake_status(&self) -> Result<Value> {
        wake_status_from(&self.0)
    }

    pub fn outbox_counts(&self) -> Result<OutboxCounts> {
        outbox_counts_from(&self.0)
    }

    pub fn has_active_wake_outbox(&self) -> Result<bool> {
        Ok(self.wake_config()?.enabled
            && !self.control()?.paused
            && self.outbox_counts()?.pending > 0)
    }

    pub fn outbox_list(
        &self,
        status: Option<OutboxStatus>,
        to: Option<&str>,
        limit: u32,
    ) -> Result<Vec<OutboxEntry>> {
        outbox_list_from(&self.0, status, to, limit)
    }

    pub fn set_wake_config(&mut self, config: &WakeConfig, at: i64) -> Result<Value> {
        config.validate()?;
        let tx = self.0.transaction()?;
        let prior = wake_config_from(&tx)?;
        tx.execute(
            "INSERT INTO metadata(key, value) VALUES ('wake_export_config', ?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [serde_json::to_string(config)?],
        )?;
        if !prior.enabled && config.enabled {
            // Freeze a producer-side freshness watermark on enablement so pre-existing
            // historical deliveries are never retroactively treated as fresh wakes.
            tx.execute(
                "UPDATE wake_authority
                 SET freshness_watermark_delivery_id = MAX(
                     freshness_watermark_delivery_id,
                     COALESCE((SELECT MAX(id) FROM deliveries), 0)
                 )
                 WHERE id = 1",
                [],
            )?;
        }
        if config.enabled && *config != prior {
            // When an operator enables or updates the Wake target (e.g. fixing a
            // broken binary path), make backed-off pending rows immediately eligible.
            tx.execute(
                "UPDATE wake_outbox
                 SET next_attempt_at = MIN(next_attempt_at, ?1)
                 WHERE status='pending'",
                [at],
            )?;
        }
        let status = wake_status_from(&tx)?;
        tx.commit()?;
        Ok(status)
    }

    pub fn due_outbox(
        &self,
        at: i64,
        ignore_backoff: bool,
        limit: u32,
    ) -> Result<Vec<OutboxEntry>> {
        let mut stmt = self.0.prepare(&format!(
            "{OUTBOX} WHERE status='pending' AND (?1 OR next_attempt_at<=?2) ORDER BY id ASC LIMIT ?3"
        ))?;
        Ok(stmt
            .query_map(
                params![ignore_backoff, at, limit.clamp(1, 100)],
                outbox_entry,
            )?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn next_outbox_due(&self) -> Result<Option<i64>> {
        Ok(self
            .0
            .query_row(
                "SELECT MIN(next_attempt_at) FROM wake_outbox WHERE status='pending'",
                [],
                |r| r.get(0),
            )
            .optional()?
            .flatten())
    }

    pub fn outbox_by_delivery(&self, delivery_id: i64) -> Result<Option<OutboxEntry>> {
        Ok(self
            .0
            .query_row(
                &format!("{OUTBOX} WHERE delivery_id=?1"),
                [delivery_id],
                outbox_entry,
            )
            .optional()?)
    }

    /// Atomically evaluate pre-export ACK / removed-watch / outage-expiry gates and record
    /// an export attempt before spawning `agent-wake` outside the SQLite lock.
    pub fn prepare_outbox_attempt(
        &mut self,
        outbox_id: i64,
        at: i64,
        force_republish: bool,
    ) -> Result<OutboxAttemptAction> {
        let tx = self.0.transaction()?;
        let Some(entry) = tx
            .query_row(&format!("{OUTBOX} WHERE id=?1"), [outbox_id], outbox_entry)
            .optional()?
        else {
            return Ok(OutboxAttemptAction::NotFound);
        };
        if !force_republish {
            if entry.status != OutboxStatus::Pending {
                tx.commit()?;
                return Ok(OutboxAttemptAction::AlreadySettled(entry));
            }
            if entry.created_at < at - wake::OUTBOX_MAX_AGE {
                let reason = "outbox retention exceeded before Agent Wake accepted delivery";
                let error = match entry.last_error.as_deref().filter(|s| !s.is_empty()) {
                    Some(prev) => format!("{reason} (last error: {prev})"),
                    None => reason.into(),
                };
                tx.execute(
                    "UPDATE wake_outbox
                     SET status='expired', settled_at=?2, updated_at=?2, last_error=?3
                     WHERE id=?1",
                    params![outbox_id, at, error],
                )?;
                let updated =
                    tx.query_row(&format!("{OUTBOX} WHERE id=?1"), [outbox_id], outbox_entry)?;
                tx.commit()?;
                return Ok(OutboxAttemptAction::Expired {
                    entry: updated,
                    reason: error,
                });
            }
            // Only skip on pre-export ACK or explicit watch removal when no prior
            // attempt could have reached Agent Wake (attempts == 0). If attempts > 0,
            // a prior send may have committed in Wake before a crash/lost reply, so
            // retry idempotently with the same key to reconcile the durable receipt.
            if entry.attempts == 0 {
                let live: Option<(Option<i64>, Option<String>)> = tx
                    .query_row(
                        "SELECT d.acked, w.reason FROM deliveries d JOIN watches w ON w.id=d.watch_id WHERE d.id=?1",
                        [entry.delivery_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                match live {
                    None => {
                        let reason = "source delivery expired before export";
                        tx.execute(
                            "UPDATE wake_outbox SET status='expired', settled_at=?2, updated_at=?2, last_error=?3 WHERE id=?1",
                            params![outbox_id, at, reason],
                        )?;
                        let updated = tx.query_row(
                            &format!("{OUTBOX} WHERE id=?1"),
                            [outbox_id],
                            outbox_entry,
                        )?;
                        tx.commit()?;
                        return Ok(OutboxAttemptAction::Expired {
                            entry: updated,
                            reason: reason.into(),
                        });
                    }
                    Some((Some(_), _)) => {
                        let reason = "delivery acknowledged before export";
                        tx.execute(
                            "UPDATE wake_outbox SET status='skipped', settled_at=?2, updated_at=?2, last_error=?3 WHERE id=?1",
                            params![outbox_id, at, reason],
                        )?;
                        let updated = tx.query_row(
                            &format!("{OUTBOX} WHERE id=?1"),
                            [outbox_id],
                            outbox_entry,
                        )?;
                        tx.commit()?;
                        return Ok(OutboxAttemptAction::Skipped {
                            entry: updated,
                            reason: reason.into(),
                        });
                    }
                    Some((None, Some(reason))) if reason == "removed" => {
                        let note = "watch removed before export";
                        tx.execute(
                            "UPDATE wake_outbox SET status='skipped', settled_at=?2, updated_at=?2, last_error=?3 WHERE id=?1",
                            params![outbox_id, at, note],
                        )?;
                        let updated = tx.query_row(
                            &format!("{OUTBOX} WHERE id=?1"),
                            [outbox_id],
                            outbox_entry,
                        )?;
                        tx.commit()?;
                        return Ok(OutboxAttemptAction::Skipped {
                            entry: updated,
                            reason: note.into(),
                        });
                    }
                    Some((None, _)) => {}
                }
            }
        }
        let next_attempts = entry.attempts + 1;
        let next_retry = at + wake::backoff_seconds(next_attempts);
        if entry.status == OutboxStatus::Pending {
            tx.execute(
                "UPDATE wake_outbox SET attempts=?2, next_attempt_at=?3, updated_at=?4 WHERE id=?1",
                params![outbox_id, next_attempts, next_retry, at],
            )?;
        } else {
            tx.execute(
                "UPDATE wake_outbox SET attempts=?2, updated_at=?3 WHERE id=?1",
                params![outbox_id, next_attempts, at],
            )?;
        }
        let updated = tx.query_row(&format!("{OUTBOX} WHERE id=?1"), [outbox_id], outbox_entry)?;
        tx.commit()?;
        Ok(OutboxAttemptAction::Send(updated))
    }

    /// Record durable acceptance from Agent Wake without modifying `deliveries.acked`.
    pub fn record_outbox_delivered(
        &mut self,
        outbox_id: i64,
        receipt: &WakeReceipt,
        at: i64,
    ) -> Result<OutboxEntry> {
        let tx = self.0.transaction()?;
        tx.execute(
            "UPDATE wake_outbox
             SET status='delivered',
                 settled_at=COALESCE(settled_at, ?2),
                 updated_at=?2,
                 last_error=NULL,
                 wake_store_incarnation_id=?3,
                 wake_delivery_id=?4,
                 wake_event_id=?5,
                 wake_canonical_sha256=?6,
                 wake_effective_policy=?7,
                 wake_duplicate=?8,
                 wake_quarantine_reason=?9
             WHERE id=?1",
            params![
                outbox_id,
                at,
                receipt.store_incarnation_id,
                receipt.delivery_id,
                receipt.event_id,
                receipt.canonical_sha256,
                receipt.effective_policy,
                i64::from(receipt.duplicate),
                receipt.quarantine_reason,
            ],
        )?;
        let updated = tx.query_row(&format!("{OUTBOX} WHERE id=?1"), [outbox_id], outbox_entry)?;
        tx.commit()?;
        Ok(updated)
    }

    pub fn record_outbox_retryable(&mut self, outbox_id: i64, error: &str, at: i64) -> Result<()> {
        let tx = self.0.transaction()?;
        let attempts: Option<i64> = tx
            .query_row(
                "SELECT attempts FROM wake_outbox WHERE id=?1 AND status='pending'",
                [outbox_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(attempts) = attempts {
            let next_retry = at + wake::backoff_seconds(attempts);
            tx.execute(
                "UPDATE wake_outbox
                 SET last_error=?2, updated_at=?3, next_attempt_at=?4
                 WHERE id=?1 AND status='pending'",
                params![outbox_id, error, at, next_retry],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn record_outbox_permanent_failure(
        &mut self,
        outbox_id: i64,
        error: &str,
        at: i64,
    ) -> Result<()> {
        let tx = self.0.transaction()?;
        tx.execute(
            "UPDATE wake_outbox
             SET status='failed_permanent', settled_at=?2, updated_at=?2, last_error=?3
             WHERE id=?1 AND status='pending'",
            params![outbox_id, at, error],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn bind_actor(&mut self, actor: &str) -> Result<()> {
        let tx = self.0.transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO metadata VALUES ('github_actor', ?1)",
            [actor],
        )?;
        let saved: String = tx.query_row(
            "SELECT value FROM metadata WHERE key='github_actor'",
            [],
            |r| r.get(0),
        )?;
        ensure!(
            saved == actor,
            "this state directory belongs to another GitHub account; use a different AGENT_PR_ALERTS_STATE_DIR"
        );
        tx.commit()?;
        Ok(())
    }

    pub fn expire(&self, at: i64) -> Result<bool> {
        Ok(self.0.execute(
            "UPDATE watches SET ended=?1, incomplete=(drain_until IS NOT NULL), drain_until=NULL, reason=COALESCE(reason,'expired')
             WHERE ended IS NULL AND (expires<=?1 OR drain_until<=?1)", [at],
        )? > 0)
    }

    pub fn prune(&mut self, at: i64) -> Result<()> {
        let tx = self.0.transaction()?;
        let outbox_expire_cutoff = at - wake::OUTBOX_MAX_AGE;
        tx.execute(
            "UPDATE wake_outbox
             SET status='expired',
                 settled_at=?1,
                 updated_at=?1,
                 last_error=CASE
                     WHEN last_error IS NULL OR last_error=''
                         THEN 'outbox retention exceeded before Agent Wake accepted delivery'
                     ELSE 'outbox retention exceeded before Agent Wake accepted delivery (last error: ' || last_error || ')'
                 END
             WHERE status='pending' AND created_at<?2",
            params![at, outbox_expire_cutoff],
        )?;
        let cutoff = at - DELIVERY_RETENTION;
        // Protect source events (and their cascaded deliveries, watches, and targets)
        // from the 7-day prune while an unsettled Wake outbox entry still references them.
        tx.execute(
            "DELETE FROM events
             WHERE observed<?1
               AND id NOT IN (
                   SELECT d.event_id
                   FROM deliveries d
                   JOIN wake_outbox o ON o.delivery_id=d.id
                   WHERE o.status='pending'
               )",
            [cutoff],
        )?;
        tx.execute(
            "DELETE FROM watches WHERE ended<?1 AND id NOT IN (SELECT watch_id FROM deliveries)",
            [cutoff],
        )?;
        tx.execute("DELETE FROM targets WHERE id NOT IN (SELECT target_id FROM watches) AND id NOT IN (SELECT target_id FROM events)", [])?;
        let settled_cutoff = at - wake::OUTBOX_RETENTION;
        tx.execute(
            "DELETE FROM wake_outbox WHERE status!='pending' AND settled_at IS NOT NULL AND settled_at<?1",
            [settled_cutoff],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn add(
        &mut self,
        target: &Target,
        alias: &str,
        subscription: Subscription<'_>,
        at: i64,
    ) -> Result<Watch> {
        let Subscription {
            consumer: to,
            ttl,
            until,
            groups,
            all_groups,
            script,
        } = subscription;
        let renew_on_activity = target.is_pull() && ttl.is_none();
        let ttl = ttl.unwrap_or(MAX_TTL);
        consumer(to)?;
        ensure!(
            (1..=MAX_TTL).contains(&ttl),
            "watch duration must be between 1s and 7d"
        );
        ensure!(
            until != Until::Merged || target.is_pull(),
            "--until merged is only valid for pull requests"
        );
        ensure!(
            target.commit_sha().is_none() || (until == Until::Expiry && groups == [Group::Ci]),
            "commit watches are CI-only and end at expiry or removal"
        );
        ensure!(
            !all_groups || groups.is_empty(),
            "use --events all by itself, not with other event groups"
        );
        let allowed = target.kind.event_groups();
        let unsupported: Vec<_> = groups
            .iter()
            .copied()
            .filter(|group| !allowed.contains(group))
            .collect();
        ensure!(
            unsupported.is_empty(),
            "event groups not supported for {}: {}; allowed groups: {} (or all)",
            target.url(),
            group_names(&unsupported),
            group_names(allowed),
        );
        self.expire(at)?;
        let tx = self.0.transaction()?;
        let active: i64 = tx.query_row(
            "SELECT COUNT(*) FROM watches WHERE target_id=?1 AND ended IS NULL",
            [&target.id],
            |r| r.get(0),
        )?;
        if active == 0 {
            let total: i64 = tx.query_row(
                "SELECT COUNT(DISTINCT target_id) FROM watches WHERE ended IS NULL",
                [],
                |r| r.get(0),
            )?;
            ensure!(
                total < 100,
                "this service already watches 100 distinct targets"
            );
            tx.execute("INSERT INTO targets VALUES (?1,?2,1,?3) ON CONFLICT(id) DO UPDATE SET target=excluded.target,poll=excluded.poll,generation=generation+1", params![target.id, serde_json::to_string(target)?, serde_json::to_string(&PollState::fresh(at))?])?;
        } else {
            tx.execute(
                "UPDATE targets SET target=?2 WHERE id=?1",
                params![target.id, serde_json::to_string(target)?],
            )?;
        }
        for name in [alias, &target.selector().key()] {
            tx.execute(
                "INSERT OR IGNORE INTO aliases VALUES (?1, ?2)",
                params![name, target.id],
            )?;
        }
        let existing: Option<(i64, Option<String>, Vec<Group>)> = tx.query_row(
            "SELECT id,script,groups FROM watches WHERE target_id=?1 AND consumer=?2 AND ended IS NULL AND reason IS NULL",
            params![target.id,to], |r| Ok((r.get(0)?, r.get(1)?, json(r, 2)?)),
        ).optional()?;
        let id = if let Some((id, saved_script, saved_groups)) = existing {
            ensure!(
                saved_script.as_deref() == script,
                "this consumer already has a watch with a different recipient"
            );
            // An omitted filter leaves this watch alone; explicit `all` stores
            // the empty default marker. Keep its lifetime and deliveries intact.
            if (all_groups || !groups.is_empty()) && groups != saved_groups {
                tx.execute(
                    "UPDATE watches SET groups=?2 WHERE id=?1",
                    params![id, serde_json::to_string(groups)?],
                )?;
            }
            id
        } else {
            // An explicit new registration can replace a draining watch without dropping its inbox.
            tx.execute("UPDATE watches SET ended=?3, drain_until=NULL, incomplete=1 WHERE target_id=?1 AND consumer=?2 AND ended IS NULL AND reason IS NOT NULL", params![target.id,to,at])?;
            tx.execute("INSERT INTO watches(target_id,consumer,registered,expires,until_rule,groups,script,renew_on_activity) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)", params![target.id,to,at,at+ttl,serde_json::to_string(&until)?,serde_json::to_string(groups)?,script,renew_on_activity])?;
            tx.last_insert_rowid()
        };
        let item = tx.query_row(&format!("{WATCH} WHERE w.id=?1"), [id], watch)?;
        tx.commit()?;
        Ok(item)
    }

    pub fn list(&self, to: &str, history: bool) -> Result<Vec<Watch>> {
        consumer(to)?;
        let mut stmt = self.0.prepare(&format!(
            "{WATCH} WHERE w.consumer=?1 AND (?2 OR w.ended IS NULL) ORDER BY w.id DESC LIMIT 500"
        ))?;
        Ok(stmt
            .query_map(params![to, history], watch)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn remove(&self, selector: &str, to: &str, at: i64) -> Result<bool> {
        consumer(to)?;
        let id = if let Ok(id) = selector.parse::<i64>() {
            Some(id)
        } else {
            let selector: Selector = selector.parse()?;
            let mut stmt = self.0.prepare("SELECT w.id,t.target FROM watches w JOIN aliases a ON a.target_id=w.target_id JOIN targets t ON t.id=w.target_id WHERE a.name=?1 AND w.consumer=?2 AND w.ended IS NULL")?;
            let matches = stmt
                .query_map(params![selector.key(), to], |r| {
                    Ok((r.get::<_, i64>(0)?, json::<Target>(r, 1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut ids = matches
                .into_iter()
                .filter(|(_, t)| {
                    !matches!(
                        selector.selection,
                        Selection::Numbered {
                            kind: Some(Resource::Pull),
                            ..
                        }
                    ) || t.is_pull()
                })
                .map(|(id, _)| id);
            let id = ids.next();
            ensure!(
                ids.next().is_none(),
                "more than one saved target matches; remove by watch ID"
            );
            id
        };
        let Some(id) = id else { return Ok(false) };
        Ok(self.0.execute("UPDATE watches SET ended=?3, reason='removed', drain_until=NULL WHERE id=?1 AND consumer=?2 AND ended IS NULL", params![id,to,at])? > 0)
    }

    pub fn jobs(&self, at: i64) -> Result<Vec<Job>> {
        let mut stmt = self.0.prepare("SELECT t.target,t.generation,t.poll,MAX(w.reason IS NULL),MAX(w.drain_until IS NOT NULL),MIN(w.registered)
            FROM targets t JOIN watches w ON w.target_id=t.id WHERE w.ended IS NULL AND w.expires>?1 AND (w.drain_until IS NULL OR w.drain_until>?1) GROUP BY t.id")?;
        Ok(stmt
            .query_map([at], |r| {
                let poll: PollState = json(r, 2)?;
                let finalizing: bool = r.get(4)?;
                let live = r.get::<_, bool>(3)?
                    || (finalizing && (poll.timeline.is_some() || poll.base_error.is_some()));
                Ok(Job {
                    target: json(r, 0)?,
                    generation: r.get(1)?,
                    poll,
                    live,
                    finalizing,
                    registered_at: r.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn active(&self, to: Option<&str>, at: i64) -> Result<i64> {
        Ok(self.0.query_row("SELECT COUNT(*) FROM watches WHERE (?1 IS NULL OR consumer=?1) AND ended IS NULL AND expires>?2 AND (drain_until IS NULL OR drain_until>?2)", params![to,at], |r| r.get(0))?)
    }

    pub fn inbox(&self, to: &str, after: i64, limit: u32, history: bool) -> Result<Vec<Delivery>> {
        Self::inbox_from(&self.0, to, after, limit, history)
    }

    fn inbox_from(
        db: &Connection,
        to: &str,
        after: i64,
        limit: u32,
        history: bool,
    ) -> Result<Vec<Delivery>> {
        consumer(to)?;
        let mut stmt = db.prepare(&format!("{DELIVERY} WHERE d.consumer=?1 AND d.id>?2 AND (?3 OR d.acked IS NULL) ORDER BY d.id LIMIT ?4"))?;
        Ok(stmt
            .query_map(params![to, after, history, limit.clamp(1, 100)], |r| {
                Ok(delivery(r)?.0)
            })?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn unread(&self, to: &str) -> Result<i64> {
        consumer(to)?;
        Ok(self.0.query_row(
            "SELECT COUNT(*) FROM deliveries WHERE consumer=?1 AND acked IS NULL",
            [to],
            |r| r.get(0),
        )?)
    }

    pub fn snapshot(&self, to: &str, at: i64, after: Option<i64>) -> Result<InboxSnapshot> {
        consumer(to)?;
        ensure!(
            after.is_none_or(|id| id >= 0),
            "cursor must not be negative"
        );
        // Counts and the cursor must describe the same read, even if a poll commits in between.
        let tx = self.0.unchecked_transaction()?;
        ensure!(
            migrations::version(&tx)? == migrations::SCHEMA,
            "unsupported snapshot schema"
        );
        let paused = migrations::control(&tx)?.paused;
        let (unread, latest): (i64, i64) = tx.query_row(
            "SELECT COUNT(*), COALESCE(MAX(id), 0) FROM deliveries WHERE consumer=?1 AND acked IS NULL",
            [to],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let active_watches = self.active(Some(to), at)?;
        let new_unread = match after {
            Some(cursor) if latest > cursor => tx.query_row(
                "SELECT COUNT(*) FROM deliveries WHERE consumer=?1 AND acked IS NULL AND id>?2",
                params![to, cursor],
                |r| r.get(0),
            )?,
            _ => 0,
        };
        tx.commit()?;
        Ok(InboxSnapshot {
            unread,
            active_watches,
            cursor: latest.max(after.unwrap_or_default()),
            new_unread,
            paused,
        })
    }

    pub fn show(&self, id: i64, to: &str) -> Result<(Delivery, Option<String>)> {
        consumer(to)?;
        if let Some(found) = self
            .0
            .query_row(
                &format!("{DELIVERY} WHERE d.id=?1 AND d.consumer=?2"),
                params![id, to],
                delivery,
            )
            .optional()?
        {
            return Ok(found);
        }
        let expired: bool = self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM wake_outbox WHERE delivery_id=?1 AND consumer=?2)",
            params![id, to],
            |r| r.get(0),
        )?;
        if expired {
            bail!("delivery not found for this consumer (expired after local retention)");
        }
        bail!("delivery not found for this consumer")
    }

    pub fn ack(&self, ids: &[i64], to: &str, at: i64) -> Result<()> {
        consumer(to)?;
        ensure!(
            !ids.is_empty() && ids.len() <= 100,
            "ack expects 1–100 delivery IDs"
        );
        let tx = self.0.unchecked_transaction()?;
        for id in ids {
            ensure!(
                tx.execute(
                    "UPDATE deliveries SET acked=COALESCE(acked,?3) WHERE id=?1 AND consumer=?2",
                    params![id, to, at]
                )? > 0,
                "delivery {id} not found for this consumer"
            );
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn script_pending(&self, id: i64) -> Result<bool> {
        Ok(self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM deliveries d JOIN watches w ON w.id=d.watch_id
             WHERE d.id=?1 AND d.acked IS NULL AND w.script IS NOT NULL AND w.reason IS NOT 'removed')",
            [id], |row| row.get(0),
        )?)
    }

    /// Check manual ACK and removal before preparing input. A terminal watch can
    /// still deliver its closing event after its last poll retires it.
    pub(crate) fn script_delivery(&self, id: i64) -> Result<Option<(String, Delivery)>> {
        let recipient = self.0.query_row(
            "SELECT w.script,d.consumer FROM deliveries d JOIN watches w ON w.id=d.watch_id
             WHERE d.id=?1 AND d.acked IS NULL AND w.script IS NOT NULL AND w.reason IS NOT 'removed'",
            [id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        ).optional()?;
        recipient
            .map(|(path, to)| self.show(id, &to).map(|(item, _)| (path, item)))
            .transpose()
    }

    pub fn has_fact(&self, target: &str, key: &str) -> Result<bool> {
        Ok(self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM events WHERE target_id=?1 AND key=?2)",
            params![target, key],
            |r| r.get(0),
        )?)
    }

    /// Commit the observed facts and the corresponding checkpoint together. All network reads
    /// happen before this transaction; a failed page never advances its checkpoint.
    pub fn save(
        &mut self,
        job: &Job,
        mut facts: Vec<Fact>,
        terminal_state: Option<(State, i64)>,
        finish_sweep: bool,
        at: i64,
    ) -> Result<SaveOutcome> {
        self.expire(at)?;
        let tx = self.0.transaction()?;
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM targets WHERE id=?1 AND generation=?2)",
            params![job.target.id, job.generation],
            |row| row.get::<_, bool>(0),
        )? {
            return Ok(SaveOutcome::default());
        }
        let wake_config = wake_config_from(&tx)?;
        let store_incarnation = if wake_config.enabled {
            Some(store_incarnation_from(&tx)?)
        } else {
            None
        };
        let mut scripts = Vec::new();
        let mut wake_enqueued = 0usize;
        let mut start_final_sweep = false;
        // On the same provider timestamp, order content before a terminal state change.
        facts.sort_by_key(|f| (f.source_at.unwrap_or(at), f.kind.terminal().is_some()));
        let items = {
            let mut stmt = tx.prepare("SELECT id,consumer,registered,expires,until_rule,groups,cutoff,script IS NOT NULL,renew_on_activity FROM watches WHERE target_id=?1 AND ended IS NULL ORDER BY id")?;
            stmt.query_map([&job.target.id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    json::<Until>(r, 4)?,
                    json::<Vec<Group>>(r, 5)?,
                    r.get::<_, Option<i64>>(6)?,
                    r.get::<_, bool>(7)?,
                    r.get::<_, bool>(8)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut new_events = Vec::new();
        for fact in &facts {
            if !items.iter().any(|(_, _, start, expires, ..)| {
                (*start..*expires).contains(&fact.source_at.unwrap_or(at))
            }) {
                continue;
            }
            if tx.execute(
                "INSERT OR IGNORE INTO events(target_id,key,observed,fact) VALUES (?1,?2,?3,?4)",
                params![job.target.id, fact.key, at, serde_json::to_string(fact)?],
            )? > 0
            {
                new_events.push((fact, tx.last_insert_rowid()));
            }
        }
        for (
            id,
            watch_consumer,
            start,
            expiry,
            until,
            groups,
            prior_cutoff,
            scripted,
            renew_on_activity,
        ) in items
        {
            let terminal = if prior_cutoff.is_some() {
                None
            } else {
                facts
                    .iter()
                    .filter_map(|f| Some((f.kind.terminal()?, f.source_at.unwrap_or(at))))
                    .chain(job.poll.pending_terminals.iter().copied())
                    .filter(|(state, t)| *t >= start && until.stops(*state))
                    .min_by_key(|(_, t)| *t)
                    .or_else(|| terminal_state.filter(|(s, _)| until.stops(*s)))
            };
            let cutoff = prior_cutoff.or_else(|| terminal.map(|(_, t)| t));
            let mut next_expiry = expiry;
            let groups = job.target.kind.effective_groups(&groups);
            for &(fact, event) in &new_events {
                let activity_at = fact.source_at.unwrap_or(at);
                if activity_at < start
                    || activity_at >= expiry
                    || cutoff.is_some_and(|cut| activity_at > cut)
                {
                    continue;
                }
                // Real PR activity counts even when this watch filters out the alert.
                // A watch that's stopping keeps its original final-sweep deadline.
                if renew_on_activity && cutoff.is_none() {
                    next_expiry = next_expiry.max(activity_at.min(at) + MAX_TTL);
                }
                if groups.contains(&fact.kind.group()) {
                    let inserted = tx.execute("INSERT OR IGNORE INTO deliveries(watch_id,event_id,consumer) SELECT w.id,?2,w.consumer FROM watches w WHERE w.id=?1", params![id,event])?;
                    if inserted > 0 {
                        let delivery_id = tx.last_insert_rowid();
                        if scripted {
                            scripts.push(delivery_id);
                        } else if let Some(incarnation) = &store_incarnation {
                            let wake_consumer = wake::shadow_consumer(
                                &wake_config.consumer_prefix,
                                &watch_consumer,
                            )?;
                            let idem_key =
                                wake::idempotency_key(incarnation, delivery_id, &wake_consumer);
                            let payload = wake::build_event_payload(wake::PayloadContext {
                                store_incarnation: incarnation,
                                delivery_id,
                                watch_id: id,
                                event_id: event,
                                consumer: &watch_consumer,
                                target: &job.target,
                                fact,
                                observed_at: at,
                            });
                            let queued = tx.execute(
                                "INSERT OR IGNORE INTO wake_outbox(
                                     delivery_id, watch_id, event_id, consumer, wake_consumer,
                                     idempotency_key, requested_policy, payload, status,
                                     attempts, next_attempt_at, created_at, updated_at
                                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'pending',0,?9,?9,?9)",
                                params![
                                    delivery_id,
                                    id,
                                    event,
                                    watch_consumer,
                                    wake_consumer,
                                    idem_key,
                                    wake::HARD_POLICY,
                                    serde_json::to_string(&payload)?,
                                    at,
                                ],
                            )?;
                            wake_enqueued += queued;
                        }
                    }
                }
            }
            if next_expiry > expiry {
                tx.execute(
                    "UPDATE watches SET expires=?2 WHERE id=?1",
                    params![id, next_expiry],
                )?;
            }
            if let Some((state, ts)) = terminal {
                let reason = if state == State::Merged {
                    "merged"
                } else {
                    "closed"
                };
                let needs_detail = job.target.is_pull()
                    || job.poll.timeline.is_some()
                    || job.poll.base_error.is_some()
                    || !job.poll.pending_reaction_subjects.is_empty();
                if needs_detail && ts >= start && !finish_sweep {
                    start_final_sweep = true;
                    tx.execute(
                        "UPDATE watches SET reason=?2,cutoff=?3,drain_until=?4 WHERE id=?1",
                        params![id, reason, ts, (at + 60).min(expiry)],
                    )?;
                } else {
                    tx.execute("UPDATE watches SET reason=?2,cutoff=?3,ended=?4,drain_until=NULL WHERE id=?1", params![id,reason,ts,at])?;
                }
            }
            if finish_sweep {
                tx.execute("UPDATE watches SET ended=?2,drain_until=NULL WHERE id=?1 AND drain_until IS NOT NULL", params![id,at])?;
            }
        }
        let mut poll = job.poll.clone();
        if start_final_sweep {
            poll.next_sweep = at;
            if poll.base_error.is_some() {
                poll.next_poll = poll.next_poll.min(at + 15);
            }
        }
        tx.execute(
            "UPDATE targets SET poll=?2 WHERE id=?1",
            params![job.target.id, serde_json::to_string(&poll)?],
        )?;
        tx.commit()?;
        Ok(SaveOutcome {
            scripts,
            wake_enqueued,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json as value;

    fn target() -> Target {
        Target {
            id: "I_a".into(),
            owner: "alice".into(),
            repo: "demo".into(),
            kind: TargetKind::Issue { number: 5 },
        }
    }

    #[test]
    fn read_inbox_rejects_a_schema_changed_since_saved_state_check() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("state.db");
        let store = Store::open(&path).unwrap();
        assert!(migrations::inspect(&store.0, i64::MAX).unwrap().is_some());
        let unsupported = migrations::SCHEMA + 1;
        store
            .0
            .pragma_update(None, "user_version", unsupported)
            .unwrap();

        let db = migrations::open_read(&path).unwrap();
        let error = Store::read_inbox(db, "pi:a", 0, 100, false).unwrap_err();
        assert_eq!(
            error.to_string(),
            format!("unsupported watch database version {unsupported}")
        );
    }

    #[test]
    fn fanout_overlap_ack_and_stop_survive_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        let mut store = Store::open(&path).unwrap();
        let t = target();
        let first = store
            .add(
                &t,
                "alice/demo#5",
                Subscription::new("pi:a", Some(200), Until::Terminal, &[]),
                1000,
            )
            .unwrap();
        let retry = store
            .add(
                &t,
                "alice/demo#5",
                Subscription::new("pi:a", Some(400), Until::Terminal, &[]),
                1010,
            )
            .unwrap();
        assert_eq!((first.id, first.expires_at), (retry.id, retry.expires_at));
        store
            .add(
                &t,
                "alice/demo#5",
                Subscription::new("pi:b", Some(400), Until::Expiry, &[]),
                1000,
            )
            .unwrap();
        let jobs = store.jobs(1001).unwrap();
        assert_eq!(jobs.len(), 1);
        let fact = Fact {
            key: "c_1".into(),
            kind: EventKind::CommentCreated,
            source_at: Some(1005),
            node_id: None,
            details: value!({}),
        };
        store
            .save(&jobs[0], vec![fact.clone()], None, false, 1020)
            .unwrap();
        store.save(&jobs[0], vec![fact], None, false, 1021).unwrap();
        let a = store.inbox("pi:a", 0, 100, false).unwrap();
        assert_eq!(a.len(), 1);
        assert!(store.ack(&[a[0].id], "pi:b", 1022).is_err());
        store.ack(&[a[0].id], "pi:a", 1022).unwrap();
        store
            .save(
                &jobs[0],
                vec![Fact::lifecycle(EventKind::Closed, 1030)],
                Some((State::Closed, 1030)),
                false,
                1031,
            )
            .unwrap();
        assert_eq!(store.active(Some("pi:a"), 1031).unwrap(), 0);
        // Reopen a pre-commit-watch target row with the existing v1 watches and ACK.
        let legacy = r#"{"id":"I_a","owner":"alice","repo":"demo","number":5,"kind":"issue"}"#;
        store
            .0
            .execute(
                "UPDATE targets SET target=?1 WHERE id=?2",
                params![legacy, t.id],
            )
            .unwrap();
        drop(store);
        let store = Store::open(&path).unwrap();
        let listed = &store.list("pi:a", true).unwrap()[0];
        assert_eq!(listed.id, first.id);
        assert_eq!(
            listed.groups,
            [Group::Comments, Group::State, Group::Reactions]
        );
        let saved: String = store
            .0
            .query_row(
                "SELECT groups FROM watches WHERE id=?1",
                [first.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(saved, "[]", "listed defaults don't rewrite saved filters");
        assert!(
            store
                .inbox("pi:a", 0, 100, true)
                .unwrap()
                .iter()
                .any(|row| row.id == a[0].id && row.acked)
        );
        assert_eq!(store.inbox("pi:b", 0, 100, false).unwrap().len(), 2);
        assert_eq!(
            store.inbox("pi:a", 0, 100, false).unwrap()[0].kind,
            EventKind::Closed
        );
        assert!(
            store
                .remove("https://github.com/Alice/demo/issues/5", "pi:b", 1032)
                .unwrap()
        );
        assert_eq!(store.active(None, 1032).unwrap(), 0);
    }

    #[test]
    fn manual_ack_or_removal_retires_a_queued_script_launch() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("test")).unwrap();
        let target = target();
        let mut recipients = Vec::new();
        for path in ["/first", "/second"] {
            let to = crate::script::consumer(path).unwrap();
            store
                .add(
                    &target,
                    "alice/demo#5",
                    Subscription::new(&to, Some(120), Until::Expiry, &[]).with_script(path),
                    1000,
                )
                .unwrap();
            recipients.push(to);
        }
        let job = store.jobs(1001).unwrap().remove(0);
        let facts = vec![Fact {
            key: "comment".into(),
            kind: EventKind::CommentCreated,
            source_at: Some(1001),
            node_id: None,
            details: value!({}),
        }];
        let scripts = store
            .save(&job, facts.clone(), None, false, 1002)
            .unwrap()
            .scripts;
        assert_eq!(scripts.len(), 2);
        assert!(scripts.iter().all(|&id| store.script_pending(id).unwrap()));
        assert!(
            store
                .save(&job, facts, None, false, 1002)
                .unwrap()
                .scripts
                .is_empty()
        );
        store.ack(&scripts[..1], &recipients[0], 1002).unwrap();
        assert!(store.remove("alice/demo#5", &recipients[1], 1002).unwrap());
        assert!(scripts.iter().all(|&id| !store.script_pending(id).unwrap()));
        assert_eq!(
            store.inbox(&recipients[1], 0, 100, false).unwrap()[0].id,
            scripts[1]
        );
    }

    #[test]
    fn inactivity_uses_new_fact_time_and_does_not_replay_or_revive() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test");
        let mut db = Store::open(&path).unwrap();
        let target = Target {
            kind: TargetKind::Pull { number: 5 },
            ..target()
        };
        let start = 1000;
        db.add(
            &target,
            "alice/demo#5",
            Subscription::new("local", None, Until::Terminal, &[]),
            start,
        )
        .unwrap();
        let expiry = |db: &Store| db.list("local", true).unwrap()[0].expires_at;
        let job = db.jobs(start).unwrap().remove(0);
        let comment = |key: &str, source_at| Fact {
            key: key.into(),
            kind: EventKind::CommentCreated,
            source_at,
            node_id: None,
            details: value!({}),
        };
        let activity = start + 6 * DAY;
        let detected = activity + 300;
        db.save(
            &job,
            vec![comment("new", Some(activity))],
            None,
            false,
            detected,
        )
        .unwrap();
        assert_eq!(expiry(&db), activity + MAX_TTL);
        let observed = comment("no timestamp", None);
        db.save(&job, vec![observed.clone()], None, false, detected + 1)
            .unwrap();
        assert_eq!(expiry(&db), detected + 1 + MAX_TTL);
        drop(db);
        let mut db = Store::open(&path).unwrap();
        db.save(
            &job,
            vec![observed, comment("late older fact", Some(activity - DAY))],
            None,
            false,
            detected + 2,
        )
        .unwrap();
        assert_eq!(expiry(&db), detected + 1 + MAX_TTL);
        let deadline = expiry(&db);
        db.save(
            &job,
            vec![comment("arrived too late", Some(deadline - 1))],
            None,
            false,
            deadline,
        )
        .unwrap();
        assert_eq!(
            db.list("local", true).unwrap()[0].end_reason.as_deref(),
            Some("expired")
        );
        assert!(db.jobs(deadline).unwrap().is_empty());
    }

    #[test]
    fn expired_watch_neither_polls_nor_receives() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Store::open(&dir.path().join("test")).unwrap();
        db.add(
            &target(),
            "alice/demo#5",
            Subscription::new("local", Some(1), Until::Terminal, &[]),
            100,
        )
        .unwrap();
        let job = db.jobs(100).unwrap().remove(0);
        db.save(
            &job,
            vec![Fact::lifecycle(EventKind::Closed, 100)],
            None,
            false,
            101,
        )
        .unwrap();
        assert!(db.inbox("local", 0, 100, false).unwrap().is_empty());
        assert!(db.jobs(101).unwrap().is_empty());
        assert_eq!(
            db.list("local", true).unwrap()[0].end_reason.as_deref(),
            Some("expired")
        );
    }

    #[test]
    fn wake_outbox_atomic_enqueue_excludes_scripts_and_deduplicates_polls() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Store::open(&dir.path().join("state.db")).unwrap();
        let cfg = wake::WakeConfig {
            enabled: true,
            ..Default::default()
        };
        db.set_wake_config(&cfg, 90).unwrap();

        let t = target();
        db.add(
            &t,
            "alice/demo#5",
            Subscription::new("local", Some(3600), Until::Terminal, &[]),
            100,
        )
        .unwrap();
        db.add(
            &t,
            "alice/demo#5",
            Subscription::new("script:sha256:test", Some(3600), Until::Terminal, &[])
                .with_script("/bin/true"),
            100,
        )
        .unwrap();
        let job = db.jobs(100).unwrap().remove(0);
        let fact = Fact {
            key: "comment:1".into(),
            kind: EventKind::CommentCreated,
            source_at: Some(105),
            node_id: Some("IC_1".into()),
            details: value!({"author":"bob","url":"https://github.com/alice/demo/issues/5#issuecomment-1","body":"SECRET_SHOULD_NOT_APPEAR"}),
        };
        let first = db.save(&job, vec![fact.clone()], None, false, 110).unwrap();
        assert_eq!(first.scripts.len(), 1);
        assert_eq!(first.wake_enqueued, 1);

        // Repeated identical poll must not duplicate delivery or outbox entry.
        let second = db.save(&job, vec![fact], None, false, 120).unwrap();
        assert_eq!(second.scripts.len(), 0);
        assert_eq!(second.wake_enqueued, 0);

        let rows = db.outbox_list(None, None, 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].consumer, "local");
        assert_eq!(rows[0].wake_consumer, "shadow:local");
        assert_eq!(rows[0].requested_policy, "inbox_only");
        assert_eq!(rows[0].status, wake::OutboxStatus::Pending);
        let payload_str = rows[0].payload.to_string();
        assert!(!payload_str.contains("SECRET_SHOULD_NOT_APPEAR"));
        assert!(payload_str.contains("alice/demo#5"));
    }

    #[test]
    fn wake_outbox_prune_protects_pending_rows_for_thirty_days_and_surfaces_expired_show() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Store::open(&dir.path().join("state.db")).unwrap();
        let cfg = wake::WakeConfig {
            enabled: true,
            ..Default::default()
        };
        db.set_wake_config(&cfg, 90).unwrap();

        let t = target();
        db.add(
            &t,
            "alice/demo#5",
            Subscription::new("local", Some(3600), Until::Terminal, &[]),
            100,
        )
        .unwrap();
        let job = db.jobs(100).unwrap().remove(0);
        db.save(
            &job,
            vec![Fact {
                key: "comment:1".into(),
                kind: EventKind::CommentCreated,
                source_at: Some(105),
                node_id: None,
                details: value!({"author":"bob"}),
            }],
            None,
            false,
            110,
        )
        .unwrap();
        let delivery_id = db.inbox("local", 0, 10, false).unwrap()[0].id;
        // Ack the watch/delivery or let watch end so normal 7-day retention would prune the event.
        db.remove("alice/demo#5", "local", 120).unwrap();

        // At 8 days (past 7-day RETENTION, within 30-day OUTBOX_MAX_AGE):
        // pending outbox row MUST protect its source event and MUST NOT be cascade-deleted.
        let day8 = 110 + 8 * DAY;
        db.prune(day8).unwrap();
        let rows = db.outbox_list(None, None, 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, wake::OutboxStatus::Pending);
        assert!(db.show(delivery_id, "local").is_ok());

        // At 31 days (past 30-day OUTBOX_MAX_AGE):
        // pending outbox row transitions to explicit `expired`, source event is pruned,
        // and `show` explains that the delivery expired after local retention.
        let day31 = 110 + 31 * DAY;
        db.prune(day31).unwrap();
        let rows = db.outbox_list(None, None, 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, wake::OutboxStatus::Expired);
        assert!(
            rows[0]
                .last_error
                .as_deref()
                .unwrap_or("")
                .contains("outbox retention exceeded")
        );
        let err = db.show(delivery_id, "local").unwrap_err().to_string();
        assert!(err.contains("delivery not found for this consumer"));
        assert!(err.contains("expired after local retention"));

        // After another 31 days (past OUTBOX_RETENTION), expired receipt is cleaned up.
        db.prune(day31 + 31 * DAY).unwrap();
        assert!(db.outbox_list(None, None, 10).unwrap().is_empty());
    }

    #[test]
    fn wake_outbox_gates_pre_export_ack_and_removed_watch_but_delivers_terminal_and_ambiguous_retry()
     {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Store::open(&dir.path().join("state.db")).unwrap();
        let cfg = wake::WakeConfig {
            enabled: true,
            ..Default::default()
        };
        db.set_wake_config(&cfg, 90).unwrap();

        let t = target();
        db.add(
            &t,
            "alice/demo#5",
            Subscription::new("acked-before", Some(3600), Until::Terminal, &[]),
            100,
        )
        .unwrap();
        db.add(
            &t,
            "alice/demo#5",
            Subscription::new("removed-before", Some(3600), Until::Terminal, &[]),
            100,
        )
        .unwrap();
        db.add(
            &t,
            "alice/demo#5",
            Subscription::new("ambiguous-retry", Some(3600), Until::Terminal, &[]),
            100,
        )
        .unwrap();
        let job = db.jobs(100).unwrap().remove(0);
        db.save(
            &job,
            vec![Fact {
                key: "comment:1".into(),
                kind: EventKind::CommentCreated,
                source_at: Some(105),
                node_id: None,
                details: value!({"author":"bob"}),
            }],
            None,
            false,
            110,
        )
        .unwrap();

        // 1. Pre-export ACK (e.g. Pi self-comment echo or manual ack) with attempts == 0 -> skipped.
        let ack_del = db.inbox("acked-before", 0, 10, false).unwrap()[0].id;
        db.ack(&[ack_del], "acked-before", 111).unwrap();
        let row = db.outbox_by_delivery(ack_del).unwrap().unwrap();
        assert!(matches!(
            db.prepare_outbox_attempt(row.id, 112, false).unwrap(),
            OutboxAttemptAction::Skipped { .. }
        ));

        // 2. Removed watch with attempts == 0 -> skipped.
        let rem_del = db.inbox("removed-before", 0, 10, false).unwrap()[0].id;
        db.remove("alice/demo#5", "removed-before", 111).unwrap();
        let row = db.outbox_by_delivery(rem_del).unwrap().unwrap();
        assert!(matches!(
            db.prepare_outbox_attempt(row.id, 112, false).unwrap(),
            OutboxAttemptAction::Skipped { .. }
        ));

        // 3. Ambiguous retry (attempts > 0) reconciles even if user ACKed after the ambiguous send.
        let retry_del = db.inbox("ambiguous-retry", 0, 10, false).unwrap()[0].id;
        let row = db.outbox_by_delivery(retry_del).unwrap().unwrap();
        assert!(matches!(
            db.prepare_outbox_attempt(row.id, 111, false).unwrap(),
            OutboxAttemptAction::Send(_)
        ));
        db.record_outbox_retryable(row.id, "timeout", 112).unwrap();
        db.ack(&[retry_del], "ambiguous-retry", 113).unwrap();
        assert!(matches!(
            db.prepare_outbox_attempt(row.id, 120, false).unwrap(),
            OutboxAttemptAction::Send(_)
        ));

        // 4. Terminal watch (`closed`) MUST still send and publishing must NEVER set deliveries.acked.
        db.add(
            &t,
            "alice/demo#5",
            Subscription::new("terminal-user", Some(3600), Until::Terminal, &[]),
            200,
        )
        .unwrap();
        let job2 = db.jobs(200).unwrap().remove(0);
        db.save(
            &job2,
            vec![Fact::lifecycle(EventKind::Closed, 205)],
            Some((State::Closed, 205)),
            true,
            210,
        )
        .unwrap();
        let term_del = db.inbox("terminal-user", 0, 10, false).unwrap()[0].id;
        let row = db.outbox_by_delivery(term_del).unwrap().unwrap();
        assert!(matches!(
            db.prepare_outbox_attempt(row.id, 211, false).unwrap(),
            OutboxAttemptAction::Send(_)
        ));
        let receipt = wake::WakeReceipt {
            store_incarnation_id: "wake_inc_1".into(),
            delivery_id: 42,
            event_id: "ev_42".into(),
            producer_namespace: "agent-pr-alerts".into(),
            requested_policy: "inbox_only".into(),
            effective_policy: "inbox_only".into(),
            canonical_sha256: "abc".into(),
            duplicate: false,
            quarantine_reason: None,
        };
        db.record_outbox_delivered(row.id, &receipt, 212).unwrap();
        // Alerts inbox delivery MUST remain unread (acked == false)!
        assert_eq!(db.inbox("terminal-user", 0, 10, false).unwrap().len(), 1);
    }

    #[test]
    fn rotate_store_incarnation_changes_future_idempotency_keys() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Store::open(&dir.path().join("state.db")).unwrap();
        let before = db.store_incarnation().unwrap();
        let result = db.rotate_store_incarnation().unwrap();
        let after = result["store_incarnation"].as_str().unwrap().to_owned();
        assert_eq!(result["previous_store_incarnation"], before);
        assert_ne!(before, after);
        assert_eq!(db.store_incarnation().unwrap(), after);
    }

    #[test]
    fn wake_outbox_preserves_source_order_expiry_reason_and_active_liveness() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Store::open(&dir.path().join("state.db")).unwrap();
        let mut cfg = wake::WakeConfig {
            enabled: true,
            ..Default::default()
        };
        db.set_wake_config(&cfg, 90).unwrap();
        assert!(!db.has_active_wake_outbox().unwrap());

        let t = target();
        db.add(
            &t,
            "alice/demo#5",
            Subscription::new("local", Some(3600), Until::Terminal, &[]),
            100,
        )
        .unwrap();
        let job = db.jobs(100).unwrap().remove(0);
        db.save(
            &job,
            vec![Fact {
                key: "comment:1".into(),
                kind: EventKind::CommentCreated,
                source_at: Some(105),
                node_id: None,
                details: value!({"author":"bob"}),
            }],
            None,
            false,
            110,
        )
        .unwrap();
        let job2 = db.jobs(120).unwrap().remove(0);
        db.save(
            &job2,
            vec![Fact::lifecycle(EventKind::Merged, 125)],
            Some((State::Merged, 125)),
            true,
            130,
        )
        .unwrap();
        assert!(db.has_active_wake_outbox().unwrap());

        let rows = db.outbox_list(None, None, 10).unwrap();
        assert_eq!(rows.len(), 2);
        // Back off row 1 heavily so its next_attempt_at is AFTER row 2's next_attempt_at.
        for attempt_at in [111, 115, 125, 140, 170] {
            assert!(matches!(
                db.prepare_outbox_attempt(rows[0].id, attempt_at, false)
                    .unwrap(),
                OutboxAttemptAction::Send(_)
            ));
            db.record_outbox_retryable(rows[0].id, "binary missing", attempt_at)
                .unwrap();
        }
        assert!(matches!(
            db.prepare_outbox_attempt(rows[1].id, 131, false).unwrap(),
            OutboxAttemptAction::Send(_)
        ));
        db.record_outbox_retryable(rows[1].id, "binary missing", 131)
            .unwrap();

        // When both are due (or on drain), source `id` order is preserved (comment before merged).
        let drained = db.due_outbox(500, false, 10).unwrap();
        assert_eq!(
            drained.iter().map(|r| r.id).collect::<Vec<_>>(),
            vec![rows[0].id, rows[1].id]
        );
        let forced = db.due_outbox(132, true, 10).unwrap();
        assert_eq!(
            forced.iter().map(|r| r.id).collect::<Vec<_>>(),
            vec![rows[0].id, rows[1].id]
        );

        // Updating wake config makes backed-off rows immediately due.
        cfg.binary = "/fixed/agent-wake".into();
        db.set_wake_config(&cfg, 180).unwrap();
        assert_eq!(db.due_outbox(180, false, 10).unwrap().len(), 2);

        // Disabling wake export or pausing clears active outbox liveness.
        db.set_pause(true).unwrap();
        assert!(!db.has_active_wake_outbox().unwrap());
        db.set_pause(false).unwrap();
        assert!(db.has_active_wake_outbox().unwrap());
        cfg.enabled = false;
        db.set_wake_config(&cfg, 181).unwrap();
        assert!(!db.has_active_wake_outbox().unwrap());

        // Expiry preserves BOTH the expiry reason and the prior failure diagnostic.
        let day31 = 110 + 31 * DAY;
        db.prune(day31).unwrap();
        let expired = db
            .outbox_list(Some(wake::OutboxStatus::Expired), None, 10)
            .unwrap();
        assert_eq!(expired.len(), 2);
        for row in expired {
            let err = row.last_error.as_deref().unwrap_or("");
            assert!(err.contains("outbox retention exceeded"), "got {err}");
            assert!(err.contains("binary missing"), "got {err}");
        }
    }
}
