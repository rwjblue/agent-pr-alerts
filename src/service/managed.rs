//! The launch lock elects one replacement; the service lock authorizes writes.
use super::*;
use crate::store::migrations;
use serde::{Deserialize, Serialize};
use std::process::{Child, Command};
use std::{
    io::Write,
    os::fd::{AsRawFd, FromRawFd, RawFd},
    time::SystemTime,
};
use tokio::process::ChildStdout;

const FOREGROUND_WAIT: Duration = Duration::from_secs(3);
pub(super) const SNAPSHOT_WAIT: Duration = Duration::from_millis(500);
pub(super) const STATUS_WAIT: Duration = Duration::from_millis(500);
const BOOT: Duration = Duration::from_secs(10);
pub(super) const RECONNECT: Duration = Duration::from_secs(11);

pub(super) fn foreground_wait() -> Duration {
    #[cfg(debug_assertions)]
    if let Ok(ms) = env::var("AGENT_PR_ALERTS_TEST_FOREGROUND_WAIT_MS")
        && let Ok(ms) = ms.parse::<u32>()
    {
        return Duration::from_millis(ms.into());
    }
    FOREGROUND_WAIT
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Startup {
    Ready { hello: Hello },
    Offline,
    Error { message: String },
}

pub(super) enum Ready {
    Serving(Hello),
    Offline,
}

pub(super) fn database(paths: &Paths) -> Result<PathBuf> {
    check_private_dir(&paths.state)?;
    let path = paths.state.canonicalize()?.join("watch.sqlite3");
    match fs::symlink_metadata(&path) {
        Ok(md) => ensure!(
            md.is_file() && md.uid() == uid(),
            "watch database must be an owned regular file"
        ),
        Err(err) if err.kind() == io::ErrorKind::NotFound => (),
        Err(err) => return Err(err).context("inspect watch database"),
    }
    Ok(path)
}

pub(super) fn saved(paths: &Paths) -> Result<Option<migrations::Control>> {
    match fs::symlink_metadata(paths.state.join("watch.sqlite3")) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err).context("inspect watch database"),
        Ok(_) => (),
    }
    let db = migrations::open_read(&database(paths)?)?;
    let tx = db.unchecked_transaction()?;
    let saved = migrations::inspect(&tx, i64::MAX)?;
    tx.commit()?;
    Ok(saved)
}

async fn read_saved(paths: &Paths) -> Result<Option<migrations::Control>> {
    // A local SQLite read can be blocked by I/O or a SQLite lock. Detach this
    // read-only probe so neither the readiness timer nor CLI exit waits for it.
    let paths = paths.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("watch-storage-probe".into())
        .spawn(move || {
            let _ = tx.send(saved(&paths));
        })?;
    rx.await.context("watch storage probe stopped")?
}

pub(super) async fn pause_epoch(paths: &Paths, deadline: Instant) -> Result<i64> {
    tokio::time::timeout_at(deadline, async {
        if let Some(h) = hello(paths).await? {
            // A newer compatible daemon may already have migrated past the
            // caller's SQLite schema. Observe intent from its control plane.
            return Ok(h.pause_epoch);
        }
        Ok(read_saved(paths)
            .await?
            .map_or(0, |state| state.pause_epoch))
    })
    .await
    .context("service is still updating or starting; request was not sent")?
}

async fn control(stream: &mut UnixStream, request: ControlRequest) -> Result<()> {
    protocol::send(
        stream,
        &ControlEnvelope {
            control: protocol::CONTROL_VERSION,
            request,
        },
    )
    .await
}

pub(super) async fn hello(paths: &Paths) -> Result<Option<Hello>> {
    let Some(mut stream) = try_connect(paths).await? else {
        return Ok(None);
    };
    // A retiring listener can close between connect and hello. Recheck the
    // launch gate instead of taking that close as readiness or ownership.
    if control(&mut stream, ControlRequest::Hello).await.is_err() {
        return Ok(None);
    }
    let reply = protocol::read::<ControlReply>(&mut BufReader::new(stream), 16 * 1024).await;
    match reply {
        Ok(Some(ControlReply::Hello { hello })) => Ok(Some(hello)),
        Ok(Some(ControlReply::Error { message })) => bail!("{message}"),
        Ok(None) => {
            // Pre-baseline A also closes a hello. A live non-responding
            // listener is never unlinked or treated as a compatible peer.
            Ok(None)
        }
        Err(err)
            if err.downcast_ref::<io::Error>().is_some_and(|e| {
                matches!(
                    e.kind(),
                    io::ErrorKind::ConnectionReset | io::ErrorKind::UnexpectedEof
                )
            }) =>
        {
            Ok(None)
        }
        _ => bail!("unsupported service lifecycle protocol; the profile was not reset"),
    }
}

fn compatible(hello: &Hello) -> Result<()> {
    ensure!(
        hello.rpc.contains(&protocol::VERSION),
        "installed CLI and serving daemon do not share an application RPC version"
    );
    Ok(())
}

fn usable(start: Start, hello: &Hello) -> Result<bool> {
    if hello.phase != Phase::Ready
        || (start != Start::Never && hello.generation < protocol::generation())
    {
        return Ok(false);
    }
    if start != Start::Snapshot {
        compatible(hello)?;
    }
    Ok(true)
}

pub(super) async fn backoff() {
    let jitter = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos()
        % 9;
    sleep(Duration::from_millis(5 + u64::from(jitter))).await;
}

pub(super) async fn ensure_ready(paths: &Paths, start: Start, deadline: Instant) -> Result<Ready> {
    tokio::time::timeout_at(deadline, elect(paths, start, deadline))
        .await
        .context("service is still updating or starting; request was not sent")?
}

async fn elect(paths: &Paths, start: Start, deadline: Instant) -> Result<Ready> {
    loop {
        let probe = hello(paths).await?;
        #[cfg(debug_assertions)]
        if let Some(dir) = test_barrier()
            && probe
                .as_ref()
                .is_some_and(|h| h.phase == Phase::Ready && h.generation < protocol::generation())
        {
            fs::write(
                dir.join(format!("observed-ready-{}", std::process::id())),
                "",
            )?;
        }
        if let Some(h) = probe.as_ref()
            && usable(start, h)?
        {
            return Ok(Ready::Serving(h.clone()));
        }
        // Read-only/no-state commands must not create anything in a fresh profile.
        let lock_path = paths.state.join("launch.lock");
        if start != Start::Resume && probe.is_none() && !paths.exists() && !lock_path.exists() {
            return Ok(Ready::Offline);
        }
        let lock = if start == Start::Never {
            match OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&lock_path)
            {
                Ok(file) => file,
                Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Ready::Offline),
                Err(err) => return Err(err.into()),
            }
        } else {
            paths.prepare()?;
            lock_file(&lock_path)?
        };
        match lock.try_lock() {
            Err(TryLockError::WouldBlock) => {
                #[cfg(debug_assertions)]
                if let Some(dir) = test_barrier()
                    && env::var_os("AGENT_PR_ALERTS_TEST_LATE_CALLER").is_some()
                {
                    fs::write(dir.join("late-parked"), "")?;
                }
                backoff().await;
                continue;
            }
            Err(TryLockError::Error(err)) => return Err(err.into()),
            Ok(()) => (),
        }
        if let Some(h) = hello(paths).await? {
            if usable(start, &h)? {
                return Ok(Ready::Serving(h));
            }
            if h.phase == Phase::Draining {
                drop(lock);
                backoff().await;
                continue;
            }
            return launch(paths, lock, start, deadline).await;
        }
        ensure!(
            try_connect(paths).await?.is_none(),
            "running service does not support managed upgrades; no state was changed"
        );
        if start == Start::Never {
            return Ok(Ready::Offline);
        }
        let saved = read_saved(paths).await?;
        let offline = start == Start::Snapshot
            || (start == Start::Existing && saved.is_some_and(|s| s.paused));
        if (start == Start::Existing && !paths.exists())
            || (offline && saved.is_none_or(|s| s.generation >= protocol::generation()))
        {
            return Ok(Ready::Offline);
        }
        return launch(paths, lock, start, deadline).await;
    }
}

async fn launch(paths: &Paths, lock: File, start: Start, deadline: Instant) -> Result<Ready> {
    let log = paths.state.join("startup.log");
    let state = paths.state.clone();
    let child_log = log.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("service-launcher".into())
        .spawn(move || {
            match spawn(&state, &child_log, lock, start, deadline) {
                Ok(mut child) => {
                    let _ = tx.send(child.stdout.take().context("startup pipe unavailable"));
                    // Reap startup failures, without tying the caller's deadline
                    // to spawn/exec or to the lifetime of the detached daemon.
                    let _ = child.wait();
                }
                Err(err) => {
                    let _ = tx.send(Err(err));
                }
            }
        })?;
    let stdout = rx
        .await
        .context("request was not sent; service launcher stopped")??;
    let pipe =
        ChildStdout::from_std(stdout).context("request was not sent; startup pipe unavailable")?;
    read_startup(paths, start, &log, &mut BufReader::new(pipe)).await
}

fn spawn(state: &Path, log: &Path, lock: File, start: Start, deadline: Instant) -> Result<Child> {
    if let Ok(md) = fs::symlink_metadata(log) {
        ensure!(md.is_file(), "startup.log must be an owned regular file");
    }
    let stderr = OpenOptions::new()
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(log)?;
    let md = stderr.metadata()?;
    ensure!(
        md.is_file() && md.uid() == uid(),
        "startup.log must be an owned regular file"
    );
    stderr.set_len(0)?;
    let mut command = Command::new(env::current_exe()?);
    command
        .args([
            "service",
            "run",
            "--detached",
            "--launch-mode",
            start.mode(),
        ])
        .current_dir(state)
        // The child inherits the locked open file description, so no second
        // launcher can win if the initiating CLI exits during spawn.
        .stdin(Stdio::from(lock))
        .stdout(Stdio::piped())
        .stderr(stderr);
    ensure!(
        Instant::now() < deadline,
        "service is still updating or starting; request was not sent"
    );
    command
        .spawn()
        .context("start replacement Agent PR Alerts service")
}

async fn read_startup(
    paths: &Paths,
    start: Start,
    log: &Path,
    pipe: &mut (impl tokio::io::AsyncBufRead + Unpin),
) -> Result<Ready> {
    match protocol::read::<Startup>(pipe, 16 * 1024)
        .await
        .context("request was not sent; invalid service startup result")?
    {
        Some(Startup::Ready { hello: expected }) => {
            let actual = hello(paths)
                .await?
                .context("request was not sent; replacement exited after readiness")?;
            ensure!(
                actual.instance == expected.instance
                    && actual.generation == expected.generation
                    && actual.generation == protocol::generation()
                    && actual.release == expected.release
                    && actual.schema == expected.schema
                    && actual.rpc == expected.rpc
                    && expected.phase == Phase::Ready
                    && usable(start, &actual)?,
                "request was not sent; replacement readiness did not match the serving instance"
            );
            Ok(Ready::Serving(actual))
        }
        Some(Startup::Offline) => Ok(Ready::Offline),
        Some(Startup::Error { message }) => {
            bail!("request was not sent; service startup failed: {message}")
        }
        None => bail!(
            "request was not sent; service exited before readiness; see {}",
            log.display()
        ),
    }
}

pub(super) fn inherited_lock(paths: &Paths) -> Result<File> {
    let expected = fs::symlink_metadata(paths.state.join("launch.lock"))?;
    // FD 0 is dedicated to this lock in the internal detached invocation.
    ensure!(
        unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_GETFD) } != -1,
        "startup lock descriptor is closed"
    );
    let lock = unsafe { File::from_raw_fd(libc::STDIN_FILENO) };
    let actual = lock.metadata()?;
    ensure!(
        expected.is_file()
            && actual.ino() == expected.ino()
            && actual.dev() == expected.dev()
            && actual.uid() == uid(),
        "missing inherited launch lock"
    );
    // A flock on the same open file description succeeds without unlocking.
    // A separate open of the same inode cannot bypass another elected launcher.
    lock.try_lock()
        .context("detached daemon does not own the launch lock")?;
    // Do not leak the election into subprocesses used for authentication.
    ensure!(
        unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_SETFD, libc::FD_CLOEXEC) } != -1,
        "mark inherited launch lock close-on-exec"
    );
    Ok(lock)
}

/// Release the launch lock once startup completes.
///
/// In a detached daemon `launch` occupies `STDIN_FILENO` (fd 0). Simply dropping
/// it would leave fd 0 unallocated so later `pipe()` calls can reuse fd 0; on
/// macOS, `posix_spawn` with `POSIX_SPAWN_CLOEXEC_DEFAULT` and `adddup2(0, 0)`
/// leaves `FD_CLOEXEC` set on fd 0 and starts child processes with closed stdin.
/// Atomically replacing fd 0 with `/dev/null` via `dup2` releases `launch.lock`
/// while keeping fd 0 occupied.
pub(super) fn release_launch_lock(launch: File, detached: bool) {
    if detached && launch.as_raw_fd() == libc::STDIN_FILENO {
        replace_fd_with_devnull(launch, libc::STDIN_FILENO);
    } else {
        drop(launch);
    }
}

fn replace_fd_with_devnull(file: File, target_fd: RawFd) {
    if file.as_raw_fd() == target_fd
        && let Ok(devnull) = File::open("/dev/null")
    {
        // SAFETY: `devnull` is an open descriptor and `target_fd` is owned by `file`.
        // `dup2` atomically closes `file`'s descriptor (releasing its flock) and
        // installs `/dev/null` on `target_fd`.
        if unsafe { libc::dup2(devnull.as_raw_fd(), target_fd) } == target_fd {
            std::mem::forget(file);
            return;
        }
    }
    drop(file);
}

pub(super) struct BootWatch(Option<std::sync::mpsc::Sender<()>>);
impl BootWatch {
    pub(super) fn start() -> Result<Self> {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::Builder::new()
            .name("service-startup".into())
            .spawn(move || {
                if rx.recv_timeout(BOOT) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
                    unsafe { libc::_exit(75) }
                }
            })?;
        Ok(Self(Some(tx)))
    }
    pub(super) fn armed(&self) -> bool {
        self.0.is_some()
    }

    pub(super) fn finish(&mut self, event: Startup) {
        report(event);
        self.0.take();
    }
}

fn report(event: Startup) {
    let mut pipe = io::stdout().lock();
    // The caller may already have timed out or exited. Startup continues.
    let _ = (|| -> Result<()> {
        serde_json::to_writer(&mut pipe, &event)?;
        pipe.write_all(b"\n")?;
        pipe.flush()?;
        Ok(())
    })();
}

async fn acquire_service(paths: &Paths, wait: bool) -> Result<File> {
    let lock = lock_file(&paths.state.join("service.lock"))?;
    loop {
        match lock.try_lock() {
            Ok(()) => return Ok(lock),
            Err(TryLockError::WouldBlock) if wait => backoff().await,
            Err(TryLockError::WouldBlock) => {
                bail!("an Agent PR Alerts service already owns this state directory")
            }
            Err(TryLockError::Error(err)) => return Err(err.into()),
        }
    }
}

#[cfg(debug_assertions)]
fn test_barrier() -> Option<PathBuf> {
    env::var_os("AGENT_PR_ALERTS_TEST_LAUNCH_BARRIER").map(PathBuf::from)
}

#[cfg(debug_assertions)]
async fn wait_for_fixture(dir: &Path, name: &str) {
    while !dir.join(name).exists() {
        sleep(Duration::from_millis(3)).await;
    }
}

#[cfg(debug_assertions)]
pub(super) async fn wait_for_test_startup_gate(instance: &str) -> Result<()> {
    if let Some(dir) = env::var_os("AGENT_PR_ALERTS_TEST_STARTUP_GATE").map(PathBuf::from) {
        fs::write(dir.join("entered"), instance)?;
        wait_for_fixture(&dir, "release").await;
    }
    Ok(())
}

pub(super) async fn replacement_lock(paths: &Paths, detached: bool) -> Result<(File, bool)> {
    if let Some(a) = hello(paths).await? {
        ensure!(
            detached && a.generation < protocol::generation(),
            "an Agent PR Alerts service already owns this state directory"
        );
        if a.phase == Phase::Ready {
            #[cfg(debug_assertions)]
            if let Some(dir) = test_barrier() {
                wait_for_fixture(&dir, "prepare").await;
            }
            let mut old = try_connect(paths)
                .await?
                .context("old daemon exited before drain")?;
            control(
                &mut old,
                ControlRequest::PrepareUpgrade {
                    instance: a.instance,
                    target_generation: protocol::generation(),
                },
            )
            .await?;
            // The watchdog, not this frame, bounds A's exit. In particular
            // EOF after an accepted drain does not prove DB ownership.
            match protocol::read::<ControlReply>(&mut BufReader::new(old), 16 * 1024).await {
                Ok(Some(ControlReply::Error { message })) => {
                    bail!("old daemon refused upgrade: {message}")
                }
                #[cfg(debug_assertions)]
                Ok(Some(ControlReply::Draining { .. })) if test_barrier().is_some() => {
                    let dir = test_barrier().expect("configured test barrier");
                    fs::write(dir.join("draining"), "")?;
                    // Keep the election until the test observes the third
                    // caller and publishes its new poll clock and data.
                    wait_for_fixture(&dir, "release").await;
                }
                _ => (),
            }
        }
        return Ok((acquire_service(paths, true).await?, true));
    }
    ensure!(
        try_connect(paths).await?.is_none(),
        "running service does not support managed upgrades"
    );
    Ok((acquire_service(paths, detached).await?, false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn foreground_request_can_wait_past_the_old_readiness_cutoff() {
        // Real Unix socket I/O may need a scheduler turn. Prevent Tokio from
        // auto-advancing while waiting on it; the test advances time explicitly.
        let (done, guard) = std::sync::mpsc::channel::<()>();
        let guard = tokio::task::spawn_blocking(move || guard.recv_timeout(Duration::from_secs(5)));
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let paths = Paths {
            state: dir.path().into(),
            socket: dir.path().join("rpc.sock"),
        };
        fs::set_permissions(&paths.state, fs::Permissions::from_mode(0o700)).unwrap();
        let listener = UnixListener::bind(&paths.socket).unwrap();
        let (observed, hello_received) = tokio::sync::oneshot::channel();
        let (release, ready) = tokio::sync::oneshot::channel();
        let daemon = tokio::spawn(async move {
            let (mut probe, _) = listener.accept().await.unwrap();
            let _: ControlEnvelope = protocol::read(&mut BufReader::new(&mut probe), 1024)
                .await
                .unwrap()
                .unwrap();
            observed.send(()).unwrap();
            ready.await.unwrap();
            protocol::send(
                &mut probe,
                &ControlReply::Hello {
                    hello: Hello {
                        release: env!("CARGO_PKG_VERSION").into(),
                        generation: protocol::generation(),
                        rpc: vec![protocol::VERSION],
                        schema: migrations::SCHEMA,
                        instance: "serving".into(),
                        pause_epoch: 0,
                        phase: Phase::Ready,
                    },
                },
            )
            .await
            .unwrap();
            let (mut stream, _) = listener.accept().await.unwrap();
            let request: Envelope = protocol::read(&mut BufReader::new(&mut stream), 1024)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(request.instance, "serving");
            assert!(matches!(request.request, Request::Count { .. }));
            protocol::send(
                &mut stream,
                &Frame::Ok {
                    value: json!({"unread": 0, "active_watches": 0}),
                },
            )
            .await
            .unwrap();
        });
        let caller = tokio::spawn(async move {
            request(
                &paths,
                Start::Existing,
                Request::Count {
                    consumer: "local".into(),
                },
            )
            .await
        });
        hello_received.await.unwrap();
        tokio::time::advance(Duration::from_millis(750)).await;
        release.send(()).unwrap();
        let receipt = caller.await.unwrap().unwrap().unwrap();
        assert_eq!(receipt["unread"], 0);
        daemon.await.unwrap();
        done.send(()).unwrap();
        guard.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn readiness_requires_a_matching_socket_hello() {
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let paths = Paths {
            state: dir.path().into(),
            socket: dir.path().join("rpc.sock"),
        };
        fs::set_permissions(&paths.state, fs::Permissions::from_mode(0o700)).unwrap();
        let listener = UnixListener::bind(&paths.socket).unwrap();
        let actual = Hello {
            release: env!("CARGO_PKG_VERSION").into(),
            generation: protocol::generation(),
            rpc: vec![protocol::VERSION],
            schema: migrations::SCHEMA,
            instance: "serving".into(),
            pause_epoch: 0,
            phase: Phase::Ready,
        };
        let reply = actual.clone();
        let task = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let hello =
                    protocol::read::<ControlEnvelope>(&mut BufReader::new(&mut stream), 1024)
                        .await
                        .unwrap()
                        .unwrap();
                assert!(matches!(hello.request, ControlRequest::Hello));
                protocol::send(
                    &mut stream,
                    &ControlReply::Hello {
                        hello: reply.clone(),
                    },
                )
                .await
                .unwrap();
            }
        });
        let log = paths.state.join("startup.log");
        for instance in ["other", "serving"] {
            let mut record = serde_json::to_vec(&Startup::Ready {
                hello: Hello {
                    instance: instance.into(),
                    ..actual.clone()
                },
            })
            .unwrap();
            record.push(b'\n');
            let result = read_startup(
                &paths,
                Start::Resume,
                &log,
                &mut BufReader::new(record.as_slice()),
            )
            .await;
            if instance == "serving" {
                assert!(matches!(result, Ok(Ready::Serving(hello)) if hello == actual));
            } else {
                assert!(result.err().unwrap().to_string().contains("did not match"));
            }
        }
        task.await.unwrap();
        let result = read_startup(
            &paths,
            Start::Resume,
            &log,
            &mut BufReader::new(b"".as_slice()),
        )
        .await;
        assert!(
            result
                .err()
                .unwrap()
                .to_string()
                .contains("exited before readiness")
        );
    }

    #[test]
    fn replace_fd_with_devnull_releases_lock_and_keeps_descriptor_open() {
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let path = dir.path().join("launch.lock");
        let locked = lock_file(&path).unwrap();
        locked.try_lock().unwrap();
        let target_fd = locked.as_raw_fd();

        // Another open of the same file cannot acquire the lock yet.
        let probe = lock_file(&path).unwrap();
        assert!(matches!(probe.try_lock(), Err(TryLockError::WouldBlock)));

        replace_fd_with_devnull(locked, target_fd);

        // The flock is released immediately, while `target_fd` stays open (now `/dev/null`).
        probe.try_lock().unwrap();
        assert_ne!(unsafe { libc::fcntl(target_fd, libc::F_GETFD) }, -1);
        // Clean up the replaced descriptor owned by this test.
        unsafe {
            libc::close(target_fd);
        }
    }
}
