//! Managed storage. The caller owns `service.lock` for every writer open.

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, MAIN_DB, OpenFlags, Transaction, TransactionBehavior};
use rusqlite_migration::{HookError, HookResult, M, Migrations};
use std::{
    fs::{self, DirBuilder, File},
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

pub const SCHEMA: i64 = STEPS.len() as i64;

#[derive(Clone, Copy)]
struct Step {
    sql: &'static str,
    data: Option<fn(&Transaction<'_>) -> HookResult>,
}

impl Step {
    const fn sql(sql: &'static str) -> Self {
        Self { sql, data: None }
    }
}

// On-disk v1 is refused. Only fresh replay crosses the reserved slot.
// Append steps; never change a shipped step.
const STEPS: &[Step] = &[
    Step::sql(""),
    Step::sql(include_str!("../../migrations/0002_managed_baseline.sql")),
    Step::sql(include_str!("../../migrations/0003_script_watches.sql")),
    Step::sql(include_str!("../../migrations/0004_watch_inactivity.sql")),
    Step {
        sql: include_str!("../../migrations/0005_wake_outbox.sql"),
        data: Some(seed_wake_outbox_state),
    },
    Step::sql(include_str!("../../migrations/0006_wake_cutover.sql")),
];

fn seed_wake_outbox_state(tx: &Transaction<'_>) -> HookResult {
    let incarnation =
        crate::wake::new_store_incarnation().map_err(|err| HookError::Hook(format!("{err:#}")))?;
    tx.execute(
        "INSERT OR IGNORE INTO metadata(key, value) VALUES ('store_incarnation', ?1)",
        [incarnation],
    )?;
    tx.execute(
        "UPDATE wake_authority
         SET freshness_watermark_delivery_id = COALESCE((SELECT MAX(id) FROM deliveries), 0)
         WHERE id = 1",
        [],
    )?;
    Ok(())
}

#[derive(Clone, Copy, Debug, serde::Serialize)]
pub struct Control {
    pub generation: i64,
    pub paused: bool,
    pub pause_epoch: i64,
}

pub fn version(db: &Connection) -> rusqlite::Result<i64> {
    db.pragma_query_value(None, "user_version", |row| row.get(0))
}

pub fn control(db: &Connection) -> rusqlite::Result<Control> {
    db.query_row(
        "SELECT generation, paused, pause_epoch FROM service_control WHERE id=1",
        [],
        |row| {
            Ok(Control {
                generation: row.get(0)?,
                paused: row.get(1)?,
                pause_epoch: row.get(2)?,
            })
        },
    )
}

pub fn set_pause(db: &Connection, paused: bool) -> rusqlite::Result<Control> {
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "UPDATE service_control SET paused=?1, pause_epoch=pause_epoch+1 WHERE id=1",
        [paused],
    )?;
    let state = control(&tx)?;
    tx.commit()?;
    Ok(state)
}

/// The parent directory must already be canonicalized. Never resolve the database file itself.
pub fn open_read(path: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .context("open watch database for read-only access")?;
    db.busy_timeout(Duration::from_millis(250))?;
    Ok(db)
}

pub fn inspect(db: &Connection, generation: i64) -> Result<Option<Control>> {
    inspect_through(db, generation, SCHEMA)
}

fn inspect_through(db: &Connection, generation: i64, schema: i64) -> Result<Option<Control>> {
    let v = version(db)?;
    if v == 0 {
        let empty = db.query_row("SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema)", [], |r| {
            r.get::<_, bool>(0)
        })?;
        ensure!(empty, "unversioned watch database is not empty");
        return Ok(None);
    }
    ensure!(
        v != 1,
        "pre-baseline watch database is not supported by managed upgrades"
    );
    ensure!(
        (2..=schema).contains(&v),
        "unsupported watch database version {v}"
    );
    let stored = checked_control(db)?;
    ensure!(
        stored.generation <= generation,
        "this profile requires a newer Agent PR Alerts executable"
    );
    check_schema(db, v)?;
    Ok(Some(stored))
}

fn checked_control(db: &Connection) -> Result<Control> {
    let state = control(db).context("read watch database control record")?;
    let valid = db.query_row(
        "SELECT COUNT(*)=1 AND COALESCE(MIN(id=1 AND generation>0 AND paused IN (0,1) AND pause_epoch>=0),0) FROM service_control",
        [], |r| r.get::<_, bool>(0)
    )?;
    ensure!(valid, "invalid watch database control record");
    Ok(state)
}

fn check_schema(db: &Connection, schema: i64) -> Result<()> {
    if schema >= crate::script::SCHEMA {
        db.prepare("SELECT script FROM watches WHERE 0")
            .context("watch database is missing the script column")?;
    }
    if schema >= 4 {
        db.prepare("SELECT renew_on_activity FROM watches WHERE 0")
            .context("watch database is missing the inactivity policy column")?;
    }
    if schema >= crate::wake::SCHEMA {
        db.prepare(
            "SELECT o.id,o.delivery_id,o.watch_id,o.event_id,o.consumer,o.wake_consumer,
            o.idempotency_key,o.requested_policy,o.payload,o.status,o.attempts,o.next_attempt_at,
            o.created_at,o.updated_at,o.settled_at,o.last_error,o.wake_store_incarnation_id,
            o.wake_delivery_id,o.wake_event_id,o.wake_canonical_sha256,o.wake_effective_policy,
            o.wake_duplicate,a.id,a.authority,a.authority_epoch,a.freshness_watermark_delivery_id,
            a.min_cutover_generation
            FROM wake_outbox o, wake_authority a WHERE 0",
        )
        .context("watch database is missing wake outbox tables or columns")?;
        let wake_indexes: i64 = db.query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND name IN
            ('wake_outbox_due','wake_outbox_consumer','wake_outbox_retention')",
            [],
            |r| r.get(0),
        )?;
        ensure!(
            wake_indexes == 3,
            "watch database is missing required wake outbox indexes"
        );
        let valid_authority: bool = if schema >= crate::wake::CUTOVER_SCHEMA {
            db.prepare(
                "SELECT o.authority_epoch,o.ack_sync_status,o.ack_sync_armed_at,o.ack_sync_attempts,
                o.ack_sync_next_attempt_at,o.ack_synced_at,o.ack_sync_last_error,
                c.consumer,c.authority,c.authority_epoch,c.freshness_watermark_delivery_id,c.updated_at
                FROM wake_outbox o, wake_consumers c WHERE 0",
            )
            .context("watch database is missing wake cutover tables or columns")?;
            let ack_index: i64 = db.query_row(
                "SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND name='wake_outbox_ack_due'",
                [],
                |r| r.get(0),
            )?;
            ensure!(
                ack_index == 1,
                "watch database is missing required wake_outbox_ack_due index"
            );
            db.query_row(
                "SELECT COUNT(*)=1 AND COALESCE(MIN(id=1 AND authority IN ('alerts','mixed','wake') AND authority_epoch>=1 AND freshness_watermark_delivery_id>=0 AND min_cutover_generation>=0),0) FROM wake_authority",
                [],
                |r| r.get(0),
            )?
        } else {
            db.query_row(
                "SELECT COUNT(*)=1 AND COALESCE(MIN(id=1 AND authority='alerts' AND authority_epoch>=1 AND freshness_watermark_delivery_id>=0 AND min_cutover_generation>=0),0) FROM wake_authority",
                [],
                |r| r.get(0),
            )?
        };
        ensure!(valid_authority, "invalid wake_authority record");
        let has_incarnation: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM metadata WHERE key='store_incarnation' AND length(value)>0)",
            [],
            |r| r.get(0),
        )?;
        ensure!(
            has_incarnation,
            "watch database is missing persisted store_incarnation"
        );
    }
    // Preparing the query checks the required tables and columns without
    // scanning inbox/watch data. Full FK checks are for migrations/backups.
    db.prepare(
        "SELECT m.key,m.value,t.id,t.target,t.generation,t.poll,a.name,a.target_id,
        w.id,w.target_id,w.consumer,w.registered,w.expires,w.until_rule,w.groups,w.reason,
        w.cutoff,w.drain_until,w.ended,w.incomplete,e.id,e.target_id,e.key,e.observed,e.fact,
        d.id,d.watch_id,d.event_id,d.consumer,d.acked
        FROM metadata m,targets t,aliases a,watches w,events e,deliveries d WHERE 0",
    )
    .context("watch database is missing required tables or columns")?;
    let expected: i64 = db.query_row(
        "SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND name IN
        ('active_watch','watch_consumer','watch_target','event_retention','pending_deliveries')",
        [],
        |r| r.get(0),
    )?;
    ensure!(expected == 5, "watch database is missing required indexes");
    // This definition is part of the schema-2 contract, not just a lookup
    // hint: a broader predicate would make retired watches conflict.
    let active_index: String = db.query_row(
        "SELECT sql FROM sqlite_schema WHERE type='index' AND name='active_watch'",
        [],
        |r| r.get(0),
    )?;
    let definition = active_index
        .split_ascii_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    ensure!(
        definition.eq_ignore_ascii_case(
            "CREATE UNIQUE INDEX active_watch ON watches (target_id, consumer) WHERE ended IS NULL"
        ),
        "watch database has an incompatible active_watch index"
    );
    Ok(())
}

fn foreign_keys(db: &Connection) -> Result<()> {
    let mut stmt = db.prepare("PRAGMA foreign_key_check")?;
    ensure!(
        stmt.query([])?.next()?.is_none(),
        "watch database has foreign key violations"
    );
    Ok(())
}

fn migrations(generation: i64, source: i64, definitions: &[Step]) -> Migrations<'static> {
    let latest = definitions.len() as i64;
    Migrations::new(
        definitions
            .iter()
            .enumerate()
            .map(|(i, step)| {
                let version_after = i as i64 + 1;
                let data = step.data;
                M::up_with_hook(step.sql, move |tx: &Transaction| {
                    if version(tx)? != source {
                        return Err(HookError::Hook(
                            "unexpected source schema during migration".into(),
                        ));
                    }
                    if version_after == 2 {
                        tx.execute(
                            "INSERT INTO service_control(id,generation) VALUES(1,?1)",
                            [generation],
                        )?;
                    }
                    if let Some(transform) = data {
                        transform(tx)?;
                    }
                    if version_after == latest {
                        // Install the floor and check invariants in the final hook
                        // even for an SQL-only step, before the version stamp/commit.
                        let rows = tx.execute(
                            "UPDATE service_control SET generation=?1 WHERE id=1",
                            [generation],
                        )?;
                        if rows != 1 {
                            return Err(HookError::Hook(
                                "missing watch database control row".into(),
                            ));
                        }
                        let validate = || -> Result<()> {
                            ensure!(
                                checked_control(tx)?.generation == generation,
                                "migration did not install the expected generation"
                            );
                            check_schema(tx, latest)?;
                            foreign_keys(tx)
                        };
                        validate().map_err(|err| HookError::Hook(format!("{err:#}")))?;
                    }
                    Ok(())
                })
            })
            .collect::<Vec<_>>(),
    )
}

/// Create a standalone, verified snapshot including any committed WAL data.
/// The profile is already private; do not follow an alternate backup directory.
pub fn backup(db: &Connection, state: &Path) -> Result<PathBuf> {
    let directory = state.join("backups");
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&directory)?;
    let md = fs::symlink_metadata(&directory)?;
    ensure!(
        md.is_dir()
            && md.uid() == unsafe { libc::geteuid() }
            && md.permissions().mode() & 0o077 == 0,
        "watch backup directory must be private and owned"
    );
    let staging = tempfile::Builder::new()
        .prefix(".backup-")
        .tempfile_in(&directory)?;
    db.backup(MAIN_DB, staging.path(), None)
        .context("back up the watch database")?;
    // SQLite copies the WAL-mode header as well as the data. Make the staging
    // copy standalone before reopening it read-only and renaming it.
    {
        let staging_db = Connection::open(staging.path())?;
        let mode: String = staging_db.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))?;
        ensure!(
            mode == "delete",
            "watch backup isn't a standalone SQLite file"
        );
    }
    {
        let copy = open_read(&staging.path().canonicalize()?)?;
        ensure!(
            version(&copy)? == version(db)?,
            "watch backup schema does not match source"
        );
        let integrity: String = copy.pragma_query_value(None, "integrity_check", |r| r.get(0))?;
        ensure!(
            integrity == "ok",
            "watch backup failed integrity check: {integrity}"
        );
        foreign_keys(&copy)?;
    }
    staging.as_file().sync_all()?;
    let unique = staging
        .path()
        .file_name()
        .context("missing backup file name")?
        .to_string_lossy();
    let file = directory.join(format!(
        "schema-{}-{}-{}.sqlite3",
        version(db)?,
        crate::model::now(),
        unique.trim_start_matches(".backup-")
    ));
    staging.persist_noclobber(&file)?;
    File::open(&directory)?.sync_all()?;
    File::open(state)?.sync_all()?;
    Ok(file)
}

/// The parent must be canonical and the caller must own `service.lock`
/// throughout this writer's lifetime.
pub fn open(path: &Path, generation: i64) -> Result<Connection> {
    open_with(path, generation, STEPS)
}

fn open_with(path: &Path, generation: i64, definitions: &[Step]) -> Result<Connection> {
    ensure!(generation > 0, "invalid daemon generation");
    let schema = definitions.len() as i64;
    // Even dropping an idle writer can checkpoint a WAL store. Read-only
    // preflight refuses mismatches without ever acquiring a writer.
    let (v, stored) = match fs::symlink_metadata(path) {
        Ok(_) => {
            let read = open_read(path)?;
            let tx = read.unchecked_transaction()?;
            let pair = (version(&tx)?, inspect_through(&tx, generation, schema)?);
            tx.commit()?;
            pair
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => (0, None),
        Err(err) => return Err(err).context("inspect managed watch database"),
    };
    let mut db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .context("open managed watch database")?;
    db.busy_timeout(Duration::from_millis(250))?;
    let journal: String = db.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
    ensure!(journal == "wal", "watch database requires WAL journaling");
    db.execute_batch("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;")?;
    db.set_transaction_behavior(TransactionBehavior::Immediate);
    if v < schema {
        if v != 0 {
            backup(
                &db,
                path.parent()
                    .context("watch database has no state directory")?,
            )?;
        }
        migrations(generation, v, definitions)
            .to_latest(&mut db)
            .context("migrate the watch database")?;
    } else if stored.is_some_and(|state| state.generation < generation) {
        let tx = db.transaction()?;
        tx.execute(
            "UPDATE service_control SET generation=?1 WHERE id=1",
            [generation],
        )?;
        tx.commit()?;
    }
    db.set_transaction_behavior(TransactionBehavior::Deferred);
    Ok(db)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_and_binary_upgrade_preserve_managed_control() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("watch.sqlite3");
        let db = open(&path, 12).unwrap();
        assert_eq!(version(&db).unwrap(), SCHEMA);
        let state = set_pause(&db, true).unwrap();
        assert_eq!(
            (state.generation, state.paused, state.pause_epoch),
            (12, true, 1)
        );
        drop(db);
        assert!(open(&path, 11).is_err());
        let db = open(&path, 13).unwrap();
        let state = control(&db).unwrap();
        assert_eq!(
            (state.generation, state.paused, state.pause_epoch),
            (13, true, 1)
        );
        assert!(!dir.path().join("backups").exists());
    }

    #[test]
    fn schema_steps_skip_applied_files_and_rollback_a_failed_chain() {
        let mut db = Connection::open_in_memory().unwrap();
        migrations(10, 0, STEPS).to_latest(&mut db).unwrap();
        let mut definitions = STEPS.to_vec();
        definitions.push(Step::sql("ALTER TABLE watches ADD COLUMN note TEXT;"));
        definitions.push(Step {
            sql: "ALTER TABLE targets ADD COLUMN label TEXT;",
            data: Some(|tx| {
                tx.execute("UPDATE service_control SET generation=20", [])?;
                Err(HookError::Hook("fixture data transform failed".into()))
            }),
        });
        assert!(
            migrations(20, SCHEMA, &definitions)
                .to_latest(&mut db)
                .is_err()
        );
        assert_eq!(version(&db).unwrap(), SCHEMA);
        assert_eq!(control(&db).unwrap().generation, 10);
        assert!(db.prepare("SELECT note FROM watches").is_err());
        definitions.last_mut().unwrap().data = None;
        migrations(20, SCHEMA, &definitions)
            .to_latest(&mut db)
            .unwrap();
        assert_eq!(version(&db).unwrap(), SCHEMA + 2);
        assert_eq!(control(&db).unwrap().generation, 20);
    }

    #[test]
    fn existing_watches_keep_their_fixed_deadlines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("watch.sqlite3");
        let db = open_with(&path, 10, &STEPS[..3]).unwrap();
        let deadline = 1000 + crate::model::MAX_TTL;
        db.execute("INSERT INTO targets VALUES ('target', '{}', 1, '{}')", [])
            .unwrap();
        db.execute(
            "INSERT INTO watches(target_id,consumer,registered,expires,until_rule,groups)
             VALUES ('target','local',1000,?1,'terminal','[]')",
            [deadline],
        )
        .unwrap();
        drop(db);

        let db = open(&path, 11).unwrap();
        let saved: (i64, bool) = db
            .query_row("SELECT expires,renew_on_activity FROM watches", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(saved, (deadline, false));
    }

    #[test]
    fn managed_open_backs_up_and_migrates_retained_deliveries() {
        let dir = tempfile::tempdir().unwrap();
        let dir_path = dir.path().canonicalize().unwrap();
        let path = dir_path.join("watch.sqlite3");
        let db = open_with(&path, 10, &STEPS[..2]).unwrap();
        set_pause(&db, true).unwrap();
        db.execute_batch(
            "
            INSERT INTO targets VALUES ('target', '{}', 1, '{}');
            INSERT INTO watches(id,target_id,consumer,registered,expires,until_rule,groups)
                VALUES (4,'target','script:team',8,98,'expiry','[]');
            INSERT INTO events(id,target_id,key,observed,fact)
                VALUES (7,'target','first',10,'{}'), (8,'target','second',11,'{}');
            INSERT INTO deliveries(id,watch_id,event_id,consumer,acked)
                VALUES (9,4,7,'script:team',11), (10,4,8,'script:team',NULL);
            UPDATE sqlite_sequence SET seq=15 WHERE name='deliveries';
        ",
        )
        .unwrap();
        drop(db);
        let mut definitions = STEPS.to_vec();
        let backup_dir = dir_path.join("backups");
        fs::write(&backup_dir, "not a directory").unwrap();
        assert!(open_with(&path, 11, &definitions).is_err());
        assert_eq!(version(&open_read(&path).unwrap()).unwrap(), 2);
        fs::remove_file(&backup_dir).unwrap();

        // SQL succeeds, but a failing final invariant must roll back both
        // the generation update and all pending DDL before user_version.
        definitions[2].sql = "ALTER TABLE watches ADD COLUMN script TEXT; DROP INDEX active_watch;";
        let error = open_with(&path, 11, &definitions).unwrap_err();
        assert!(format!("{error:#}").contains("missing required indexes"));
        let old = open_read(&path).unwrap();
        assert_eq!(version(&old).unwrap(), 2);
        assert_eq!(control(&old).unwrap().generation, 10);
        assert!(old.prepare("SELECT script FROM watches").is_err());
        drop(old);

        let migrated = open(&path, 11).unwrap();
        assert_eq!(version(&migrated).unwrap(), SCHEMA);
        assert_eq!(control(&migrated).unwrap().generation, 11);
        let script: Option<String> = migrated
            .query_row("SELECT script FROM watches WHERE id=4", [], |r| r.get(0))
            .unwrap();
        assert!(
            script.is_none(),
            "migrating an ordinary watch never attaches a script"
        );
        let verify = |db: &Connection| {
            let state = control(db).unwrap();
            assert!(state.paused);
            assert_eq!(state.pause_epoch, 1);
            let row: (i64, i64, i64) = db
                .query_row(
                    "SELECT id, watch_id, acked FROM deliveries WHERE acked IS NOT NULL",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert_eq!(row, (9, 4, 11));
            let unread: i64 = db
                .query_row("SELECT id FROM deliveries WHERE acked IS NULL", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(unread, 10);
            let cursor: i64 = db
                .query_row(
                    "SELECT seq FROM sqlite_sequence WHERE name='deliveries'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(cursor, 15);
        };
        verify(&migrated);
        let backups = fs::read_dir(backup_dir)
            .unwrap()
            .collect::<std::io::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(backups.len(), 2);
        for backup in backups {
            let old = open_read(&backup.path()).unwrap();
            assert_eq!(version(&old).unwrap(), 2);
            verify(&old);
        }
    }

    #[test]
    fn unknown_and_legacy_files_are_not_reinterpreted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("watch.sqlite3");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE old(id INTEGER);").unwrap();
        for v in [0, 1, SCHEMA + 1] {
            db.pragma_update(None, "user_version", v).unwrap();
            assert!(open(&path, 1).is_err());
            assert_eq!(version(&db).unwrap(), v);
        }
    }

    #[test]
    fn malformed_supported_schema_does_not_advance_generation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("watch.sqlite3");
        let db = open(&path, 10).unwrap();
        db.execute("DROP TABLE deliveries", []).unwrap();
        drop(db);
        let error = open(&path, 11).unwrap_err();
        assert!(format!("{error:#}").contains("missing required tables"));
        let old = open_read(&path).unwrap();
        assert_eq!(control(&old).unwrap().generation, 10);
        assert_eq!(version(&old).unwrap(), SCHEMA);
    }

    #[test]
    fn invalid_control_shape_cannot_commit_a_new_schema() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("watch.sqlite3");
        drop(open(&path, 10).unwrap());
        let mut definitions = STEPS.to_vec();
        definitions.push(Step::sql(
            "ALTER TABLE service_control RENAME COLUMN pause_epoch TO lost_epoch;",
        ));
        let error = open_with(&path, 11, &definitions).unwrap_err();
        assert!(format!("{error:#}").contains("read watch database control record"));
        let db = open_read(&path).unwrap();
        assert_eq!(version(&db).unwrap(), SCHEMA);
        assert_eq!(control(&db).unwrap().generation, 10);
    }

    #[test]
    fn changed_active_index_cannot_advance_generation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("watch.sqlite3");
        let db = open(&path, 10).unwrap();
        db.execute_batch("ALTER TABLE watches ADD COLUMN endedisnull INTEGER NOT NULL DEFAULT 1;")
            .unwrap();
        drop(db);
        for predicate in ["", " WHERE endedisnull"] {
            let db = Connection::open(&path).unwrap();
            db.execute_batch(&format!("DROP INDEX active_watch; CREATE UNIQUE INDEX active_watch ON watches (target_id, consumer){predicate};")).unwrap();
            drop(db);
            let error = open(&path, 11).unwrap_err();
            assert!(format!("{error:#}").contains("incompatible active_watch index"));
            let db = open_read(&path).unwrap();
            assert_eq!(control(&db).unwrap().generation, 10);
        }
    }

    #[test]
    fn backup_contains_committed_wal_rows_and_sequence_high_water() {
        let dir = tempfile::tempdir().unwrap();
        let directory = dir.path().canonicalize().unwrap();
        let db = open(&directory.join("watch.sqlite3"), 1).unwrap();
        db.execute_batch("PRAGMA wal_autocheckpoint=0; CREATE TABLE sample(id INTEGER PRIMARY KEY AUTOINCREMENT); INSERT INTO sample DEFAULT VALUES; INSERT INTO sample DEFAULT VALUES; DELETE FROM sample WHERE id=2;").unwrap();
        let path = backup(&db, &directory).unwrap();
        let restore_dir = tempfile::tempdir().unwrap();
        let restore_path = restore_dir
            .path()
            .canonicalize()
            .unwrap()
            .join("watch.sqlite3");
        fs::copy(path, &restore_path).unwrap();
        let copy = open(&restore_path, 1).unwrap();
        let id: i64 = copy
            .query_row("SELECT id FROM sample", [], |row| row.get(0))
            .unwrap();
        let high: i64 = copy
            .query_row(
                "SELECT seq FROM sqlite_sequence WHERE name='sample'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!((id, high), (1, 2));
        copy.execute("INSERT INTO sample DEFAULT VALUES", [])
            .unwrap();
        assert_eq!(copy.last_insert_rowid(), 3);
    }

    #[test]
    fn upgrade_from_schema_four_seeds_wake_authority_without_backfilling_old_deliveries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("watch.sqlite3");
        let db = open_with(&path, 10, &STEPS[..4]).unwrap();
        assert_eq!(version(&db).unwrap(), 4);
        db.execute(
            "INSERT INTO targets(id,target,generation,poll) VALUES('I_1','{}',1,'{}')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO watches(target_id,consumer,registered,expires,until_rule,groups) VALUES('I_1','local',100,200,'terminal','[]')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO events(target_id,key,observed,fact) VALUES('I_1','k1',111,'{}')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO deliveries(watch_id,event_id,consumer) VALUES(1,1,'local')",
            [],
        )
        .unwrap();
        drop(db);

        let upgraded = open(&path, 11).unwrap();
        assert_eq!(version(&upgraded).unwrap(), SCHEMA);
        let inc: String = upgraded
            .query_row(
                "SELECT value FROM metadata WHERE key='store_incarnation'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(inc.starts_with("alerts_"));
        let (authority, epoch, watermark, min_gen): (String, i64, i64, i64) = upgraded
            .query_row(
                "SELECT authority, authority_epoch, freshness_watermark_delivery_id, min_cutover_generation FROM wake_authority WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(authority, "alerts");
        assert_eq!(epoch, 1);
        assert_eq!(watermark, 1);
        assert_eq!(min_gen, 0);
        let outbox_rows: i64 = upgraded
            .query_row("SELECT COUNT(*) FROM wake_outbox", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            outbox_rows, 0,
            "migration must not retro-backfill pre-existing deliveries"
        );
    }

    #[test]
    fn upgrade_from_schema_five_preserves_existing_watches_deliveries_and_shadow_outbox() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("watch.sqlite3");
        let db = open_with(&path, 10, &STEPS[..5]).unwrap();
        assert_eq!(version(&db).unwrap(), 5);
        db.execute(
            "INSERT INTO targets(id,target,generation,poll) VALUES('PR_1','{}',1,'{}')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO watches(target_id,consumer,registered,expires,until_rule,groups) VALUES('PR_1','pi:alpha',100,200,'terminal','[]')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO events(target_id,key,observed,fact) VALUES('PR_1','k1',111,'{}')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO deliveries(watch_id,event_id,consumer) VALUES(1,1,'pi:alpha')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO wake_outbox(
                delivery_id,watch_id,event_id,consumer,wake_consumer,idempotency_key,
                requested_policy,payload,status,attempts,next_attempt_at,created_at,updated_at,
                settled_at,wake_store_incarnation_id,wake_delivery_id,wake_event_id
            ) VALUES (
                1,1,1,'pi:alpha','shadow:pi:alpha','pr-alerts:inc:delivery:1:shadow:pi:alpha',
                'inbox_only','{}','delivered',1,111,111,111,112,'wake_inc_1',42,'ev_42'
            )",
            [],
        )
        .unwrap();
        drop(db);

        let upgraded = open(&path, 11).unwrap();
        assert_eq!(version(&upgraded).unwrap(), SCHEMA);
        let row: (i64, String, i64, String, i64) = upgraded
            .query_row(
                "SELECT delivery_id, requested_policy, authority_epoch, ack_sync_status, wake_delivery_id
                 FROM wake_outbox WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(row, (1, "inbox_only".into(), 1, "none".into(), 42));
        let consumers: i64 = upgraded
            .query_row("SELECT COUNT(*) FROM wake_consumers", [], |r| r.get(0))
            .unwrap();
        assert_eq!(consumers, 0);
    }
}
