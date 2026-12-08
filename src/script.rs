//! Local executable recipient for a watch. The inbox remains the fallback.
use crate::model::Delivery;
use anyhow::{Context, Result, ensure};
use std::{
    ffi::CString,
    fmt::Write as _,
    fs::{self, File},
    io::{self, Seek, Write},
    os::unix::fs::PermissionsExt,
    path::Path,
    process::ExitStatus,
    ptr,
};

const PREFIX: &str = "@script:";
pub(crate) const SCHEMA: i64 = 3;

pub(crate) fn reserved_consumer(name: &str) -> bool {
    name.strip_prefix(PREFIX)
        .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub fn consumer(path: &str) -> Result<String> {
    ensure!(
        Path::new(path).is_absolute(),
        "--script requires an absolute path"
    );
    ensure!(
        !path.contains('\0') && path.len() <= 4096,
        "--script path is too long or contains a NUL byte"
    );
    let mut name = PREFIX.to_owned();
    let digest = ring::digest::digest(&ring::digest::SHA256, path.as_bytes());
    for b in digest.as_ref() {
        write!(&mut name, "{b:02x}").expect("writing to String cannot fail");
    }
    Ok(name)
}

/// Validate registration, not lookup: a missing program can still have an inbox.
pub fn check_executable(path: &str) -> Result<String> {
    let consumer = consumer(path)?;
    let md = fs::metadata(path).context("open --script path")?;
    ensure!(
        md.is_file() && md.permissions().mode() & 0o111 != 0,
        "--script must name an executable file"
    );
    let executable = CString::new(path)?;
    // SAFETY: executable is NUL-terminated and lives through the call.
    if unsafe { libc::access(executable.as_ptr(), libc::X_OK) } != 0 {
        return Err(io::Error::last_os_error()).context("cannot execute --script path");
    }
    Ok(consumer)
}

pub(crate) fn prepare(state: &Path, delivery: &Delivery) -> Result<File> {
    let input = serde_json::to_vec(delivery)?;
    ensure!(
        input.len() < 4 * 1024 * 1024,
        "script delivery exceeds 4 MiB"
    );
    let mut file = tempfile::tempfile_in(state).context("prepare script stdin")?;
    file.write_all(&input)?;
    file.write_all(b"\n")?;
    file.rewind()?;
    Ok(file)
}

#[cfg(target_os = "macos")]
pub(crate) struct Child(libc::pid_t);

#[cfg(not(target_os = "macos"))]
pub(crate) struct Child(std::process::Child);

impl Child {
    pub(crate) fn reap(&mut self) -> io::Result<ExitStatus> {
        #[cfg(not(target_os = "macos"))]
        return self.0.wait();
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::process::ExitStatusExt;
            let mut status = 0;
            loop {
                // SAFETY: this is the PID returned by our spawn and only this
                // worker reaps it. status is writable for the duration of the call.
                if unsafe { libc::waitpid(self.0, &mut status, 0) } == self.0 {
                    return Ok(ExitStatus::from_raw(status));
                }
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::Interrupted {
                    return Err(error);
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn spawn(path: &str, input: File) -> Result<Child> {
    use std::os::fd::{AsRawFd, FromRawFd};

    fn check(errno: libc::c_int) -> io::Result<()> {
        if errno == 0 {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(errno))
        }
    }
    // The detached service closes its bootstrap stdin. If the payload took
    // fd 0, dup2(0, 0) wouldn't create a new stdin for CLOEXEC_DEFAULT.
    let input = if input.as_raw_fd() < 3 {
        let fd = unsafe { libc::fcntl(input.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
        if fd < 0 {
            return Err(io::Error::last_os_error()).context("duplicate script stdin");
        }
        // SAFETY: fcntl just returned a separate descriptor we now own.
        unsafe { File::from_raw_fd(fd) }
    } else {
        input
    };
    let executable = CString::new(path)?;
    let argv = [executable.as_ptr().cast_mut(), ptr::null_mut()];
    let env = [ptr::null_mut()];
    let mut actions = ptr::null_mut();
    let mut attrs = ptr::null_mut();
    let mut pid = 0;
    // SAFETY: initialize both opaque POSIX objects before use and destroy
    // them once. The input file, strings, and vectors outlive posix_spawn.
    let result = unsafe {
        check(libc::posix_spawn_file_actions_init(&mut actions))?;
        let launched = (|| {
            check(libc::posix_spawnattr_init(&mut attrs))?;
            check(libc::posix_spawnattr_setflags(
                &mut attrs,
                (libc::POSIX_SPAWN_CLOEXEC_DEFAULT | libc::POSIX_SPAWN_SETPGROUP) as libc::c_short,
            ))?;
            check(libc::posix_spawnattr_setpgroup(&mut attrs, 0))?;
            check(libc::posix_spawn_file_actions_addchdir_np(
                &mut actions,
                c"/".as_ptr(),
            ))?;
            check(libc::posix_spawn_file_actions_adddup2(
                &mut actions,
                input.as_raw_fd(),
                0,
            ))?;
            for fd in [1, 2] {
                check(libc::posix_spawn_file_actions_addopen(
                    &mut actions,
                    fd,
                    c"/dev/null".as_ptr(),
                    libc::O_WRONLY,
                    0,
                ))?;
            }
            check(libc::posix_spawn(
                &mut pid,
                executable.as_ptr(),
                &actions,
                &attrs,
                argv.as_ptr(),
                env.as_ptr(),
            ))
        })();
        if !attrs.is_null() {
            libc::posix_spawnattr_destroy(&mut attrs);
        }
        libc::posix_spawn_file_actions_destroy(&mut actions);
        launched
    };
    result.context("launch script")?;
    Ok(Child(pid))
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn spawn(path: &str, input: File) -> Result<Child> {
    use std::{
        os::unix::process::CommandExt,
        process::{Command, Stdio},
    };
    let executable = CString::new(path)?;
    // The fallback below must also cover descriptors inherited above a
    // lowered soft limit. /dev/fd is only used to extend that upper bound.
    let soft_limit = unsafe { libc::getdtablesize() };
    let end = fs::read_dir("/dev/fd")?
        .filter_map(|entry| {
            entry
                .ok()?
                .file_name()
                .to_str()?
                .parse::<libc::c_int>()
                .ok()
        })
        .map(|fd| fd.saturating_add(1))
        .fold(soft_limit, libc::c_int::max);
    let mut cmd = Command::new(path);
    cmd.current_dir("/")
        .env_clear()
        .process_group(0)
        .stdin(Stdio::from(input))
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // execvp can run a shell on ENOEXEC. Use execve and keep the standard
    // library's close-on-exec status pipe, which reports failed execs.
    // SAFETY: only async-signal-safe syscalls in the pre-exec closure.
    unsafe {
        cmd.pre_exec(move || {
            #[cfg(target_os = "linux")]
            let marked = libc::syscall(
                libc::SYS_close_range,
                3u32,
                u32::MAX,
                libc::CLOSE_RANGE_CLOEXEC,
            ) == 0;
            #[cfg(not(target_os = "linux"))]
            let marked = false;
            if !marked {
                for fd in 3..end {
                    if libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) < 0 {
                        let error = io::Error::last_os_error();
                        if error.raw_os_error() != Some(libc::EBADF) {
                            return Err(error);
                        }
                    }
                }
            }
            let argv = [executable.as_ptr(), ptr::null()];
            let env = [ptr::null()];
            libc::execve(executable.as_ptr(), argv.as_ptr(), env.as_ptr());
            Err(io::Error::last_os_error())
        });
    }
    Ok(Child(cmd.spawn().context("launch script")?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{EventKind, Target, TargetKind};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    #[test]
    fn script_does_not_inherit_an_open_descriptor_even_without_cloexec() {
        let dir = tempfile::tempdir().unwrap();
        let file = tempfile::tempfile_in(dir.path()).unwrap();
        // SAFETY: fcntl duplicates the live descriptor and transfers ownership
        // of the new descriptor on success. F_DUPFD omits CLOEXEC on purpose.
        let fd = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_DUPFD, 64) };
        assert!(fd >= 64);
        let leaked = unsafe { OwnedFd::from_raw_fd(fd) };
        let script = dir.path().join("callback");
        let seen = dir.path().join("seen");
        fs::write(
            &script,
            format!(
                "#!/bin/sh\n[ ! -e /dev/fd/{fd} ] && /bin/cat > '{}'\n",
                seen.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
        let target = Target {
            id: "issue".into(),
            owner: "example".into(),
            repo: "repo".into(),
            kind: TargetKind::Issue { number: 1 },
        };
        let delivery = Delivery {
            version: 1,
            id: 1,
            watch_id: 1,
            event_id: 1,
            consumer: "test".into(),
            target_url: target.url(),
            target,
            kind: EventKind::Closed,
            source_at: Some(1),
            observed_at: 1,
            acked: false,
            details: serde_json::json!({}),
        };
        let input = prepare(dir.path(), &delivery).unwrap();
        let mut child = spawn(script.to_str().unwrap(), input).unwrap();
        let exit = child.reap().unwrap();
        assert!(exit.success(), "child exited {exit}");
        assert_eq!(
            fs::read_to_string(seen).unwrap(),
            format!("{}\n", serde_json::to_string(&delivery).unwrap())
        );
        drop(leaked);
    }
}
