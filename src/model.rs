use anyhow::{Result, bail, ensure};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    str::FromStr,
};

pub const DAY: i64 = 86_400;
pub const MAX_TTL: i64 = 7 * DAY;
pub const DELIVERY_RETENTION: i64 = 7 * DAY;
pub const DEFAULT_CONSUMER: &str = "local";
pub const OVERLAP: i64 = 120;
pub const SWEEP: i64 = 600;

pub fn now() -> i64 {
    #[cfg(debug_assertions)]
    if std::env::var_os("AGENT_PR_ALERTS_TEST_API").is_some()
        && let Some(path) = std::env::var_os("AGENT_PR_ALERTS_TEST_CLOCK")
        && let Ok(text) = std::fs::read_to_string(path)
        && let Ok(t) = text.trim().parse::<i64>()
        && (1_000_000_000..3_000_000_000).contains(&t)
    {
        return t;
    }
    Utc::now().timestamp()
}

pub fn iso(seconds: i64) -> String {
    DateTime::<Utc>::from_timestamp(seconds, 0)
        .expect("timestamp in UTC range")
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

pub fn time(value: &Value) -> Option<i64> {
    DateTime::parse_from_rfc3339(value.as_str()?)
        .ok()
        .map(|t| t.timestamp())
}

pub fn ttl(input: &str) -> Result<i64> {
    let (n, multiplier) = match input.as_bytes().last() {
        Some(b's') => (&input[..input.len() - 1], 1),
        Some(b'm') => (&input[..input.len() - 1], 60),
        Some(b'h') => (&input[..input.len() - 1], 3600),
        Some(b'd') => (&input[..input.len() - 1], DAY),
        _ => bail!("expected a duration such as 30m, 12h or 7d"),
    };
    let seconds = n.parse::<i64>()?.checked_mul(multiplier).unwrap_or(0);
    ensure!(
        (1..=MAX_TTL).contains(&seconds),
        "watch duration must be between 1s and 7d"
    );
    Ok(seconds)
}

pub fn consumer(input: &str) -> Result<()> {
    if crate::script::reserved_consumer(input) {
        return Ok(());
    }
    named_consumer(input)
}

pub fn named_consumer(input: &str) -> Result<()> {
    ensure!(
        !input.is_empty()
            && input.len() <= 128
            && input
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b)),
        "consumer must be 1–128 letters, numbers, or -_.:"
    );
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Resource {
    Pull,
    Issue,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct CommitSha(String);

impl CommitSha {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl FromStr for CommitSha {
    type Err = anyhow::Error;

    fn from_str(input: &str) -> Result<Self> {
        ensure!(
            input.len() == 40 && input.bytes().all(|b| b.is_ascii_hexdigit()),
            "expected a full 40-character commit SHA"
        );
        Ok(Self(input.to_ascii_lowercase()))
    }
}

impl TryFrom<String> for CommitSha {
    type Error = anyhow::Error;

    fn try_from(input: String) -> Result<Self> {
        input.parse()
    }
}

impl From<CommitSha> for String {
    fn from(sha: CommitSha) -> Self {
        sha.0
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Selection {
    Numbered { number: u32, kind: Option<Resource> },
    Commit(CommitSha),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selector {
    pub owner: String,
    pub repo: String,
    pub selection: Selection,
}

impl Selector {
    pub fn key(&self) -> String {
        let repo = format!(
            "{}/{}",
            self.owner.to_ascii_lowercase(),
            self.repo.to_ascii_lowercase()
        );
        match &self.selection {
            Selection::Numbered { number, .. } => format!("{repo}#{number}"),
            Selection::Commit(sha) => format!("{repo}@{}", sha.as_str()),
        }
    }
}

pub(crate) fn validate_repository(owner: &str, repo: &str) -> Result<()> {
    let valid = |s: &str, extra: &[u8]| {
        !s.is_empty()
            && s.len() <= 100
            && s != "."
            && s != ".."
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
    };
    ensure!(
        valid(owner, b"-") && valid(repo, b"-_."),
        "invalid GitHub owner or repository"
    );
    Ok(())
}

impl FromStr for Selector {
    type Err = anyhow::Error;

    fn from_str(input: &str) -> Result<Self> {
        let (owner, repo, value, section) = if input.starts_with("https://") {
            let url = reqwest::Url::parse(input)?;
            ensure!(
                url.host_str() == Some("github.com")
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.port().is_none(),
                "expected a github.com URL"
            );
            let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
            ensure!(
                parts.len() == 4,
                "expected a GitHub PR, issue, or commit URL"
            );
            (
                parts[0].to_owned(),
                parts[1].to_owned(),
                parts[3].to_owned(),
                Some(parts[2].to_owned()),
            )
        } else {
            let (repo, value, section) = if let Some((repo, sha)) = input.rsplit_once('@') {
                (repo, sha, Some("commit".to_owned()))
            } else if let Some((repo, number)) = input.rsplit_once('#') {
                (repo, number, None)
            } else {
                bail!("expected a GitHub URL, owner/repo#number, or owner/repo@SHA");
            };
            let (owner, repo) = repo
                .split_once('/')
                .ok_or_else(|| anyhow::anyhow!("expected owner/repo#number or owner/repo@SHA"))?;
            (owner.to_owned(), repo.to_owned(), value.to_owned(), section)
        };
        validate_repository(&owner, &repo)?;
        let selection = if section.as_deref() == Some("commit") {
            Selection::Commit(value.parse()?)
        } else {
            let kind = match section.as_deref() {
                Some("pull") => Some(Resource::Pull),
                Some("issues") => Some(Resource::Issue),
                None => None,
                _ => bail!("expected a GitHub PR, issue, or commit URL"),
            };
            ensure!(
                !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()),
                "invalid PR or issue number"
            );
            let number = value.parse()?;
            ensure!(
                number > 0 && number <= i32::MAX as u32,
                "invalid PR or issue number"
            );
            Selection::Numbered { number, kind }
        };
        Ok(Self {
            owner,
            repo,
            selection,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TargetKind {
    Pull {
        number: u32,
    },
    Issue {
        number: u32,
    },
    Commit {
        sha: CommitSha,
        repository_id: String,
    },
}

impl TargetKind {
    pub fn event_groups(&self) -> &'static [Group] {
        match self {
            Self::Pull { .. } => &[
                Group::Comments,
                Group::Reviews,
                Group::Ci,
                Group::State,
                Group::Conflicts,
                Group::Reactions,
            ],
            Self::Issue { .. } => &[Group::Comments, Group::State, Group::Reactions],
            Self::Commit { .. } => &[Group::Ci],
        }
    }

    pub fn effective_groups<'a>(&self, groups: &'a [Group]) -> &'a [Group] {
        if groups.is_empty() {
            self.event_groups()
        } else {
            groups
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    pub id: String,
    pub owner: String,
    pub repo: String,
    #[serde(flatten)]
    pub kind: TargetKind,
}

impl Target {
    pub fn is_pull(&self) -> bool {
        matches!(self.kind, TargetKind::Pull { .. })
    }

    pub fn commit_sha(&self) -> Option<&str> {
        match &self.kind {
            TargetKind::Commit { sha, .. } => Some(sha.as_str()),
            _ => None,
        }
    }

    pub fn selector(&self) -> Selector {
        let selection = match &self.kind {
            TargetKind::Pull { number } => Selection::Numbered {
                number: *number,
                kind: Some(Resource::Pull),
            },
            TargetKind::Issue { number } => Selection::Numbered {
                number: *number,
                kind: Some(Resource::Issue),
            },
            TargetKind::Commit { sha, .. } => Selection::Commit(sha.clone()),
        };
        Selector {
            owner: self.owner.clone(),
            repo: self.repo.clone(),
            selection,
        }
    }

    pub fn url(&self) -> String {
        let path = match &self.kind {
            TargetKind::Pull { number } => format!("pull/{number}"),
            TargetKind::Issue { number } => format!("issues/{number}"),
            TargetKind::Commit { sha, .. } => format!("commit/{}", sha.as_str()),
        };
        format!("https://github.com/{}/{}/{path}", self.owner, self.repo)
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum Until {
    #[default]
    Terminal,
    Merged,
    Expiry,
}

impl Until {
    pub fn stops(self, state: State) -> bool {
        match self {
            Self::Terminal => matches!(state, State::Closed | State::Merged),
            Self::Merged => state == State::Merged,
            Self::Expiry => false,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Open,
    Closed,
    Merged,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum Group {
    Comments,
    Reviews,
    Ci,
    State,
    Conflicts,
    Reactions,
}

pub fn group_names(groups: &[Group]) -> String {
    use clap::ValueEnum;
    groups
        .iter()
        .filter_map(ValueEnum::to_possible_value)
        .map(|value| value.get_name().to_owned())
        .collect::<Vec<_>>()
        .join(", ")
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    CommentCreated,
    ReviewSubmitted,
    ReviewDismissed,
    ReviewCommentCreated,
    CheckFailed,
    CheckRecovered,
    ChecksPassed,
    MergeConflictDetected,
    ReactionAdded,
    HeadChanged,
    ReadyForReview,
    Closed,
    Reopened,
    Merged,
}

impl EventKind {
    pub fn group(self) -> Group {
        match self {
            Self::CommentCreated | Self::ReviewCommentCreated => Group::Comments,
            Self::ReviewSubmitted | Self::ReviewDismissed => Group::Reviews,
            Self::CheckFailed | Self::CheckRecovered | Self::ChecksPassed => Group::Ci,
            Self::MergeConflictDetected => Group::Conflicts,
            Self::ReactionAdded => Group::Reactions,
            Self::HeadChanged
            | Self::ReadyForReview
            | Self::Closed
            | Self::Reopened
            | Self::Merged => Group::State,
        }
    }

    pub fn terminal(self) -> Option<State> {
        match self {
            Self::Closed => Some(State::Closed),
            Self::Merged => Some(State::Merged),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::CommentCreated => "new conversation comment",
            Self::ReviewSubmitted => "review submitted",
            Self::ReviewDismissed => "review dismissed",
            Self::ReviewCommentCreated => "new inline review comment",
            Self::CheckFailed => "check failed",
            Self::CheckRecovered => "check recovered",
            Self::ChecksPassed => "all checks passed",
            Self::MergeConflictDetected => "merge conflict detected",
            Self::ReactionAdded => "reaction added",
            Self::HeadChanged => "head changed",
            Self::ReadyForReview => "ready for review",
            Self::Closed => "closed",
            Self::Reopened => "reopened",
            Self::Merged => "merged",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Fact {
    pub key: String,
    pub kind: EventKind,
    pub source_at: Option<i64>,
    pub node_id: Option<String>,
    pub details: Value,
}

impl Fact {
    pub fn lifecycle(kind: EventKind, at: i64) -> Self {
        Self {
            key: format!("{kind:?}:{at}"),
            kind,
            source_at: Some(at),
            node_id: None,
            details: serde_json::json!({}),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Watch {
    pub id: i64,
    pub target: Target,
    pub consumer: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    pub registered_at: i64,
    pub expires_at: i64,
    pub until: Until,
    pub groups: Vec<Group>,
    pub end_reason: Option<String>,
    pub finalizing_until: Option<i64>,
    pub final_incomplete: bool,
    pub state: Option<State>,
    pub head_sha: Option<String>,
    pub failing_checks: Vec<String>,
    pub last_ok_at: Option<i64>,
    pub next_poll_at: i64,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Delivery {
    pub version: u16,
    pub id: i64,
    pub watch_id: i64,
    pub event_id: i64,
    pub consumer: String,
    pub target: Target,
    pub target_url: String,
    pub kind: EventKind,
    pub source_at: Option<i64>,
    pub observed_at: i64,
    pub acked: bool,
    pub details: Value,
}

/// Small metadata-only view for hosts that cannot hold a streaming follower.
#[derive(Default, Serialize)]
pub struct InboxSnapshot {
    pub unread: i64,
    pub active_watches: i64,
    pub cursor: i64,
    pub new_unread: i64,
    pub paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wake_authority: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authority_epoch: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub freshness_watermark_delivery_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wake_target: Option<crate::wake::WakeTarget>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Pending,
    Failed,
    Passed,
    Other,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Check {
    pub id: String,
    pub logical: String,
    pub name: String,
    pub outcome: Outcome,
    pub verdict: String,
    pub at: Option<i64>,
    pub url: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CheckScan {
    pub commit: String,
    pub cursor: String,
    pub checks: Vec<Check>,
    pub expected: u32,
    pub signature: String,
    pub started_at: i64,
    pub due_at: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReactionSubjectKind {
    PullRequest,
    Issue,
    Comment,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ReactionSubject {
    pub kind: ReactionSubjectKind,
    pub url: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TimelineScan {
    pub since: i64,
    pub started_at: i64,
    pub cursor: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PollState {
    pub state: Option<State>,
    pub head: Option<String>,
    #[serde(default)]
    pub conflict_active: bool,
    #[serde(default)]
    pub conflict_episode: u64,
    pub checks: BTreeMap<String, Check>,
    // Keep the last known failure through a pending rerun. Absence isn't recovery.
    pub failures: BTreeMap<String, Check>,
    pub ci_signature: Option<String>,
    pub ci_next_full: i64,
    #[serde(default)]
    pub ci_passed_sha: Option<String>,
    #[serde(default)]
    pub ci_passed_episode: u64,
    #[serde(default)]
    pub ci_saw_non_green: bool,
    #[serde(default)]
    pub check_scan: Option<CheckScan>,
    #[serde(default)]
    pub pending_reviews: BTreeSet<String>,
    #[serde(default)]
    pub reaction_counts: BTreeMap<String, BTreeMap<String, u64>>,
    #[serde(default)]
    pub pending_reaction_subjects: BTreeMap<String, ReactionSubject>,
    #[serde(default)]
    pub next_hydrate: i64,
    #[serde(default)]
    pub hydrate_error: Option<String>,
    pub timeline: Option<TimelineScan>,
    #[serde(default)]
    pub pending_terminals: Vec<(State, i64)>,
    pub timeline_checkpoint: i64,
    pub inline_checkpoint: i64,
    pub next_poll: i64,
    pub next_sweep: i64,
    pub last_change: i64,
    pub last_ok: Option<i64>,
    pub base_error: Option<String>,
    pub ci_error: Option<String>,
    pub sweep_error: Option<String>,
}

impl PollState {
    pub fn fresh(at: i64) -> Self {
        Self {
            next_poll: at,
            next_sweep: at + SWEEP,
            last_change: at,
            timeline_checkpoint: at,
            inline_checkpoint: at,
            ..Self::default()
        }
    }

    pub fn failing_checks(&self) -> impl Iterator<Item = &str> {
        self.checks
            .values()
            .filter(|c| c.outcome == Outcome::Failed)
            .map(|c| c.name.as_str())
    }

    pub fn cadence(&self, at: i64) -> i64 {
        let quiet = at - self.last_change;
        if quiet < 180
            || (quiet < 900 && self.checks.values().any(|c| c.outcome == Outcome::Pending))
        {
            30
        } else if quiet >= 900 {
            180
        } else {
            60
        }
    }
}

#[derive(Clone, Debug)]
pub struct Job {
    pub target: Target,
    pub generation: i64,
    pub registered_at: i64,
    pub poll: PollState,
    pub live: bool,
    pub finalizing: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selectors_and_ttl() {
        let a: Selector = "https://github.com/Org/thing/pull/42#discussion_r3"
            .parse()
            .unwrap();
        assert_eq!(a.key(), "org/thing#42");
        assert_eq!(
            a.selection,
            Selection::Numbered {
                number: 42,
                kind: Some(Resource::Pull)
            }
        );
        assert!(
            "https://github.com@example.com/x/y/pull/42"
                .parse::<Selector>()
                .is_err()
        );
        assert!(
            "https://github.com/x/y/pull/42/files"
                .parse::<Selector>()
                .is_err()
        );
        assert!("org/thing#0".parse::<Selector>().is_err());
        assert_eq!(ttl("7d").unwrap(), MAX_TTL);
        assert!(ttl("8d").is_err());
    }

    #[test]
    fn poll_snapshot_without_conflict_fields_starts_unlatched() {
        let mut legacy = serde_json::to_value(PollState::fresh(123)).unwrap();
        let fields = legacy.as_object_mut().unwrap();
        fields.remove("conflict_active");
        fields.remove("conflict_episode");
        fields.remove("ci_passed_sha");
        fields.remove("ci_passed_episode");
        fields.remove("ci_saw_non_green");
        fields.remove("reaction_counts");
        fields.remove("pending_reaction_subjects");
        fields.insert("head".into(), serde_json::json!("existing-head"));
        let poll: PollState = serde_json::from_value(legacy).unwrap();
        assert_eq!(poll.head.as_deref(), Some("existing-head"));
        assert_eq!(poll.timeline_checkpoint, 123);
        assert!(!poll.conflict_active);
        assert_eq!(poll.conflict_episode, 0);
        assert_eq!(poll.ci_passed_sha, None);
        assert_eq!(poll.ci_passed_episode, 0);
        assert!(!poll.ci_saw_non_green);
        assert!(poll.reaction_counts.is_empty());
        assert!(poll.pending_reaction_subjects.is_empty());
    }

    #[test]
    fn exact_commit_selectors_and_numbered_json_compatibility() {
        let sha = "aBcD".repeat(10);
        let url: Selector = format!("https://github.com/Org/Thing/commit/{sha}#diff-1")
            .parse()
            .unwrap();
        let short: Selector = format!("org/thing@{sha}").parse().unwrap();
        assert_eq!(url.key(), short.key());
        assert_eq!(
            short.key(),
            format!("org/thing@{}", sha.to_ascii_lowercase())
        );
        for invalid in [
            "org/thing@main",
            "org/thing@deadbee",
            "https://github.com/o/r/commit/HEAD",
            &sha,
        ] {
            assert!(invalid.parse::<Selector>().is_err(), "{invalid}");
        }
        for kind in ["pull", "issue"] {
            let saved = serde_json::json!({"id":"old-id","kind":kind,"owner":"org","repo":"thing","number":42});
            let target: Target = serde_json::from_value(saved.clone()).unwrap();
            assert_eq!(serde_json::to_value(target).unwrap(), saved);
        }
    }
}
