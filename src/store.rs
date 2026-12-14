use crate::model::*;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Row, params, types::Type};
use serde::de::DeserializeOwned;
use std::path::Path;

pub mod migrations;

pub struct Store(Connection);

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
        let cutoff = at - DELIVERY_RETENTION;
        tx.execute("DELETE FROM events WHERE observed<?1", [cutoff])?;
        tx.execute(
            "DELETE FROM watches WHERE ended<?1 AND id NOT IN (SELECT watch_id FROM deliveries)",
            [cutoff],
        )?;
        tx.execute("DELETE FROM targets WHERE id NOT IN (SELECT target_id FROM watches) AND id NOT IN (SELECT target_id FROM events)", [])?;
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
        self.0
            .query_row(
                &format!("{DELIVERY} WHERE d.id=?1 AND d.consumer=?2"),
                params![id, to],
                delivery,
            )
            .optional()?
            .context("delivery not found for this consumer")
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
    ) -> Result<Vec<i64>> {
        self.expire(at)?;
        let tx = self.0.transaction()?;
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM targets WHERE id=?1 AND generation=?2)",
            params![job.target.id, job.generation],
            |row| row.get::<_, bool>(0),
        )? {
            return Ok(vec![]);
        }
        let mut scripts = Vec::new();
        let mut start_final_sweep = false;
        // On the same provider timestamp, order content before a terminal state change.
        facts.sort_by_key(|f| (f.source_at.unwrap_or(at), f.kind.terminal().is_some()));
        let items = {
            let mut stmt = tx.prepare("SELECT id,registered,expires,until_rule,groups,cutoff,script IS NOT NULL,renew_on_activity FROM watches WHERE target_id=?1 AND ended IS NULL ORDER BY id")?;
            stmt.query_map([&job.target.id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    json::<Until>(r, 3)?,
                    json::<Vec<Group>>(r, 4)?,
                    r.get::<_, Option<i64>>(5)?,
                    r.get::<_, bool>(6)?,
                    r.get::<_, bool>(7)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut new_events = Vec::new();
        for fact in &facts {
            if !items.iter().any(|(_, start, expires, ..)| {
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
        for (id, start, expiry, until, groups, prior_cutoff, scripted, renew_on_activity) in items {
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
                    if scripted && inserted > 0 {
                        scripts.push(tx.last_insert_rowid());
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
        Ok(scripts)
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
        let scripts = store.save(&job, facts.clone(), None, false, 1002).unwrap();
        assert_eq!(scripts.len(), 2);
        assert!(scripts.iter().all(|&id| store.script_pending(id).unwrap()));
        assert!(
            store
                .save(&job, facts, None, false, 1002)
                .unwrap()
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
}
