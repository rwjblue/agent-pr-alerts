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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selector {
    pub owner: String,
    pub repo: String,
    pub number: u32,
    pub kind: Option<Resource>,
}

impl Selector {
    pub fn key(&self) -> String {
        format!(
            "{}/{}#{}",
            self.owner.to_ascii_lowercase(),
            self.repo.to_ascii_lowercase(),
            self.number
        )
    }
}

impl FromStr for Selector {
    type Err = anyhow::Error;

    fn from_str(input: &str) -> Result<Self> {
        let (owner, repo, number, kind) = if input.starts_with("https://") {
            let url = reqwest::Url::parse(input)?;
            ensure!(
                url.host_str() == Some("github.com")
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.port().is_none(),
                "expected a github.com URL"
            );
            let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
            ensure!(parts.len() == 4, "expected a GitHub PR or issue URL");
            let kind = match parts[2] {
                "pull" => Resource::Pull,
                "issues" => Resource::Issue,
                _ => bail!("expected a GitHub PR or issue URL"),
            };
            (
                parts[0].to_owned(),
                parts[1].to_owned(),
                parts[3].to_owned(),
                Some(kind),
            )
        } else {
            let (repo, n) = input
                .rsplit_once('#')
                .ok_or_else(|| anyhow::anyhow!("expected a GitHub URL or owner/repo#number"))?;
            let (owner, repo) = repo
                .split_once('/')
                .ok_or_else(|| anyhow::anyhow!("expected owner/repo#number"))?;
            (owner.to_owned(), repo.to_owned(), n.to_owned(), None)
        };
        let valid = |s: &str, extra: &[u8]| {
            !s.is_empty()
                && s.len() <= 100
                && s != "."
                && s != ".."
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
        };
        ensure!(
            valid(&owner, b"-") && valid(&repo, b"-_."),
            "invalid GitHub owner or repository"
        );
        ensure!(
            !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()),
            "invalid PR or issue number"
        );
        let number = number.parse()?;
        ensure!(
            number > 0 && number <= i32::MAX as u32,
            "invalid PR or issue number"
        );
        Ok(Self {
            owner,
            repo,
            number,
            kind,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    pub id: String,
    pub owner: String,
    pub repo: String,
    pub number: u32,
    pub kind: Resource,
}

impl Target {
    pub fn selector(&self) -> Selector {
        Selector {
            owner: self.owner.clone(),
            repo: self.repo.clone(),
            number: self.number,
            kind: Some(self.kind),
        }
    }

    pub fn url(&self) -> String {
        let section = if self.kind == Resource::Pull {
            "pull"
        } else {
            "issues"
        };
        format!(
            "https://github.com/{}/{}/{section}/{}",
            self.owner, self.repo, self.number
        )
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
            Self::CheckFailed | Self::CheckRecovered => Group::Ci,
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
    pub new_actionable: i64,
    pub paused: bool,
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
    pub checks: BTreeMap<String, Check>,
    // Keep the last known failure through a pending rerun. Absence isn't recovery.
    pub failures: BTreeMap<String, Check>,
    pub ci_signature: Option<String>,
    pub ci_next_full: i64,
    #[serde(default)]
    pub check_scan: Option<CheckScan>,
    #[serde(default)]
    pub pending_reviews: BTreeSet<String>,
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
        assert_eq!(a.kind, Some(Resource::Pull));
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
}
