use crate::{
    github::Github,
    model::*,
    poller,
    protocol::{self, Envelope, Frame, Request},
    store::{Store, Subscription},
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, DirBuilder, File, OpenOptions, TryLockError},
    io,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::BufReader,
    net::{UnixListener, UnixStream},
    signal::unix::{SignalKind, signal},
    sync::watch,
    time::{Instant, sleep, timeout},
};

const IDLE: Duration = Duration::from_secs(4);
const STARTUP: Duration = Duration::from_secs(8);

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
                    .map(|p| PathBuf::from(p).join("agent-pr-alerts"))
            })
            .or_else(|| {
                env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/state/agent-pr-alerts"))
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
        self.state.join("stopped").is_file()
    }
    fn clear_stop(&self) -> Result<()> {
        remove_file(&self.state.join("stopped"))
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
/// Read committed inbox state without connecting to (or starting) the daemon.
/// A matching SQLite schema works even if an older poller is still running.
pub fn inbox_snapshot(paths: &Paths, to: &str, after: Option<i64>) -> Result<InboxSnapshot> {
    consumer(to)?;
    let empty = || InboxSnapshot {
        cursor: after.unwrap_or_default(),
        paused: paths.stopped(),
        ..Default::default()
    };
    let db_path = paths.state.join("watch.sqlite3");
    let md = match fs::symlink_metadata(&db_path) {
        Ok(md) => md,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(empty()),
        Err(err) => return Err(err).context("inspect watch database"),
    };
    check_private_dir(&paths.state)?;
    ensure!(
        md.is_file() && md.uid() == uid(),
        "watch database must be an owned regular file"
    );
    // SQLite's NOFOLLOW rejects symlinked parent components too (e.g. /tmp on macOS).
    // Resolve the checked state directory, but never the database file itself.
    let canonical_db = paths.state.canonicalize()?.join("watch.sqlite3");
    let Some(db) = Store::open_snapshot(&canonical_db)? else {
        return Ok(empty());
    };
    let mut snapshot = db.snapshot(to, now(), after)?;
    snapshot.paused = paths.stopped();
    Ok(snapshot)
}

fn lock_file(path: &Path) -> Result<File> {
    Ok(OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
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
}

async fn try_connect(paths: &Paths) -> Result<Option<UnixStream>> {
    match UnixStream::connect(&paths.socket).await {
        Ok(stream) => {
            check_private_dir(&paths.state)?;
            check_private_dir(paths.socket.parent().context("socket has no parent")?)?;
            let md = fs::symlink_metadata(&paths.socket)?;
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

pub async fn connect(paths: &Paths, start: Start) -> Result<Option<UnixStream>> {
    if let Some(stream) = try_connect(paths).await? {
        return Ok(Some(stream));
    }
    if start == Start::Never || (start == Start::Existing && (!paths.exists() || paths.stopped())) {
        return Ok(None);
    }
    paths.prepare()?;
    let lock = lock_file(&paths.state.join("launch.lock"))?;
    let deadline = Instant::now() + STARTUP;
    loop {
        match lock.try_lock() {
            Ok(()) => break,
            Err(TryLockError::WouldBlock) => {
                if let Some(stream) = try_connect(paths).await? {
                    return Ok(Some(stream));
                }
                ensure!(
                    Instant::now() < deadline,
                    "timed out waiting for another service launcher"
                );
                sleep(Duration::from_millis(35)).await;
            }
            Err(TryLockError::Error(err)) => return Err(err.into()),
        }
    }
    if let Some(stream) = try_connect(paths).await? {
        return Ok(Some(stream));
    }
    if start == Start::Resume {
        paths.clear_stop()?;
    }
    if paths.stopped() {
        return Ok(None);
    }
    let log = paths.state.join("startup.log");
    let stderr = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&log)?;
    let mut child = Command::new(env::current_exe()?)
        .args(["service", "run", "--detached"])
        .current_dir(&paths.state)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr)
        .spawn()
        .context("start Agent PR Alerts service")?;
    loop {
        if let Some(stream) = try_connect(paths).await? {
            return Ok(Some(stream));
        }
        if let Some(status) = child.try_wait()? {
            bail!(
                "service exited during startup ({status}); see {}",
                log.display()
            );
        }
        if Instant::now() >= deadline {
            bail!("service didn't become ready; see {}", log.display());
        }
        sleep(Duration::from_millis(40)).await;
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
    in_flight: AtomicUsize,
    state: PathBuf,
}

impl App {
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
        self.store()?.save(job, facts, terminal, complete, at)?;
        self.changed();
        Ok(())
    }

    async fn add_watch(&self, input: &str, sub: Subscription<'_>, mode: AddMode) -> Result<Value> {
        consumer(sub.consumer)?;
        ensure!(
            (1..=MAX_TTL).contains(&sub.ttl),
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
        if self.store()?.expire(at)? {
            self.changed();
        }
        match request {
            Request::Add {
                target,
                consumer: to,
                ttl,
                until,
                groups,
            } => {
                self.add_watch(
                    &target,
                    Subscription::new(&to, ttl, until, &groups),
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
                    Subscription::new(&to, ttl, Until::Expiry, &[Group::Ci]),
                    if merge_commit {
                        AddMode::LandingCommit
                    } else {
                        AddMode::Commit
                    },
                )
                .await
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
                self.changed();
                Ok(json!({"acked":ids}))
            }
            Request::Status => {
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
                Ok(
                    json!({"running":true,"pid":std::process::id(),"version":env!("CARGO_PKG_VERSION"),"state_dir":self.state,"active_watches":db.active(None,at)?,"targets":jobs.len(),"rate":rate,"coverage":coverage}),
                )
            }
            Request::Stop => {
                lock_file(&self.state.join("stopped"))?;
                self.stopped.store(true, Ordering::Relaxed);
                self.changed();
                Ok(json!({"stopped":true}))
            }
            Request::Follow { .. } => bail!("follow requires a streaming connection"),
        }
    }

    async fn follow(&self, stream: &mut UnixStream, to: &str) -> Result<()> {
        consumer(to)?;
        let mut changes = self.changes.subscribe();
        let mut after = 0;
        loop {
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

struct InFlight<'a>(&'a AtomicUsize);
impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

async fn handle(app: Arc<App>, mut stream: UnixStream) -> Result<()> {
    let mut reader = BufReader::new(&mut stream);
    let Some(envelope) = timeout(
        Duration::from_secs(3),
        protocol::read::<Envelope>(&mut reader, 16 * 1024),
    )
    .await??
    else {
        return Ok(());
    };
    if envelope.version != protocol::VERSION {
        return protocol::send(&mut stream,&Frame::Error{message:"local protocol version mismatch; stop and restart the service with the installed CLI".into()}).await;
    }
    if let Request::Follow { consumer } = envelope.request {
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
    app.in_flight.fetch_add(1, Ordering::Relaxed);
    let _guard = InFlight(&app.in_flight);
    let frame = match app.request(envelope.request).await {
        Ok(value) => Frame::Ok { value },
        Err(err) => Frame::Error {
            message: format!("{err:#}"),
        },
    };
    protocol::send(&mut stream, &frame).await
}

pub async fn run(paths: Paths, detached: bool) -> Result<()> {
    if detached {
        // The launcher didn't make us a process group leader. setsid detaches this child
        // from the invoking terminal without forking an existing async runtime.
        ensure!(
            unsafe { libc::setsid() } >= 0,
            "detach service: {}",
            io::Error::last_os_error()
        );
    }
    paths.prepare()?;
    let lock = lock_file(&paths.state.join("service.lock"))?;
    match lock.try_lock() {
        Ok(()) => (),
        Err(TryLockError::WouldBlock) => {
            bail!("an Agent PR Alerts service already owns this state directory")
        }
        Err(TryLockError::Error(err)) => return Err(err.into()),
    }
    if let Ok(md) = fs::symlink_metadata(&paths.socket) {
        ensure!(
            md.file_type().is_socket() && md.uid() == uid(),
            "refusing to replace non-service socket path"
        );
        remove_file(&paths.socket)?;
    }
    if !detached {
        paths.clear_stop()?;
    }
    let store = Store::open(&paths.state.join("watch.sqlite3"))?;
    let github = Github::new()?;
    let listener =
        UnixListener::bind(&paths.socket).context("bind private Agent PR Alerts socket")?;
    let _socket = SocketGuard(paths.socket.clone());
    let app = Arc::new(App {
        store: Mutex::new(store),
        github: tokio::sync::Mutex::new(github),
        changes: watch::channel(0).0,
        stopped: AtomicBool::new(false),
        in_flight: AtomicUsize::new(0),
        state: paths.state,
    });
    let mut poll = tokio::spawn(poller::run(app.clone()));
    let mut term = signal(SignalKind::terminate())?;
    let mut int = signal(SignalKind::interrupt())?;
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    let mut idle_since = None;
    let mut connections = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = connections.join_next(), if !connections.is_empty()=>(),
            incoming=listener.accept()=> {
                let (stream,_)=incoming?;
                if connections.len()<256 { connections.spawn(handle(app.clone(),stream)); }
            },
            done=&mut poll=>{done??; break;},
            _=term.recv()=>break,
            _=int.recv()=>break,
            _=tick.tick()=>{
                if app.stopped.load(Ordering::Relaxed) && app.in_flight.load(Ordering::Relaxed)==0 { break; }
                if app.store()?.active(None,now())?==0 && app.in_flight.load(Ordering::Relaxed)==0 {
                    if idle_since.get_or_insert_with(Instant::now).elapsed()>=IDLE {break;}
                } else { idle_since=None; }
            },
        }
    }
    app.stopped.store(true, Ordering::Relaxed);
    app.changed();
    poll.abort();
    // A clean control frame keeps clients from mistaking idle shutdown for a crash.
    let _ = timeout(Duration::from_millis(350), async {
        while connections.join_next().await.is_some() {}
    })
    .await;
    Ok(())
}

pub async fn request(paths: &Paths, start: Start, request: Request) -> Result<Option<Value>> {
    let adding_commit = matches!(request, Request::AddCommit { .. });
    let adding_conflicts =
        matches!(&request, Request::Add { groups, .. } if groups.contains(&Group::Conflicts));
    let Some(mut stream) = connect(paths, start).await? else {
        return Ok(None);
    };
    protocol::send(
        &mut stream,
        &Envelope {
            version: protocol::VERSION,
            request,
        },
    )
    .await?;
    let result = timeout(
        Duration::from_secs(65),
        protocol::response(&mut BufReader::new(stream)),
    )
    .await
    .context("service did not respond in time")??;
    match result {
        Some(Frame::Ok { value }) => Ok(Some(value)),
        Some(Frame::Error { message }) => bail!("{message}"),
        _ if adding_commit => bail!(
            "service disconnected while adding a commit watch; if upgrading, run `agent-pr-alerts service stop` and retry with the new CLI"
        ),
        _ if adding_conflicts => bail!(
            "service disconnected while adding a conflict watch; if upgrading, run `agent-pr-alerts service stop` and retry with the new CLI"
        ),
        _ => bail!("service disconnected before returning a result"),
    }
}

pub async fn follow(paths: &Paths, to: String) -> Result<Option<BufReader<UnixStream>>> {
    let Some(mut stream) = connect(paths, Start::Existing).await? else {
        return Ok(None);
    };
    protocol::send(
        &mut stream,
        &Envelope {
            version: protocol::VERSION,
            request: Request::Follow { consumer: to },
        },
    )
    .await?;
    Ok(Some(BufReader::new(stream)))
}
