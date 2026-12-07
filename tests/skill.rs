use std::{
    fs,
    os::unix::fs::{MetadataExt, symlink},
    path::Path,
    process::{Command, Output, Stdio},
};

const BIN: &str = env!("CARGO_BIN_EXE_agent-pr-alerts");
const STUB: &[u8] = include_bytes!("../skills/agent-pr-alerts/SKILL.md");
const ENTRY: &str = "agent-pr-alerts/SKILL.md";

fn install(root: Option<&Path>) -> Command {
    let mut command = Command::new(BIN);
    command
        .args(["skill", "install"])
        .env_clear()
        .env("AGENT_PR_ALERTS_STATE_DIR", "relative-state-not-allowed");
    if let Some(root) = root {
        command.arg("--dir").arg(root);
    }
    command
}

fn success(out: Output) -> String {
    assert!(out.status.success(), "{:?}", out);
    assert!(out.stderr.is_empty(), "{:?}", out);
    String::from_utf8(out.stdout).unwrap()
}

fn conflict(root: &Path) {
    let out = install(Some(root)).output().unwrap();
    assert!(!out.status.success(), "{:?}", out);
    assert!(String::from_utf8_lossy(&out.stderr).contains("refusing to overwrite"));
}

#[test]
fn shows_the_embedded_guide_without_discovering_service_state() {
    let scratch = tempfile::tempdir().unwrap();
    let output = Command::new(BIN)
        .args(["skill", "show"])
        .env_clear()
        .env("AGENT_PR_ALERTS_STATE_DIR", "relative-state-not-allowed")
        .current_dir(scratch.path())
        .output()
        .unwrap();
    assert!(output.status.success(), "{:?}", output);
    assert_eq!(output.stdout, include_bytes!("../docs/agent-guide.md"));
    assert!(output.stderr.is_empty());
    assert_eq!(scratch.path().read_dir().unwrap().count(), 0);
}

#[test]
fn installs_the_bundled_stub_in_the_shared_root_and_leaves_identical_bytes_alone() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join(".agents/skills");
    let path = root.join(ENTRY);
    let run = || install(None).env("HOME", scratch.path()).output().unwrap();
    assert!(success(run()).starts_with("Installed skill: "));
    assert_eq!(fs::read(&path).unwrap(), STUB);
    let original = fs::metadata(&path).unwrap();
    assert!(success(run()).starts_with("Skill already installed: "));
    let same = fs::metadata(&path).unwrap();
    assert_eq!(same.ino(), original.ino());
    assert_eq!(same.modified().unwrap(), original.modified().unwrap());
    assert_eq!(root.read_dir().unwrap().count(), 1);
    assert_eq!(path.parent().unwrap().read_dir().unwrap().count(), 1);
    assert!(!scratch.path().join(".claude").exists());
}

#[test]
fn installs_in_both_default_roots_when_claudes_config_dir_exists() {
    let scratch = tempfile::tempdir().unwrap();
    let home = scratch.path().canonicalize().unwrap();
    fs::create_dir(home.join(".claude")).unwrap();
    let output = success(install(None).env("HOME", &home).output().unwrap());
    let paths = [
        home.join(".agents/skills").join(ENTRY),
        home.join(".claude/skills").join(ENTRY),
    ];
    assert_eq!(output.lines().count(), paths.len());
    for path in paths {
        assert!(output.contains(path.to_str().unwrap()));
        assert_eq!(fs::read(path).unwrap(), STUB);
    }
}

#[test]
fn default_conflict_preserves_existing_stub_and_still_installs_the_other_copy() {
    let scratch = tempfile::tempdir().unwrap();
    let home = scratch.path();
    let shared = home.join(".agents/skills").join(ENTRY);
    let claude = home.join(".claude/skills").join(ENTRY);
    fs::create_dir_all(shared.parent().unwrap()).unwrap();
    fs::write(&shared, b"custom skill").unwrap();
    fs::create_dir(home.join(".claude")).unwrap();
    let out = install(None).env("HOME", home).output().unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("refusing to overwrite"));
    assert!(String::from_utf8_lossy(&out.stdout).starts_with("Installed skill: "));
    assert_eq!(fs::read(claude).unwrap(), STUB);
    assert_eq!(fs::read(shared).unwrap(), b"custom skill");
}

#[test]
fn aliased_default_roots_are_installed_once() {
    let scratch = tempfile::tempdir().unwrap();
    let home = scratch.path();
    let agents = home.join(".agents");
    fs::create_dir(&agents).unwrap();
    symlink(&agents, home.join(".claude")).unwrap();
    let output = success(install(None).env("HOME", home).output().unwrap());
    assert_eq!(output.lines().count(), 1);
    assert_eq!(fs::read(agents.join("skills").join(ENTRY)).unwrap(), STUB);
}

#[test]
fn explicit_root_skips_both_default_roots() {
    let scratch = tempfile::tempdir().unwrap();
    let home = scratch.path();
    let root = home.join("custom skills");
    fs::create_dir(home.join(".claude")).unwrap();
    let output = success(install(Some(&root)).env("HOME", home).output().unwrap());
    assert_eq!(output.lines().count(), 1);
    assert_eq!(fs::read(root.join(ENTRY)).unwrap(), STUB);
    assert!(!home.join(".agents").exists());
    assert!(!home.join(".claude/skills").exists());
}

#[test]
fn explicit_root_needs_no_home_and_can_be_a_dotfiles_link() {
    let scratch = tempfile::tempdir().unwrap();
    let target = scratch.path().join("my dotfiles");
    let link = scratch.path().join("skills");
    fs::create_dir(&target).unwrap();
    symlink(&target, &link).unwrap();
    let output = success(install(Some(&link)).output().unwrap());
    let installed = target.canonicalize().unwrap().join(ENTRY);
    assert!(output.contains(installed.to_str().unwrap()));
    assert_eq!(fs::read(&installed).unwrap(), STUB);
}

#[test]
fn preserves_an_edited_file_or_foreign_directory() {
    let scratch = tempfile::tempdir().unwrap();
    let path = scratch.path().join(ENTRY);
    fs::create_dir(path.parent().unwrap()).unwrap();
    conflict(scratch.path());
    assert!(!path.exists());
    fs::write(&path, b"personal changes\n").unwrap();
    conflict(scratch.path());
    assert_eq!(fs::read(&path).unwrap(), b"personal changes\n");
}

#[test]
fn never_follows_managed_directory_or_file_links() {
    let scratch = tempfile::tempdir().unwrap();
    for live in [false, true] {
        let target = scratch.path().join(if live { "exists" } else { "missing" });
        let root = scratch.path().join(format!("skills-{live}"));
        let path = root.join(ENTRY);
        let dir = path.parent().unwrap();
        fs::create_dir(&root).unwrap();
        if live {
            fs::create_dir(&target).unwrap();
            fs::write(target.join("SKILL.md"), STUB).unwrap();
        }
        symlink(&target, dir).unwrap();
        conflict(&root);
        assert_eq!(fs::read_link(dir).unwrap(), target);

        fs::remove_file(dir).unwrap();
        fs::create_dir(dir).unwrap();
        let outside = target.join("SKILL.md");
        symlink(&outside, &path).unwrap();
        conflict(&root);
        assert_eq!(fs::read_link(&path).unwrap(), outside);
        if live {
            assert_eq!(fs::read(outside).unwrap(), STUB);
        } else {
            assert!(!target.exists());
        }
    }
}

#[test]
fn concurrent_installs_publish_one_complete_copy() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("skills");
    let children: Vec<_> = (0..6)
        .map(|_| {
            install(Some(&root))
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap()
        })
        .collect();
    let installed = children
        .into_iter()
        .map(|child| success(child.wait_with_output().unwrap()))
        .filter(|line| line.starts_with("Installed skill: "))
        .count();
    assert_eq!(installed, 1);
    assert_eq!(fs::read(root.join(ENTRY)).unwrap(), STUB);
    assert_eq!(root.read_dir().unwrap().count(), 1);
}
