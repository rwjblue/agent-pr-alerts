use crate::{
    github::Github,
    model::*,
    poller,
    protocol::{
        self, ControlEnvelope, ControlReply, ControlRequest, Envelope, Frame, Hello, Phase, Request,
    },
    script,
    store::{OutboxAttemptAction, Store, Subscription},
    wake::{
        self, AckOutcome, AckSyncStatus, DrainItemResult, DrainReport, OutboxEntry, OutboxStatus,
        PublishOutcome, WakeConfig,
    },
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, DirBuilder, File, OpenOptions, TryLockError},
    io::{self, Read},
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex, MutexGuard, OnceLock,
        atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::BufReader,
    net::{UnixListener, UnixStream},
    signal::unix::{SignalKind, signal},
    sync::{Notify, Semaphore, mpsc, oneshot, watch},
    time::{Instant, sleep, timeout},
};

// This is the state-directory layout version, not the SQLite schema.
// Managed schema migrations keep using this same directory.
const DEFAULT_PROFILE: &str = "agent-pr-alerts/v2";
const IDLE: Duration = Duration::from_secs(4);
const SCRIPT_QUEUE: usize = 64;
const SCRIPT_CHILDREN: usize = 16;
mod managed;
use managed::{Ready, Startup};

#[derive(Clone)]
pub struct Paths {
    pub state: PathBuf,
    socket: PathBuf,
}

impl Paths {
    pub fn new() -> Result<Self> {
        let state = env::var_os("AGENT_PR_ALERTS_STATE_DIR")
            .map(PathBuf::from)
            .or_else(|| {
                env::var_os("XDG_STATE_HOME")
                    .filter(|p| !p.is_empty())
                    .map(PathBuf::from)
                    .or_else(|| env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/state")))
                    .map(|root| root.join(DEFAULT_PROFILE))
            })
            .context("set HOME or AGENT_PR_ALERTS_STATE_DIR")?;
        ensure!(
            state.is_absolute(),
            "state directory must be an absolute path"
        );
        let mut socket = state.join("rpc.sock");
        if socket.as_os_str().as_encoded_bytes().len() >= 103 {
            let hash = state
                .as_os_str()
                .as_encoded_bytes()
                .iter()
                .fold(0xcbf29ce484222325_u64, |h, b| {
                    (h ^ u64::from(*b)).wrapping_mul(0x100000001b3)
                });
            socket = PathBuf::from(format!(
                "/tmp/agent-pr-alerts-{}-{hash:016x}/rpc.sock",
                uid()
            ));
        }
        Ok(Self { state, socket })
    }

    fn prepare(&self) -> Result<()> {
        private_dir(&self.state)?;
        if let Some(parent) = self.socket.parent()
            && parent != self.state
        {
            private_dir(parent)?;
        }
        Ok(())
    }

    pub fn exists(&self) -> bool {
        self.state.join("watch.sqlite3").is_file()
    }
    pub fn stopped(&self) -> bool {
        managed::saved(self)
            .ok()
            .flatten()
            .is_some_and(|s| s.paused)
    }
}

fn uid() -> u32 {
    // geteuid has no arguments and cannot invalidate Rust memory.
    unsafe { libc::geteuid() }
}

fn private_dir(path: &Path) -> Result<()> {
    DirBuilder::new().mode(0o700).recursive(true).create(path)?;
    check_private_dir(path)
}

fn check_private_dir(path: &Path) -> Result<()> {
    let md = fs::symlink_metadata(path)?;
    ensure!(
        md.is_dir() && md.uid() == uid() && md.permissions().mode() & 0o077 == 0,
        "{} must be an owned, private directory (mode 0700)",
        path.display()
    );
    Ok(())
}
/// Read a cursor page directly: an older daemon must not silently ignore the cursor.
pub fn inbox_page(
    paths: &Paths,
    to: &str,
    after: i64,
    limit: u32,
    history: bool,
) -> Result<Vec<Delivery>> {
    consumer(to)?;
    if managed::saved(paths)?.is_none() {
        return Ok(Vec::new());
    }
    let db = crate::store::migrations::open_read(&managed::database(paths)?)?;
    Store::read_inbox(db, to, after, limit, history)
}

/// A snapshot coordinates an upgrade without waking an idle poller.
pub async fn inbox_snapshot(paths: &Paths, to: &str, after: Option<i64>) -> Result<Value> {
    consumer(to)?;
    if let Err(err) = managed::ensure_ready(
        paths,
        Start::Snapshot,
        Instant::now() + managed::SNAPSHOT_WAIT,
    )
    .await
    {
        if err.downcast_ref::<tokio::time::error::Elapsed>().is_some() {
            return Ok(json!({"updating":true}));
        }
        return Err(err);
    }
    if managed::saved(paths)?.is_none() {
        return Ok(serde_json::to_value(InboxSnapshot {
            cursor: after.unwrap_or_default(),
            ..Default::default()
        })?);
    }
    let db = crate::store::migrations::open_read(&managed::database(paths)?)?;
    Ok(serde_json::to_value(Store::read_snapshot(
        db,
        to,
        now(),
        after,
    )?)?)
}

/// Inspect Wake outbox configuration, authority, and counts without starting the service.
pub fn wake_status(paths: &Paths) -> Result<Value> {
    if managed::saved(paths)?.is_none() {
        return Ok(json!({
            "enabled": false,
            "initialized": false,
            "policy_ceiling": wake::HARD_POLICY,
            "config": WakeConfig::default(),
            "counts": wake::OutboxCounts::default(),
        }));
    }
    let db = crate::store::migrations::open_read(&managed::database(paths)?)?;
    Ok(Store::read_wake_status(db)?.unwrap_or_else(|| {
        json!({
            "enabled": false,
            "initialized": false,
            "policy_ceiling": wake::HARD_POLICY,
            "config": WakeConfig::default(),
            "counts": wake::OutboxCounts::default(),
        })
    }))
}

/// Inspect Wake outbox entries read-only without starting the service.
pub fn wake_outbox(
    paths: &Paths,
    status: Option<OutboxStatus>,
    to: Option<&str>,
    limit: u32,
) -> Result<Vec<OutboxEntry>> {
    if let Some(to) = to {
        consumer(to)?;
    }
    if managed::saved(paths)?.is_none() {
        return Ok(Vec::new());
    }
    let db = crate::store::migrations::open_read(&managed::database(paths)?)?;
    Store::read_wake_outbox(db, status, to, limit)
}

async fn acquire_offline_writer(paths: &Paths, deadline: Instant) -> Result<(File, File)> {
    paths.prepare()?;
    let lock_path = paths.state.join("launch.lock");
    loop {
        ensure!(
            Instant::now() < deadline,
            "service is still updating or starting; request was not sent"
        );
        let launch = lock_file(&lock_path)?;
        match launch.try_lock() {
            Ok(()) => {
                let service = lock_file(&paths.state.join("service.lock"))?;
                match service.try_lock() {
                    Ok(()) => return Ok((launch, service)),
                    Err(TryLockError::WouldBlock) => {
                        drop(launch);
                        managed::backoff().await;
                    }
                    Err(TryLockError::Error(err)) => return Err(err.into()),
                }
            }
            Err(TryLockError::WouldBlock) => managed::backoff().await,
            Err(TryLockError::Error(err)) => return Err(err.into()),
        }
    }
}

/// Persist Wake export configuration reversibly, working whether the daemon is running,
/// offline, or paused (never unpausing a stopped service).
pub async fn configure_wake(
    paths: &Paths,
    mut config: WakeConfig,
    retarget: bool,
) -> Result<Value> {
    config.validate()?;
    if config.enabled {
        config.try_canonicalize_binary();
    }
    let deadline = Instant::now() + managed::foreground_wait();
    if let Ready::Serving(_) = managed::ensure_ready(paths, Start::Snapshot, deadline).await?
        && let Some(val) = request(
            paths,
            Start::Never,
            Request::WakeConfigure {
                config: config.clone(),
                retarget,
            },
        )
        .await?
    {
        return Ok(val);
    }
    let (launch, service) = acquire_offline_writer(paths, deadline).await?;
    if managed::hello(paths).await?.is_some() {
        drop(service);
        drop(launch);
        if let Some(val) = request(
            paths,
            Start::Never,
            Request::WakeConfigure { config, retarget },
        )
        .await?
        {
            return Ok(val);
        }
        bail!("service stopped before accepting wake configuration");
    }
    let db_path = managed::database(paths)?;
    let mut store = Store::open_managed(&db_path, protocol::generation())?;
    let status = store.set_wake_config(&config, retarget, now())?;
    drop(store);
    drop(service);
    drop(launch);
    Ok(status)
}

/// Preflight Agent Wake and atomically cut over one consumer's wake authority to Agent Wake.
pub async fn cutover_wake(
    paths: &Paths,
    to: &str,
    mut config: WakeConfig,
    retarget: bool,
) -> Result<Value> {
    named_consumer(to)?;
    wake::consumer_id_for_cutover(to)?;
    config.canonicalize_binary()?;
    let preflight = wake::preflight(&config).await?;
    let deadline = Instant::now() + managed::foreground_wait();
    if let Ready::Serving(_) = managed::ensure_ready(paths, Start::Snapshot, deadline).await?
        && let Some(mut val) = request(
            paths,
            Start::Never,
            Request::WakeCutover {
                consumer: to.to_owned(),
                config: Some(config.clone()),
                retarget,
            },
        )
        .await?
    {
        val["preflight"] = serde_json::to_value(preflight)?;
        return Ok(val);
    }
    let (launch, service) = acquire_offline_writer(paths, deadline).await?;
    if managed::hello(paths).await?.is_some() {
        drop(service);
        drop(launch);
        if let Some(mut val) = request(
            paths,
            Start::Never,
            Request::WakeCutover {
                consumer: to.to_owned(),
                config: Some(config),
                retarget,
            },
        )
        .await?
        {
            val["preflight"] = serde_json::to_value(preflight)?;
            return Ok(val);
        }
        bail!("service stopped before accepting wake cutover");
    }
    let db_path = managed::database(paths)?;
    let mut store = Store::open_managed(&db_path, protocol::generation())?;
    let mut status =
        store.cutover_consumer(to, Some(&config), retarget, protocol::generation(), now())?;
    status["preflight"] = serde_json::to_value(preflight)?;
    drop(store);
    drop(service);
    drop(launch);
    Ok(status)
}

/// Reversibly roll back wake authority from Agent Wake back to Agent PR Alerts.
/// Works offline and never requires `agent-wake` to be installed or running.
pub async fn rollback_wake(paths: &Paths, to: Option<&str>) -> Result<Value> {
    if let Some(to) = to {
        named_consumer(to)?;
    }
    let deadline = Instant::now() + managed::foreground_wait();
    if let Ready::Serving(_) = managed::ensure_ready(paths, Start::Snapshot, deadline).await?
        && let Some(val) = request(
            paths,
            Start::Never,
            Request::WakeRollback {
                consumer: to.map(str::to_owned),
            },
        )
        .await?
    {
        return Ok(val);
    }
    let (launch, service) = acquire_offline_writer(paths, deadline).await?;
    if managed::hello(paths).await?.is_some() {
        drop(service);
        drop(launch);
        if let Some(val) = request(
            paths,
            Start::Never,
            Request::WakeRollback {
                consumer: to.map(str::to_owned),
            },
        )
        .await?
        {
            return Ok(val);
        }
        bail!("service stopped before accepting wake rollback");
    }
    let db_path = managed::database(paths)?;
    let mut store = Store::open_managed(&db_path, protocol::generation())?;
    let status = store.rollback_consumer(to, now())?;
    drop(store);
    drop(service);
    drop(launch);
    Ok(status)
}

/// Rotate the persisted `store_incarnation` token so subsequent newly created deliveries
/// (for example after restoring an older v5 backup whose `deliveries` AUTOINCREMENT
/// reissues prior IDs) get fresh idempotency keys and do not collide with prior receipts.
/// Already-enqueued outbox rows keep their frozen idempotency keys.
pub async fn rotate_wake_incarnation(paths: &Paths) -> Result<Value> {
    let deadline = Instant::now() + managed::foreground_wait();
    if let Ready::Serving(_) = managed::ensure_ready(paths, Start::Snapshot, deadline).await?
        && let Some(val) = request(paths, Start::Never, Request::WakeRotateIncarnation).await?
    {
        return Ok(val);
    }
    let (launch, service) = acquire_offline_writer(paths, deadline).await?;
    if managed::hello(paths).await?.is_some() {
        drop(service);
        drop(launch);
        if let Some(val) = request(paths, Start::Never, Request::WakeRotateIncarnation).await? {
            return Ok(val);
        }
        bail!("service stopped before rotating wake store incarnation");
    }
    let db_path = managed::database(paths)?;
    let mut store = Store::open_managed(&db_path, protocol::generation())?;
    let status = store.rotate_store_incarnation()?;
    drop(store);
    drop(service);
    drop(launch);
    Ok(status)
}

/// Trigger an immediate outbox delivery attempt (ignoring backoff).
/// When `delivery_id` is supplied, replays that outbox row's frozen handoff idempotently.
pub async fn drain_wake(paths: &Paths, delivery_id: Option<i64>) -> Result<DrainReport> {
    let deadline = Instant::now() + managed::foreground_wait();
    if let Ready::Serving(_) = managed::ensure_ready(paths, Start::Snapshot, deadline).await?
        && let Some(val) = request(paths, Start::Never, Request::WakeDrain { delivery_id }).await?
    {
        return Ok(serde_json::from_value(val)?);
    }
    if paths.stopped() {
        bail!("service was stopped; use service start to resume it");
    }
    if !paths.exists() {
        ensure!(
            delivery_id.is_none(),
            "no wake outbox entry found for delivery {}",
            delivery_id.unwrap_or_default()
        );
        return Ok(DrainReport::default());
    }
    let (launch, service) = acquire_offline_writer(paths, deadline).await?;
    if managed::hello(paths).await?.is_some() {
        drop(service);
        drop(launch);
        let val = request(paths, Start::Never, Request::WakeDrain { delivery_id })
            .await?
            .context("service stopped before completing wake drain")?;
        return Ok(serde_json::from_value(val)?);
    }
    let db_path = managed::database(paths)?;
    let mut store = Store::open_managed(&db_path, protocol::generation())?;
    if store.control()?.paused {
        bail!("service was stopped; use service start to resume it");
    }
    let config = store.wake_config()?;
    let report = drain_store_outbox(&mut store, &config, delivery_id, true).await?;
    drop(store);
    drop(service);
    drop(launch);
    Ok(report)
}

async fn deliver_outbox_with_store<F>(
    mut with_store: F,
    config: &WakeConfig,
    outbox_id: i64,
    force_republish: bool,
    report: &mut DrainReport,
) -> Result<()>
where
    F: FnMut(&mut dyn FnMut(&mut Store) -> Result<()>) -> Result<()>,
{
    let mut prepared: Option<OutboxAttemptAction> = None;
    with_store(&mut |store| {
        prepared = Some(store.prepare_outbox_attempt(outbox_id, now(), force_republish)?);
        Ok(())
    })?;
    match prepared.expect("prepare_outbox_attempt populated action") {
        OutboxAttemptAction::NotFound => return Ok(()),
        OutboxAttemptAction::AlreadySettled(_) => return Ok(()),
        OutboxAttemptAction::Skipped { entry, reason } => {
            report.attempted += 1;
            report.skipped += 1;
            report.results.push(DrainItemResult {
                outbox_id: entry.id,
                delivery_id: entry.delivery_id,
                wake_consumer: entry.wake_consumer,
                idempotency_key: entry.idempotency_key,
                status: OutboxStatus::Skipped,
                wake_delivery_id: None,
                wake_event_id: None,
                wake_store_incarnation_id: None,
                duplicate: None,
                error: Some(reason),
            });
        }
        OutboxAttemptAction::Expired { entry, reason } => {
            report.attempted += 1;
            report.expired += 1;
            report.results.push(DrainItemResult {
                outbox_id: entry.id,
                delivery_id: entry.delivery_id,
                wake_consumer: entry.wake_consumer,
                idempotency_key: entry.idempotency_key,
                status: OutboxStatus::Expired,
                wake_delivery_id: None,
                wake_event_id: None,
                wake_store_incarnation_id: None,
                duplicate: None,
                error: Some(reason),
            });
        }
        OutboxAttemptAction::Send(entry) => {
            report.attempted += 1;
            match wake::publish(config, &entry).await {
                PublishOutcome::Delivered(receipt) => {
                    let mut settled: Option<OutboxEntry> = None;
                    with_store(&mut |store| {
                        settled = Some(store.record_outbox_delivered(entry.id, &receipt, now())?);
                        Ok(())
                    })?;
                    let settled = settled.expect("record_outbox_delivered populated entry");
                    report.delivered += 1;
                    if receipt.duplicate {
                        report.duplicates += 1;
                    }
                    report.results.push(DrainItemResult {
                        outbox_id: settled.id,
                        delivery_id: settled.delivery_id,
                        wake_consumer: settled.wake_consumer,
                        idempotency_key: settled.idempotency_key,
                        status: OutboxStatus::Delivered,
                        wake_delivery_id: Some(receipt.delivery_id),
                        wake_event_id: Some(receipt.event_id),
                        wake_store_incarnation_id: Some(receipt.store_incarnation_id),
                        duplicate: Some(receipt.duplicate),
                        error: None,
                    });
                }
                PublishOutcome::Retryable(err) => {
                    with_store(&mut |store| store.record_outbox_retryable(entry.id, &err, now()))?;
                    report.retryable_failures += 1;
                    report.results.push(DrainItemResult {
                        outbox_id: entry.id,
                        delivery_id: entry.delivery_id,
                        wake_consumer: entry.wake_consumer,
                        idempotency_key: entry.idempotency_key,
                        status: entry.status,
                        wake_delivery_id: entry.wake_delivery_id,
                        wake_event_id: entry.wake_event_id,
                        wake_store_incarnation_id: entry.wake_store_incarnation_id,
                        duplicate: None,
                        error: Some(err),
                    });
                }
                PublishOutcome::Permanent { code, message } => {
                    let full = format!("{code}: {message}");
                    with_store(&mut |store| {
                        store.record_outbox_permanent_failure(entry.id, &full, now())
                    })?;
                    report.permanent_failures += 1;
                    report.results.push(DrainItemResult {
                        outbox_id: entry.id,
                        delivery_id: entry.delivery_id,
                        wake_consumer: entry.wake_consumer,
                        idempotency_key: entry.idempotency_key,
                        status: OutboxStatus::FailedPermanent,
                        wake_delivery_id: None,
                        wake_event_id: None,
                        wake_store_incarnation_id: None,
                        duplicate: None,
                        error: Some(full),
                    });
                }
            }
        }
    }
    Ok(())
}

async fn sync_ack_with_store<F>(
    mut with_store: F,
    config: &WakeConfig,
    entry: &OutboxEntry,
    report: &mut DrainReport,
) -> Result<()>
where
    F: FnMut(&mut dyn FnMut(&mut Store) -> Result<()>) -> Result<()>,
{
    let (Some(incarnation), Some(wake_delivery_id)) = (
        entry.wake_store_incarnation_id.as_deref(),
        entry.wake_delivery_id,
    ) else {
        return Ok(());
    };
    report.ack_attempted += 1;
    match wake::ack(config, incarnation, &entry.wake_consumer, wake_delivery_id).await {
        AckOutcome::Synced => {
            with_store(&mut |store| store.record_ack_synced(entry.id, now()))?;
            report.ack_synced += 1;
        }
        AckOutcome::Retryable(err) => {
            with_store(&mut |store| store.record_ack_retryable(entry.id, &err, now()))?;
            report.ack_retryable_failures += 1;
        }
        AckOutcome::Permanent { code, message } => {
            let full = format!("{code}: {message}");
            with_store(&mut |store| store.record_ack_permanent_failure(entry.id, &full, now()))?;
            report.ack_permanent_failures += 1;
        }
    }
    Ok(())
}

async fn drain_store_outbox(
    store: &mut Store,
    config: &WakeConfig,
    delivery_id: Option<i64>,
    ignore_backoff: bool,
) -> Result<DrainReport> {
    let mut report = DrainReport::default();
    if let Some(id) = delivery_id {
        let entry = store
            .outbox_by_delivery(id)?
            .with_context(|| format!("no wake outbox entry found for delivery {id}"))?;
        deliver_outbox_with_store(|f| f(store), config, entry.id, true, &mut report).await?;
        if let Some(refreshed) = store.outbox_by_delivery(id)?
            && refreshed.ack_sync_status == AckSyncStatus::Pending
        {
            sync_ack_with_store(|f| f(store), config, &refreshed, &mut report).await?;
        }
    } else {
        let publish_enabled = config.enabled || store.has_cutover_consumers()?;
        let rows = store.due_outbox(now(), ignore_backoff, 100)?;
        for entry in rows {
            if !publish_enabled && entry.attempts == 0 {
                continue;
            }
            deliver_outbox_with_store(|f| f(store), config, entry.id, false, &mut report).await?;
        }
        let ack_rows = store.due_ack_syncs(now(), ignore_backoff, 100)?;
        for entry in ack_rows {
            sync_ack_with_store(|f| f(store), config, &entry, &mut report).await?;
        }
    }
    let counts = store.outbox_counts()?;
    report.pending_remaining = counts.pending;
    report.ack_pending_remaining = counts.ack_sync_pending;
    Ok(report)
}

fn lock_file(path: &Path) -> Result<File> {
    Ok(OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?)
}
fn remove_file(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub enum Start {
    Never,
    Existing,
    Resume,
    Snapshot,
}

impl Start {
    pub fn parse_mode(value: &str) -> Result<Self> {
        match value {
            "existing" => Ok(Self::Existing),
            "resume" => Ok(Self::Resume),
            "snapshot" => Ok(Self::Snapshot),
            _ => bail!("invalid internal startup mode"),
        }
    }

    fn mode(self) -> &'static str {
        match self {
            Self::Existing => "existing",
            Self::Resume => "resume",
            Self::Snapshot => "snapshot",
            Self::Never => unreachable!("Never cannot launch a child"),
        }
    }
}

async fn try_connect(paths: &Paths) -> Result<Option<UnixStream>> {
    match UnixStream::connect(&paths.socket).await {
        Ok(stream) => {
            check_private_dir(&paths.state)?;
            check_private_dir(paths.socket.parent().context("socket has no parent")?)?;
            let md = match fs::symlink_metadata(&paths.socket) {
                Ok(md) => md,
                Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(err) => return Err(err.into()),
            };
            ensure!(
                md.file_type().is_socket() && md.uid() == uid(),
                "not an owned service socket"
            );
            Ok(Some(stream))
        }
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            Ok(None)
        }
        Err(err) => Err(err).context("connect to private Agent PR Alerts socket"),
    }
}

struct SocketGuard(PathBuf);
impl Drop for SocketGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub(crate) struct App {
    store: Mutex<Store>,
    pub(crate) github: tokio::sync::Mutex<Github>,
    pub(crate) changes: watch::Sender<u64>,
    stopped: AtomicBool,
    pause_epoch: AtomicI64,
    draining: AtomicBool,
    in_flight: AtomicUsize,
    lifecycle: Notify,
    drain_peer: Mutex<Option<UnixStream>>,
    poll: OnceLock<tokio::task::AbortHandle>,
    scripts: mpsc::Sender<i64>,
    wake_notify: Notify,
    wake_drain_lock: tokio::sync::Mutex<()>,
    hello: Hello,
    state: PathBuf,
}

impl App {
    fn phase(&self) -> Phase {
        if self.draining.load(Ordering::Relaxed) || self.stopped.load(Ordering::Relaxed) {
            Phase::Draining
        } else {
            Phase::Ready
        }
    }

    fn hello(&self) -> Hello {
        Hello {
            phase: self.phase(),
            pause_epoch: self.pause_epoch.load(Ordering::Relaxed),
            ..self.hello.clone()
        }
    }

    fn begin_drain(&self, instance: &str, target_generation: i64) -> Result<()> {
        ensure!(instance == self.hello.instance, "daemon instance changed");
        ensure!(
            target_generation > self.hello.generation,
            "replacement must be a newer daemon generation"
        );
        ensure!(self.phase() == Phase::Ready, "daemon is already stopping");
        // A Tokio timer cannot run while the main thread is in SQLite. Arm a
        // self-only watchdog before accepting this irreversible transition.
        let deadline = std::time::Instant::now() + protocol::DRAIN_GRACE;
        std::thread::Builder::new()
            .name("upgrade-drain".into())
            .spawn(move || {
                std::thread::sleep(deadline.saturating_duration_since(std::time::Instant::now()));
                // No user destructors, atexit callbacks, or external PID lookup.
                unsafe { libc::_exit(75) }
            })?;
        self.draining.store(true, Ordering::Relaxed);
        if let Some(poll) = self.poll.get() {
            poll.abort();
        }
        self.changed();
        self.lifecycle.notify_one();
        Ok(())
    }

    pub(crate) fn paused(&self) -> Result<bool> {
        Ok(self.store()?.control()?.paused)
    }

    fn resume(&self, expected: i64) -> Result<()> {
        let db = self.store()?;
        let control = db.control()?;
        ensure!(
            control.pause_epoch == expected,
            "a newer pause or resume was committed; request was not admitted"
        );
        if control.paused {
            let resumed = db.set_pause(false)?;
            self.pause_epoch
                .store(resumed.pause_epoch, Ordering::Relaxed);
            self.changed();
        }
        Ok(())
    }

    pub(crate) fn store(&self) -> Result<MutexGuard<'_, Store>> {
        self.store
            .lock()
            .map_err(|_| anyhow!("watch store unavailable"))
    }
    pub(crate) async fn authenticate(&self, github: &mut Github) -> Result<()> {
        let actor = github.actor().await?;
        self.store()?.bind_actor(&actor)
    }
    pub(crate) fn changed(&self) {
        self.changes.send_modify(|n| *n = n.wrapping_add(1));
    }
    pub(crate) fn save(
        &self,
        job: &Job,
        facts: Vec<Fact>,
        terminal: Option<(State, i64)>,
        complete: bool,
        at: i64,
    ) -> Result<()> {
        let outcome = self.store()?.save(job, facts, terminal, complete, at)?;
        let mut skipped = 0;
        for id in outcome.scripts {
            if self.scripts.try_send(id).is_err() {
                skipped += 1;
            }
        }
        if skipped != 0 {
            eprintln!("agent-pr-alerts: script queue full; {skipped} deliveries left unread");
        }
        if outcome.wake_enqueued > 0 {
            self.wake_notify.notify_one();
        }
        self.changed();
        Ok(())
    }

    async fn drain_wake_outbox(
        &self,
        delivery_id: Option<i64>,
        ignore_backoff: bool,
    ) -> Result<DrainReport> {
        let _guard = self.wake_drain_lock.lock().await;
        let config = self.store()?.wake_config()?;
        let mut report = DrainReport::default();
        if let Some(id) = delivery_id {
            let entry = self
                .store()?
                .outbox_by_delivery(id)?
                .with_context(|| format!("no wake outbox entry found for delivery {id}"))?;
            deliver_outbox_with_store(
                |f| {
                    let mut db = self.store()?;
                    f(&mut db)
                },
                &config,
                entry.id,
                true,
                &mut report,
            )
            .await?;
            let refreshed = self.store()?.outbox_by_delivery(id)?;
            if let Some(refreshed) = refreshed
                && refreshed.ack_sync_status == AckSyncStatus::Pending
            {
                sync_ack_with_store(
                    |f| {
                        let mut db = self.store()?;
                        f(&mut db)
                    },
                    &config,
                    &refreshed,
                    &mut report,
                )
                .await?;
            }
        } else {
            let publish_enabled = config.enabled || self.store()?.has_cutover_consumers()?;
            let rows = self.store()?.due_outbox(now(), ignore_backoff, 100)?;
            for entry in rows {
                if self.phase() != Phase::Ready {
                    break;
                }
                if !publish_enabled && entry.attempts == 0 {
                    continue;
                }
                deliver_outbox_with_store(
                    |f| {
                        let mut db = self.store()?;
                        f(&mut db)
                    },
                    &config,
                    entry.id,
                    false,
                    &mut report,
                )
                .await?;
                tokio::task::yield_now().await;
            }
            let ack_rows = self.store()?.due_ack_syncs(now(), ignore_backoff, 100)?;
            for entry in ack_rows {
                if self.phase() != Phase::Ready {
                    break;
                }
                sync_ack_with_store(
                    |f| {
                        let mut db = self.store()?;
                        f(&mut db)
                    },
                    &config,
                    &entry,
                    &mut report,
                )
                .await?;
                tokio::task::yield_now().await;
            }
        }
        let counts = self.store()?.outbox_counts()?;
        report.pending_remaining = counts.pending;
        report.ack_pending_remaining = counts.ack_sync_pending;
        Ok(report)
    }

    async fn export_wake_outbox(&self) {
        let mut changes = self.changes.subscribe();
        loop {
            if self.phase() != Phase::Ready {
                break;
            }
            match self.store().and_then(|db| {
                let paused = db.control()?.paused;
                let active = db.wake_config()?.enabled
                    || db.has_cutover_consumers()?
                    || db.has_active_wake_outbox()?;
                Ok((paused, active))
            }) {
                Ok((true, _)) | Ok((_, false)) => {
                    tokio::select! {
                        _ = self.wake_notify.notified() => {},
                        res = changes.changed() => if res.is_err() { break; },
                    }
                    continue;
                }
                Ok((false, true)) => {}
                Err(err) => {
                    eprintln!("agent-pr-alerts: wake outbox state check failed: {err:#}");
                    sleep(Duration::from_secs(1)).await;
                    continue;
                }
            }
            if let Err(err) = self.drain_wake_outbox(None, false).await {
                eprintln!("agent-pr-alerts: wake outbox export failed: {err:#}");
            }
            let wait = match self.store().and_then(|db| db.next_outbox_due()) {
                Ok(Some(due)) => {
                    let delta = (due - now()).clamp(0, 5) as u64;
                    Duration::from_millis((delta * 1000).max(150))
                }
                _ => Duration::from_secs(5),
            };
            tokio::select! {
                _ = self.wake_notify.notified() => {},
                res = changes.changed() => if res.is_err() { break; },
                _ = sleep(wait) => {},
            }
        }
    }

    async fn dispatch_scripts(&self, mut queue: mpsc::Receiver<i64>) {
        let children = Arc::new(Semaphore::new(SCRIPT_CHILDREN));
        while let Some(id) = queue.recv().await {
            if self.phase() != Phase::Ready {
                break;
            }
            if let Err(error) = self.dispatch_script(id, &children).await {
                eprintln!("agent-pr-alerts: script delivery {id} left unread: {error:#}");
            }
            tokio::task::yield_now().await;
        }
    }

    async fn dispatch_script(&self, id: i64, children: &Arc<Semaphore>) -> Result<()> {
        let Some((path, delivery)) = self.store()?.script_delivery(id)? else {
            return Ok(());
        };
        let permit = children
            .clone()
            .try_acquire_owned()
            .context("too many running scripts")?;
        let to = delivery.consumer.clone();
        let state = self.state.clone();
        let (ready, prepared) = oneshot::channel();
        let (start, admitted) = oneshot::channel();
        let (result, launched) = oneshot::channel();
        // File IO and the OS exec handshake can stall. Never do them on the
        // service reactor or use its blocking pool (shutdown would join it).
        std::thread::Builder::new()
            .name("script-delivery".into())
            .spawn(move || {
                let _permit = permit;
                let input = match script::prepare(&state, &delivery) {
                    Ok(input) => input,
                    Err(err) => {
                        let _ = ready.send(Err(err));
                        return;
                    }
                };
                if ready.send(Ok(())).is_err() || admitted.blocking_recv().is_err() {
                    return;
                }
                match script::spawn(&path, input) {
                    Ok(mut child) => {
                        let _ = result.send(Ok(()));
                        let _ = child.reap();
                    }
                    Err(err) => {
                        let _ = result.send(Err(err));
                    }
                }
            })
            .context("start script delivery worker")?;
        prepared
            .await
            .context("script preparation ended unexpectedly")??;
        if self.phase() != Phase::Ready || !self.store()?.script_pending(id)? {
            return Ok(());
        }
        start
            .send(())
            .map_err(|_| anyhow!("script launch worker disconnected"))?;
        launched
            .await
            .context("script launch ended unexpectedly")??;
        self.store()?.ack(&[id], &to, now())?;
        self.changed();
        Ok(())
    }

    async fn add_watch(&self, input: &str, sub: Subscription<'_>, mode: AddMode) -> Result<Value> {
        if sub.script.is_none() {
            named_consumer(sub.consumer)?;
        } else {
            consumer(sub.consumer)?;
        }
        ensure!(
            (1..=MAX_TTL).contains(&sub.ttl.unwrap_or(MAX_TTL)),
            "watch duration must be between 1s and 7d"
        );
        let selector: Selector = input.parse()?;
        match mode {
            AddMode::Numbered => ensure!(
                matches!(selector.selection, Selection::Numbered { .. }),
                "expected a PR or issue selector"
            ),
            AddMode::Commit => ensure!(
                matches!(selector.selection, Selection::Commit(_)),
                "expected a commit URL or owner/repo@SHA"
            ),
            AddMode::LandingCommit => ensure!(
                matches!(
                    selector.selection,
                    Selection::Numbered {
                        kind: None | Some(Resource::Pull),
                        ..
                    }
                ),
                "--merge-commit requires a pull request"
            ),
        }
        let merge_commit = matches!(mode, AddMode::LandingCommit);
        let target = {
            let mut github = self.github.lock().await;
            self.authenticate(&mut github).await?;
            github.resolve(&selector, merge_commit).await?
        };
        // A PR alias must keep identifying the PR watch, not its landing commit.
        let alias = if merge_commit {
            target.selector().key()
        } else {
            selector.key()
        };
        let watched = self.store()?.add(&target, &alias, sub, now())?;
        self.changed();
        Ok(serde_json::to_value(watched)?)
    }

    async fn request(&self, request: Request) -> Result<Value> {
        let at = now();
        if !matches!(request, Request::Status | Request::Stop) && self.store()?.expire(at)? {
            self.changed();
        }
        match request {
            Request::Add {
                target,
                consumer: to,
                ttl,
                until,
                groups,
                all_groups,
            } => {
                self.add_watch(
                    &target,
                    Subscription::new(&to, ttl, until, &groups).with_explicit_all(all_groups),
                    AddMode::Numbered,
                )
                .await
            }
            Request::AddCommit {
                target,
                consumer: to,
                ttl,
                merge_commit,
            } => {
                self.add_watch(
                    &target,
                    Subscription::new(&to, Some(ttl), Until::Expiry, &[Group::Ci]),
                    if merge_commit {
                        AddMode::LandingCommit
                    } else {
                        AddMode::Commit
                    },
                )
                .await
            }
            Request::AddScript {
                target,
                script,
                ttl,
                until,
                groups,
                all_groups,
                merge_commit,
            } => {
                ensure!(
                    !all_groups || groups.is_empty(),
                    "use --events all by itself, not with other event groups"
                );
                // The CLI checks executability; avoid potentially blocking file IO here.
                let to = script::consumer(&script)?;
                let mode = if merge_commit {
                    AddMode::LandingCommit
                } else if matches!(target.parse::<Selector>()?.selection, Selection::Commit(_)) {
                    AddMode::Commit
                } else {
                    AddMode::Numbered
                };
                if !matches!(mode, AddMode::Numbered) {
                    ensure!(
                        until.is_none_or(|rule| rule == Until::Expiry)
                            && groups.iter().all(|&group| group == Group::Ci),
                        "commit watches only support --until expiry and --events ci or all"
                    );
                    self.add_watch(
                        &target,
                        Subscription::new(&to, ttl, Until::Expiry, &[Group::Ci])
                            .with_script(&script),
                        mode,
                    )
                    .await
                } else {
                    self.add_watch(
                        &target,
                        Subscription::new(&to, ttl, until.unwrap_or_default(), &groups)
                            .with_explicit_all(all_groups)
                            .with_script(&script),
                        mode,
                    )
                    .await
                }
            }
            Request::List { consumer, history } => Ok(serde_json::to_value(
                self.store()?.list(&consumer, history)?,
            )?),
            Request::Remove { target, consumer } => {
                let removed = self.store()?.remove(&target, &consumer, at)?;
                if removed {
                    self.changed();
                }
                Ok(json!({"removed":removed}))
            }
            Request::Inbox {
                consumer,
                limit,
                history,
            } => Ok(serde_json::to_value(
                self.store()?.inbox(&consumer, 0, limit, history)?,
            )?),
            Request::Count { consumer } => {
                let db = self.store()?;
                Ok(
                    json!({"unread":db.unread(&consumer)?,"active_watches":db.active(Some(&consumer),at)?}),
                )
            }
            Request::Show { consumer, id, body } => {
                let (delivery, node) = self.store()?.show(id, &consumer)?;
                let mut reply = json!({"delivery":delivery});
                if body && let Some(node) = node {
                    let mut github = self.github.lock().await;
                    let result = match self.authenticate(&mut github).await {
                        Ok(()) => github.body(&node).await,
                        Err(e) => Err(e),
                    };
                    match result {
                        Ok(body) => reply["body"] = json!(body),
                        Err(err) => reply["body_unavailable"] = json!(err.to_string()),
                    }
                }
                Ok(reply)
            }
            Request::Ack { consumer, ids } => {
                self.store()?.ack(&ids, &consumer, at)?;
                self.wake_notify.notify_one();
                self.changed();
                Ok(json!({"acked":ids}))
            }
            Request::Status | Request::Resume => {
                let db = self.store()?;
                let jobs = db.jobs(at)?;
                let rate = self.github.try_lock().ok().map(|g| g.rates());
                let coverage=jobs.iter().map(|j| {
                    let mut row = json!({
                    "target":j.target.url(),"last_ok_at":j.poll.last_ok,"next_poll_at":j.poll.next_poll,
                    "next_sweep_at":j.target.is_pull().then_some(j.poll.next_sweep),
                    "base_error":j.poll.base_error,"ci_error":j.poll.ci_error,"sweep_error":j.poll.sweep_error,
                    "timeline_paging":j.poll.timeline.is_some(), "finalizing":j.finalizing,
                    "ci_paging":j.poll.check_scan.is_some(),"reviews_to_hydrate":j.poll.pending_reviews.len(),
                    "hydrate_error":j.poll.hydrate_error,"inline_checkpoint":j.target.is_pull().then_some(j.poll.inline_checkpoint),
                    });
                    if j.target.commit_sha().is_some() {
                        row["failing_checks"] = json!(j.poll.failing_checks().collect::<Vec<_>>());
                    }
                    row
                }).collect::<Vec<_>>();
                let wake_export = db.wake_status()?;
                Ok(
                    json!({"running":true,"pid":std::process::id(),"version":env!("CARGO_PKG_VERSION"),"state_dir":self.state,"active_watches":db.active(None,at)?,"targets":jobs.len(),"rate":rate,"coverage":coverage,"wake_export":wake_export}),
                )
            }
            Request::Stop => {
                let paused = self.store()?.set_pause(true)?;
                self.pause_epoch
                    .store(paused.pause_epoch, Ordering::Relaxed);
                self.stopped.store(true, Ordering::Relaxed);
                if let Some(poll) = self.poll.get() {
                    poll.abort();
                }
                self.changed();
                self.lifecycle.notify_one();
                Ok(json!({"stopped":true}))
            }
            Request::WakeConfigure { config, retarget } => {
                let status = self.store()?.set_wake_config(&config, retarget, now())?;
                if config.enabled {
                    self.wake_notify.notify_one();
                }
                self.changed();
                Ok(status)
            }
            Request::WakeCutover {
                consumer,
                config,
                retarget,
            } => {
                let status = self.store()?.cutover_consumer(
                    &consumer,
                    config.as_ref(),
                    retarget,
                    protocol::generation(),
                    now(),
                )?;
                self.wake_notify.notify_one();
                self.changed();
                Ok(status)
            }
            Request::WakeRollback { consumer } => {
                let status = self
                    .store()?
                    .rollback_consumer(consumer.as_deref(), now())?;
                self.wake_notify.notify_one();
                self.changed();
                Ok(status)
            }
            Request::WakeDrain { delivery_id } => {
                let report = self.drain_wake_outbox(delivery_id, true).await?;
                Ok(serde_json::to_value(report)?)
            }
            Request::WakeRotateIncarnation => {
                let status = self.store()?.rotate_store_incarnation()?;
                self.changed();
                Ok(status)
            }
            Request::Follow { .. } => bail!("follow requires a streaming connection"),
        }
    }

    async fn follow(&self, stream: &mut UnixStream, to: &str) -> Result<()> {
        consumer(to)?;
        let mut changes = self.changes.subscribe();
        let mut after = 0;
        loop {
            if self.draining.load(Ordering::Relaxed) {
                protocol::send(stream, &Frame::Updating).await?;
                return Ok(());
            }
            if self.stopped.load(Ordering::Relaxed) {
                break;
            }
            let (events, watching) = {
                let db = self.store()?;
                (
                    db.inbox(to, after, 100, false)?,
                    db.active(Some(to), now())? > 0,
                )
            };
            if events.is_empty() {
                if !watching {
                    break;
                }
                let mut unexpected = [0; 1];
                tokio::select! {
                    change = changes.changed() => if change.is_err() { break; },
                    ready = stream.readable() => {
                        ready?;
                        match stream.try_read(&mut unexpected) {
                            Ok(_) => return Ok(()), // The follower closed or sent an unexpected second request.
                            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {}
                            Err(err) => return Err(err.into()),
                        }
                    }
                }
                continue;
            }
            for delivery in events {
                after = delivery.id;
                protocol::send(
                    stream,
                    &Frame::Event {
                        delivery: Box::new(delivery),
                    },
                )
                .await?;
            }
        }
        protocol::send(stream, &Frame::End).await
    }
}

enum AddMode {
    Numbered,
    Commit,
    LandingCommit,
}

struct InFlight<'a>(&'a App);
impl<'a> InFlight<'a> {
    fn enter(app: &'a App) -> Self {
        app.in_flight.fetch_add(1, Ordering::Relaxed);
        Self(app)
    }
}
impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        self.0.in_flight.fetch_sub(1, Ordering::Relaxed);
        self.0.lifecycle.notify_one();
    }
}

async fn control(app: &App, mut stream: UnixStream, value: Value) -> Result<()> {
    let frame: ControlEnvelope = serde_json::from_value(value)?;
    if frame.control != protocol::CONTROL_VERSION {
        return protocol::send(
            &mut stream,
            &ControlReply::Error {
                message: "unsupported lifecycle protocol".into(),
            },
        )
        .await;
    }
    match frame.request {
        ControlRequest::Hello => {
            protocol::send(&mut stream, &ControlReply::Hello { hello: app.hello() }).await
        }
        ControlRequest::PrepareUpgrade {
            instance,
            target_generation,
        } => {
            if let Err(err) = app.begin_drain(&instance, target_generation) {
                return protocol::send(
                    &mut stream,
                    &ControlReply::Error {
                        message: err.to_string(),
                    },
                )
                .await;
            }
            let _permit = InFlight::enter(app);
            let sent = protocol::send(
                &mut stream,
                &ControlReply::Draining {
                    grace_ms: protocol::DRAIN_GRACE.as_millis() as u64,
                },
            )
            .await;
            if sent.is_ok() {
                *app.drain_peer
                    .lock()
                    .map_err(|_| anyhow!("drain connection unavailable"))? = Some(stream);
            }
            sent
        }
    }
}

fn instance_id() -> Result<String> {
    let mut bytes = [0; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(format!("{:032x}", u128::from_le_bytes(bytes)))
}

async fn handle(app: Arc<App>, mut stream: UnixStream) -> Result<()> {
    let mut reader = BufReader::new(&mut stream);
    let Some(value) = timeout(
        Duration::from_secs(3),
        protocol::read::<Value>(&mut reader, 16 * 1024),
    )
    .await??
    else {
        return Ok(());
    };
    if value.get("control").is_some() {
        return control(&app, stream, value).await;
    }
    let envelope: Envelope = serde_json::from_value(value)?;
    if envelope.version != protocol::VERSION {
        return protocol::send(
            &mut stream,
            &Frame::Error {
                message: "local application protocol version mismatch".into(),
            },
        )
        .await;
    }
    if envelope.instance != app.hello.instance || app.phase() != Phase::Ready {
        return protocol::send(
            &mut stream,
            &Frame::NotAdmitted {
                message: "daemon is updating or instance changed".into(),
            },
        )
        .await;
    }
    match &envelope.request {
        Request::Add { .. }
        | Request::AddCommit { .. }
        | Request::AddScript { .. }
        | Request::Resume => {
            let resume = envelope
                .pause_epoch
                .context("resume epoch is missing")
                .and_then(|epoch| app.resume(epoch));
            if let Err(err) = resume {
                return protocol::send(
                    &mut stream,
                    &Frame::Error {
                        message: err.to_string(),
                    },
                )
                .await;
            }
        }
        Request::Status
        | Request::Stop
        | Request::WakeConfigure { .. }
        | Request::WakeRotateIncarnation => (),
        _ if app.paused()? => {
            return protocol::send(
                &mut stream,
                &Frame::Error {
                    message: "service was stopped; use service start to resume it".into(),
                },
            )
            .await;
        }
        _ => (),
    }
    if let Request::Follow { consumer } = envelope.request {
        protocol::send(&mut stream, &Frame::Ok { value: Value::Null }).await?;
        if let Err(err) = app.follow(&mut stream, &consumer).await {
            let _ = protocol::send(
                &mut stream,
                &Frame::Error {
                    message: err.to_string(),
                },
            )
            .await;
        }
        return Ok(());
    }
    let _guard = InFlight::enter(&app);
    let frame = match app.request(envelope.request).await {
        Ok(value) => Frame::Ok { value },
        Err(err) => Frame::Error {
            message: format!("{err:#}"),
        },
    };
    protocol::send(&mut stream, &frame).await
}

pub async fn run(paths: Paths, detached: bool, mode: Option<Start>) -> Result<()> {
    if detached {
        let mut watchdog = managed::BootWatch::start()?;
        let result = async {
            ensure!(
                unsafe { libc::setsid() } >= 0,
                "detach service: {}",
                io::Error::last_os_error()
            );
            let start = mode.context("missing internal startup mode")?;
            let launch = managed::inherited_lock(&paths)?;
            run_owned(paths, launch, start, Some(&mut watchdog)).await
        }
        .await;
        if let Err(err) = &result
            && watchdog.armed()
        {
            watchdog.finish(Startup::Error {
                message: format!("{err:#}"),
            });
        }
        return result;
    }
    ensure!(mode.is_none(), "--launch-mode is internal");
    paths.prepare()?;
    let launch = lock_file(&paths.state.join("launch.lock"))?;
    launch
        .try_lock()
        .context("another service launcher owns the state directory")?;
    run_owned(paths, launch, Start::Resume, None).await
}

async fn run_owned(
    paths: Paths,
    launch: File,
    start: Start,
    mut boot: Option<&mut managed::BootWatch>,
) -> Result<()> {
    let detached = boot.is_some();
    // Validate local prerequisites before asking a healthy daemon to exit.
    let db_path = managed::database(&paths)?;
    let _ = managed::saved(&paths)?;
    let github = Github::new()?;
    let instance = instance_id()?;
    let mut term = signal(SignalKind::terminate())?;
    let mut int = signal(SignalKind::interrupt())?;
    let (lock, replacing) = managed::replacement_lock(&paths, detached).await?;
    // Only the service.lock owner can repair a stale, owned socket.
    if let Ok(md) = fs::symlink_metadata(&paths.socket) {
        ensure!(
            md.file_type().is_socket() && md.uid() == uid() && try_connect(&paths).await?.is_none(),
            "refusing to replace a live or non-service socket"
        );
        remove_file(&paths.socket)?;
    }
    #[cfg(debug_assertions)]
    if replacing {
        managed::wait_for_test_startup_gate(&instance).await?;
    }
    let store = Store::open_managed(&db_path, protocol::generation())?;
    let mut control = store.control()?;
    if !detached && control.paused {
        control = store.set_pause(false)?;
    }
    let paused = control.paused;
    if (start == Start::Snapshot && !replacing) || (start != Start::Resume && paused) {
        drop(store);
        drop(lock);
        if let Some(boot) = boot {
            boot.finish(Startup::Offline);
        }
        drop(launch);
        return Ok(());
    }
    let listener =
        UnixListener::bind(&paths.socket).context("bind private Agent PR Alerts socket")?;
    let socket = SocketGuard(paths.socket.clone());
    let hello = Hello {
        release: env!("CARGO_PKG_VERSION").into(),
        generation: protocol::generation(),
        rpc: vec![protocol::VERSION],
        schema: crate::store::migrations::SCHEMA,
        instance,
        pause_epoch: control.pause_epoch,
        phase: Phase::Ready,
    };
    let (scripts, script_queue) = mpsc::channel(SCRIPT_QUEUE);
    let app = Arc::new(App {
        store: Mutex::new(store),
        github: tokio::sync::Mutex::new(github),
        changes: watch::channel(0).0,
        stopped: AtomicBool::new(false),
        pause_epoch: AtomicI64::new(control.pause_epoch),
        draining: AtomicBool::new(false),
        in_flight: AtomicUsize::new(0),
        lifecycle: Notify::new(),
        drain_peer: Mutex::new(None),
        poll: OnceLock::new(),
        scripts,
        wake_notify: Notify::new(),
        wake_drain_lock: tokio::sync::Mutex::new(()),
        hello,
        state: paths.state,
    });
    let dispatcher = {
        let app = app.clone();
        tokio::spawn(async move { app.dispatch_scripts(script_queue).await })
    };
    let wake_exporter = {
        let app = app.clone();
        tokio::spawn(async move { app.export_wake_outbox().await })
    };
    let mut poll = tokio::spawn(poller::run(app.clone()));
    app.poll
        .set(poll.abort_handle())
        .expect("set poll handle once");
    if let Some(boot) = boot.take() {
        boot.finish(Startup::Ready { hello: app.hello() });
    }
    managed::release_launch_lock(launch, detached);
    let mut poll_done = false;
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    let mut idle_since = None;
    let mut connections = tokio::task::JoinSet::new();
    let result: Result<()> = loop {
        if app.phase() == Phase::Draining && app.in_flight.load(Ordering::Relaxed) == 0 {
            break Ok(());
        }
        tokio::select! {
            _=app.lifecycle.notified()=>(),
            Some(_) = connections.join_next(), if !connections.is_empty()=>(),
            incoming=listener.accept()=> {
                match incoming {
                    Ok((stream, _)) if connections.len() < 256 => { connections.spawn(handle(app.clone(), stream)); }
                    Ok(_) => (),
                    Err(err) => break Err(err.into()),
                }
            },
            done=&mut poll, if !poll_done=>{
                poll_done = true;
                if app.phase() == Phase::Ready { break done.context("poller failed").and_then(|result| result); }
            },
            _=term.recv()=>break Ok(()),
            _=int.recv()=>break Ok(()),
            _=tick.tick()=>{
                match app
                    .store()
                    .and_then(|db| Ok((db.active(None, now())?, db.has_active_wake_outbox()?)))
                {
                    Ok((0, false))
                        if app.in_flight.load(Ordering::Relaxed) == 0
                            && app.wake_drain_lock.try_lock().is_ok() =>
                    {
                        if idle_since.get_or_insert_with(Instant::now).elapsed() >= IDLE { break Ok(()); }
                    }
                    Ok(_) => idle_since = None,
                    Err(err) => break Err(err),
                }
            },
        }
    };
    app.stopped.store(true, Ordering::Relaxed);
    app.changed();
    drop(listener);
    poll.abort();
    if !poll_done {
        let _ = poll.await;
    }
    dispatcher.abort();
    let _ = dispatcher.await;
    wake_exporter.abort();
    let _ = wake_exporter.await;
    // A clean control frame keeps clients from mistaking idle shutdown for a crash.
    let _ = timeout(Duration::from_millis(350), async {
        while connections.join_next().await.is_some() {}
    })
    .await;
    connections.shutdown().await;
    let peer = app
        .drain_peer
        .lock()
        .map_err(|_| anyhow!("drain connection unavailable"))?
        .take();
    drop(app);
    drop(socket);
    drop(lock);
    if let Some(mut peer) = peer {
        let _ = protocol::send(&mut peer, &ControlReply::Drained).await;
    }
    result
}

async fn dispatch(
    paths: &Paths,
    start: Start,
    request: Request,
    deadline: Instant,
    reconnect: bool,
) -> Result<Option<(BufReader<UnixStream>, Frame)>> {
    let mutation = matches!(
        request,
        Request::Add { .. }
            | Request::AddCommit { .. }
            | Request::AddScript { .. }
            | Request::Remove { .. }
            | Request::Ack { .. }
            | Request::Resume
            | Request::Stop
            | Request::WakeConfigure { .. }
            | Request::WakeDrain { .. }
            | Request::WakeRotateIncarnation
    );
    let resume = matches!(
        request,
        Request::Add { .. }
            | Request::AddCommit { .. }
            | Request::AddScript { .. }
            | Request::Resume
    );
    let pause_epoch = if resume {
        Some(managed::pause_epoch(paths, deadline).await?)
    } else {
        None
    };
    let mut envelope = Envelope {
        version: protocol::VERSION,
        instance: String::new(),
        pause_epoch,
        request,
    };
    loop {
        ensure!(
            Instant::now() < deadline,
            "service is still updating or starting; request was not sent"
        );
        let Ready::Serving(hello) = managed::ensure_ready(paths, start, deadline).await? else {
            return Ok(None);
        };
        ensure!(
            !matches!(envelope.request, Request::AddScript { .. })
                || hello.schema >= script::SCHEMA,
            "serving daemon does not support script watches; request was not sent"
        );
        ensure!(
            !matches!(
                envelope.request,
                Request::WakeConfigure { .. }
                    | Request::WakeDrain { .. }
                    | Request::WakeRotateIncarnation
            ) || hello.schema >= wake::SCHEMA,
            "serving daemon does not support wake outbox export; request was not sent"
        );
        let Some(stream) = timeout(
            deadline.saturating_duration_since(Instant::now()),
            try_connect(paths),
        )
        .await
        .context("service is still updating; request was not sent")??
        else {
            managed::backoff().await;
            continue;
        };
        envelope.instance = hello.instance;
        ensure!(
            Instant::now() < deadline,
            "service is still updating or starting; request was not sent"
        );
        let context = if mutation {
            "outcome unknown after dispatch; check saved state before retrying"
        } else {
            "local service disconnected after dispatch"
        };
        let mut reader = BufReader::new(stream);
        let admit = async {
            protocol::send(reader.get_mut(), &envelope).await?;
            protocol::response(&mut reader).await
        };
        let first = if reconnect {
            match tokio::time::timeout_at(deadline, admit)
                .await
                .context("event stream could not reconnect before its deadline")?
            {
                Ok(Some(frame)) => frame,
                Err(err) if !protocol::transport_closed(&err) => return Err(err),
                _ => {
                    let _ = tokio::time::timeout_at(deadline, managed::backoff()).await;
                    continue;
                }
            }
        } else {
            // Admission gets the normal post-dispatch RPC budget. A follower's
            // later maintenance reconnect uses its own absolute deadline above.
            timeout(Duration::from_secs(65), admit)
                .await
                .context(context)?
                .context(context)?
                .context(context)?
        };
        match first {
            Frame::NotAdmitted { .. } => {
                let _ = timeout(
                    deadline.saturating_duration_since(Instant::now()),
                    managed::backoff(),
                )
                .await;
            }
            frame => return Ok(Some((reader, frame))),
        }
    }
}

pub async fn request(paths: &Paths, start: Start, request: Request) -> Result<Option<Value>> {
    let deadline = Instant::now() + managed::foreground_wait();
    let Some((_, frame)) = dispatch(paths, start, request, deadline, false).await? else {
        return Ok(None);
    };
    match frame {
        Frame::Ok { value } => Ok(Some(value)),
        Frame::Error { message } => bail!("{message}"),
        _ => bail!("unexpected application response; outcome unknown after dispatch"),
    }
}

pub async fn follow(
    paths: &Paths,
    to: &str,
    reconnect: bool,
) -> Result<Option<BufReader<UnixStream>>> {
    let budget = if reconnect {
        managed::RECONNECT
    } else {
        managed::foreground_wait()
    };
    let Some((reader, frame)) = dispatch(
        paths,
        Start::Existing,
        Request::Follow {
            consumer: to.into(),
        },
        Instant::now() + budget,
        reconnect,
    )
    .await?
    else {
        return Ok(None);
    };
    match frame {
        Frame::Ok { .. } => Ok(Some(reader)),
        Frame::End => Ok(None),
        Frame::Error { message } => bail!("{message}"),
        _ => bail!("unexpected follow admission response"),
    }
}

pub async fn status(paths: &Paths) -> Result<Value> {
    let deadline = Instant::now() + managed::STATUS_WAIT;
    let served = tokio::time::timeout_at(deadline, managed::hello(paths))
        .await
        .context("service status unavailable")??;
    let mut value = json!({"running":served.is_some()});
    if let Some(h) = served
        .as_ref()
        .filter(|h| h.phase == Phase::Ready && h.rpc.contains(&protocol::VERSION))
    {
        // Diagnostic details must describe the same instance as the hello.
        let details = async {
            let Some(mut stream) = try_connect(paths).await? else {
                return Ok(None);
            };
            protocol::send(
                &mut stream,
                &Envelope {
                    version: protocol::VERSION,
                    instance: h.instance.clone(),
                    pause_epoch: None,
                    request: Request::Status,
                },
            )
            .await?;
            protocol::response(&mut BufReader::new(stream)).await
        };
        if let Ok(Ok(Some(Frame::Ok { value: details }))) =
            timeout(deadline.saturating_duration_since(Instant::now()), details).await
        {
            value = details;
        }
    }
    let phase = if let Some(h) = &served {
        json!(h.phase)
    } else if try_connect(paths).await?.is_some() {
        value["running"] = json!(true);
        json!("unmanaged")
    } else {
        json!("offline")
    };
    value["installed"] = json!({"release":env!("CARGO_PKG_VERSION"), "generation":protocol::generation(), "rpc":[protocol::VERSION], "schema":crate::store::migrations::SCHEMA});
    value["serving"] = json!(served);
    value["phase"] = phase;
    value["explicitly_stopped"] = json!(paths.stopped());
    value["state_dir"] = json!(paths.state);
    if value.get("wake_export").is_none()
        && matches!(managed::saved(paths), Ok(Some(_)))
        && let Ok(wake) = wake_status(paths)
    {
        value["wake_export"] = wake;
    }
    Ok(value)
}
