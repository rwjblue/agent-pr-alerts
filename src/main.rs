use agent_pr_alerts::{
    model::{self, DEFAULT_CONSUMER, Delivery, Group, Resource, Selection, Selector, Until, Watch},
    protocol::{self, Frame, Request},
    script,
    service::{self, Paths, Start},
    wake::{self, OutboxEntry, OutboxStatus, WakeConfig},
};
use anyhow::{Result, bail, ensure};
use clap::{
    Args, Parser, Subcommand, ValueEnum,
    builder::{PossibleValue, PossibleValuesParser, TypedValueParser},
};
use serde_json::{Value, json};
use std::{
    io::{self, Write},
    path::PathBuf,
};

mod skill;

#[derive(Parser)]
#[command(version, about)]
struct Cli {
    #[command(subcommand)]
    command: Action,
}

#[derive(Subcommand)]
enum Action {
    #[command(flatten)]
    Alerts(AlertsAction),
    /// Show or install the agent skill.
    Skill {
        #[command(subcommand)]
        command: SkillCommand,
    },
}

#[derive(Subcommand)]
enum SkillCommand {
    /// Print the agent guide for this version as Markdown.
    Show,
    /// Install the bundled skill offline.
    ///
    /// Installs in $HOME/.agents/skills and in $HOME/.claude/skills if $HOME/.claude exists.
    Install {
        /// Install only in this skills root instead of the default locations.
        #[arg(long, value_name = "SKILLS_ROOT")]
        dir: Option<PathBuf>,
    },
}

#[derive(Subcommand)]
enum AlertsAction {
    /// Register, list, or stop expiring watches.
    Watch {
        #[command(subcommand)]
        command: WatchCommand,
    },
    /// Read or acknowledge a consumer's durable inbox.
    Events {
        #[command(subcommand)]
        command: EventCommand,
    },
    /// Inspect or explicitly control the on-demand background service.
    Service {
        #[command(subcommand)]
        command: ServiceCommand,
    },
    /// Configure, inspect, or drain the durable non-waking Agent Wake shadow outbox.
    Wake {
        #[command(subcommand)]
        command: WakeCommand,
    },
    /// Show polling coverage, GitHub quota, and local service diagnostics.
    Doctor {
        #[arg(long)]
        json: bool,
        /// Report only the resolved state directory, without contacting the service.
        #[arg(long, requires = "json")]
        state_dir_only: bool,
    },
}

#[derive(Args)]
#[group(multiple = false)]
struct Recipient {
    /// Use a named inbox instead of running a script.
    #[arg(long)]
    consumer: Option<String>,
    /// Select a script recipient by absolute executable path, instead of --consumer.
    #[arg(long, value_name = "ABSOLUTE_PATH")]
    script: Option<String>,
}

impl Recipient {
    fn key(&self) -> Result<String> {
        if let Some(path) = &self.script {
            return script::consumer(path);
        }
        let to = self.consumer.as_deref().unwrap_or(DEFAULT_CONSUMER);
        model::named_consumer(to)?;
        Ok(to.into())
    }
}

#[derive(Clone, Copy)]
enum EventFilter {
    All,
    Group(Group),
}

fn event_filter_parser() -> impl TypedValueParser<Value = EventFilter> {
    let values = std::iter::once(PossibleValue::new("all")).chain(
        Group::value_variants()
            .iter()
            .filter_map(ValueEnum::to_possible_value),
    );
    PossibleValuesParser::new(values).map(|name| {
        if name == "all" {
            EventFilter::All
        } else {
            EventFilter::Group(Group::from_str(&name, false).expect("validated event group"))
        }
    })
}

#[derive(Subcommand)]
enum WatchCommand {
    /// Watch a GitHub PR, issue, or commit URL, owner/repo#number, or owner/repo@SHA.
    ///
    /// With --script, fresh alerts launch the executable with one JSON record on stdin.
    /// A successful launch is delivery; the service does not wait for the script to exit.
    Add {
        target: String,
        #[command(flatten)]
        recipient: Recipient,
        /// Fixed deadline (1s–7d). By default PR watches expire after 7d of inactivity; other watches after 7d.
        #[arg(long, value_parser = model::ttl)]
        ttl: Option<i64>,
        /// Defaults to terminal for PRs/issues and expiry for commits.
        #[arg(long, value_enum)]
        until: Option<Until>,
        /// Watch the actual landing commit of an already-merged PR instead of the PR.
        #[arg(long)]
        merge_commit: bool,
        /// Set the event groups for this watch. Omit to keep an existing filter or use the defaults on a new watch. Use `all` alone to reset to the defaults.
        #[arg(long, value_parser = event_filter_parser(), value_delimiter = ',')]
        events: Vec<EventFilter>,
        #[arg(long)]
        json: bool,
    },
    /// List active watches (or include stopped ones with --history).
    List {
        #[command(flatten)]
        recipient: Recipient,
        #[arg(long)]
        history: bool,
        #[arg(long)]
        json: bool,
    },
    /// Stop a watch by target or watch ID, scoped to its recipient.
    ///
    /// Removing a script watch prevents new launches but doesn't stop a running script.
    Remove {
        target_or_id: String,
        #[command(flatten)]
        recipient: Recipient,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum EventCommand {
    /// List pending deliveries without acknowledging them.
    Inbox {
        #[command(flatten)]
        recipient: Recipient,
        #[arg(long,default_value_t=30,value_parser=clap::value_parser!(u32).range(1..=100))]
        limit: u32,
        /// Read deliveries with IDs strictly above this cursor without starting the service.
        #[arg(long, value_parser = clap::value_parser!(i64).range(0..))]
        after: Option<i64>,
        #[arg(long)]
        history: bool,
        #[arg(long)]
        json: bool,
    },
    /// Show pending delivery and active watch counts as JSON.
    Count {
        #[command(flatten)]
        recipient: Recipient,
    },
    /// Read local inbox counts and freshness as JSON without starting the service.
    #[command(group(clap::ArgGroup::new("snapshot_recipient").required(true).args(["consumer", "script"])))]
    Snapshot {
        #[command(flatten)]
        recipient: Recipient,
        /// Cursor from the previous snapshot; omit to establish a baseline without replay.
        #[arg(long, value_parser = clap::value_parser!(i64).range(0..))]
        after: Option<i64>,
    },
    /// Stream pending then live deliveries as JSON Lines. Exits when there's no active watch.
    Follow {
        #[command(flatten)]
        recipient: Recipient,
    },
    /// Show a delivery and, for a comment/review, fetch its current body.
    Show {
        id: i64,
        #[command(flatten)]
        recipient: Recipient,
        /// Return local event metadata only.
        #[arg(long)]
        metadata_only: bool,
        #[arg(long)]
        json: bool,
    },
    /// Acknowledge one or more delivery IDs.
    Ack {
        #[arg(required = true)]
        ids: Vec<i64>,
        #[command(flatten)]
        recipient: Recipient,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum ServiceCommand {
    /// Run the service in the foreground (not required before adding watches).
    Run {
        #[arg(long, hide = true)]
        detached: bool,
        #[arg(long, hide = true, requires = "detached")]
        launch_mode: Option<String>,
    },
    /// Start or resume polling previously registered watches.
    Start {
        #[arg(long)]
        json: bool,
    },
    /// Stop without deleting watches or their queued deliveries.
    Stop {
        #[arg(long)]
        json: bool,
    },
    /// Show service status without starting it.
    Status {
        #[arg(long)]
        json: bool,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum WakeStatusFilter {
    Pending,
    Delivered,
    Skipped,
    Expired,
    #[value(name = "failed_permanent")]
    FailedPermanent,
}

impl From<WakeStatusFilter> for OutboxStatus {
    fn from(value: WakeStatusFilter) -> Self {
        match value {
            WakeStatusFilter::Pending => OutboxStatus::Pending,
            WakeStatusFilter::Delivered => OutboxStatus::Delivered,
            WakeStatusFilter::Skipped => OutboxStatus::Skipped,
            WakeStatusFilter::Expired => OutboxStatus::Expired,
            WakeStatusFilter::FailedPermanent => OutboxStatus::FailedPermanent,
        }
    }
}

#[derive(Subcommand)]
enum WakeCommand {
    /// Show Wake export/cutover configuration, consumer authorities, and outbox counts without starting the service.
    Status {
        /// Optional consumer name to highlight in the status report.
        #[arg(long)]
        consumer: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Inspect durable Wake outbox rows without starting the service.
    Outbox {
        #[arg(long, value_enum)]
        status: Option<WakeStatusFilter>,
        #[arg(long)]
        consumer: Option<String>,
        #[arg(long, default_value_t = 50, value_parser = clap::value_parser!(u32).range(1..=200))]
        limit: u32,
        #[arg(long)]
        json: bool,
    },
    /// Enable durable non-waking (`inbox_only`) shadow export into a separate Agent Wake store.
    Enable {
        /// Path or executable name of the `agent-wake` CLI binary.
        #[arg(long)]
        binary: Option<String>,
        /// Optional explicit Agent Wake state directory (`--state-dir`).
        #[arg(long)]
        state_dir: Option<PathBuf>,
        /// Target Agent Wake profile name (`--profile`).
        #[arg(long)]
        profile: Option<String>,
        /// Producer namespace passed to `agent-wake --producer` (clears `--as-producer`).
        #[arg(long, conflicts_with = "as_producer")]
        producer: Option<String>,
        /// Registered producer profile passed to `agent-wake --as-producer`.
        #[arg(long, conflicts_with = "producer")]
        as_producer: Option<String>,
        /// Non-empty shadow recipient prefix (default `shadow:`) isolating shadow deliveries from active consumers.
        #[arg(long)]
        consumer_prefix: Option<String>,
        /// Allow changing the Agent Wake target while consumers are already cut over.
        #[arg(long)]
        retarget: bool,
        #[arg(long)]
        json: bool,
    },
    /// Reversibly disable Wake shadow export while preserving local Alerts delivery and existing outbox rows.
    Disable {
        #[arg(long)]
        json: bool,
    },
    /// Preflight Agent Wake and cut over one consumer's wake delivery onto Agent Wake (`wake_if_open`).
    Cutover {
        /// Named consumer to cut over (for example `pi:<session-id>` or `project:<slug>`).
        #[arg(long)]
        consumer: String,
        /// Path or executable name of the `agent-wake` CLI binary.
        #[arg(long)]
        binary: Option<String>,
        /// Optional explicit Agent Wake state directory (`--state-dir`).
        #[arg(long)]
        state_dir: Option<PathBuf>,
        /// Target Agent Wake profile name (`--profile`).
        #[arg(long)]
        profile: Option<String>,
        /// Producer namespace passed to `agent-wake --producer` (clears `--as-producer`).
        #[arg(long, conflicts_with = "as_producer")]
        producer: Option<String>,
        /// Registered producer profile passed to `agent-wake --as-producer`.
        #[arg(long, conflicts_with = "producer")]
        as_producer: Option<String>,
        /// Allow changing the Agent Wake target while consumers are already cut over.
        #[arg(long)]
        retarget: bool,
        #[arg(long)]
        json: bool,
    },
    /// Reversibly roll back wake delivery from Agent Wake back to Agent PR Alerts without losing state.
    Rollback {
        /// Single consumer to roll back to Alerts wake authority.
        #[arg(long, conflicts_with = "all", required_unless_present = "all")]
        consumer: Option<String>,
        /// Roll back all consumers currently on Agent Wake authority.
        #[arg(long, conflicts_with = "consumer")]
        all: bool,
        #[arg(long)]
        json: bool,
    },
    /// Drain due Wake outbox publishes and ACK syncs immediately (or replay one `--delivery-id` idempotently).
    Drain {
        #[arg(long, value_parser = clap::value_parser!(i64).range(1..))]
        delivery_id: Option<i64>,
        #[arg(long)]
        json: bool,
    },
    /// Rotate the persisted store incarnation token (for example after restoring an older backup).
    RotateIncarnation {
        #[arg(long)]
        json: bool,
    },
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    match execute(Cli::parse()).await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("agent-pr-alerts: {err:#}");
            std::process::ExitCode::FAILURE
        }
    }
}

fn output(value: &Value) -> Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, value)?;
    writeln!(out)?;
    out.flush()?;
    Ok(())
}

fn text(text: &str) -> Result<()> {
    writeln!(io::stdout().lock(), "{text}")?;
    Ok(())
}

fn safe(s: &str) -> String {
    s.chars()
        .filter(|&c| {
            !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .collect()
}

fn watch_line(w: &Watch) -> String {
    let status = if let Some(reason) = &w.end_reason {
        reason.clone()
    } else if let Some(state) = w.state {
        format!("{state:?}").to_ascii_lowercase()
    } else if w.target.commit_sha().is_some() && w.last_ok_at.is_some() {
        "watching CI".into()
    } else {
        "initializing".into()
    };
    let mut s = format!(
        "#{} {} [{status}] until {}; events: {}",
        w.id,
        w.target.url(),
        model::iso(w.expires_at),
        model::group_names(w.target.kind.effective_groups(&w.groups)),
    );
    if w.target.commit_sha().is_some()
        && let Some(at) = w.last_ok_at
    {
        s.push_str(&format!("; last scan {}", model::iso(at)));
    }
    if w.finalizing_until.is_some() {
        s.push_str("; finishing review sweep");
    }
    if w.final_incomplete {
        s.push_str("; final sweep incomplete");
    }
    if !w.failing_checks.is_empty() {
        s.push_str(&format!("; {} failing check(s)", w.failing_checks.len()));
    }
    if let Some(script) = &w.script {
        s.push_str(&format!("; script {}", safe(script)));
    }
    if let Some(error) = &w.last_error {
        s.push_str(&format!("; delayed: {}", safe(error)));
    }
    s
}

fn reaction_emoji(content: &str) -> &str {
    match content {
        "THUMBS_UP" => "👍",
        "THUMBS_DOWN" => "👎",
        "LAUGH" => "😄",
        "HOORAY" => "🎉",
        "CONFUSED" => "😕",
        "HEART" => "❤️",
        "ROCKET" => "🚀",
        "EYES" => "👀",
        other => other,
    }
}

fn event_line(e: &Delivery) -> String {
    let hint = if e.kind == model::EventKind::ReactionAdded {
        let emoji = e.details["content"]
            .as_str()
            .map(reaction_emoji)
            .map(safe)
            .unwrap_or_else(|| "reaction".into());
        let who = e.details["author"].as_str().map(safe);
        let where_on = match e.details["subject_kind"].as_str() {
            Some("pull_request") => Some("PR"),
            Some("issue") => Some("issue"),
            Some("comment") => Some("comment"),
            _ => None,
        };
        let mut text = emoji;
        if let Some(author) = who {
            text.push_str(&format!(" by {author}"));
        }
        if let Some(place) = where_on {
            text.push_str(&format!(" on {place}"));
        }
        Some(text)
    } else {
        e.details["name"]
            .as_str()
            .or_else(|| e.details["verdict"].as_str())
            .or_else(|| e.details["path"].as_str())
            .or_else(|| e.details["author"].as_str())
            .map(safe)
            .or_else(|| {
                if e.kind == model::EventKind::ChecksPassed
                    && let (Some(passed), Some(total)) = (
                        e.details["passed_count"].as_u64(),
                        e.details["check_count"].as_u64(),
                    )
                {
                    Some(if passed == total {
                        format!("{passed} passed")
                    } else {
                        format!("{passed}/{total} passed")
                    })
                } else {
                    None
                }
            })
    };
    format!(
        "#{} {} — {}{}",
        e.id,
        e.target_url,
        e.kind.label(),
        hint.map(|s| format!(" ({s})")).unwrap_or_default()
    )
}

fn outbox_line(entry: &OutboxEntry) -> String {
    let mut line = format!(
        "outbox#{} delivery#{} [{}] {} -> {} (attempts: {}, policy: {})",
        entry.id,
        entry.delivery_id,
        entry.status.as_str(),
        safe(&entry.consumer),
        safe(&entry.wake_consumer),
        entry.attempts,
        safe(&entry.requested_policy),
    );
    if let Some(wake_id) = entry.wake_delivery_id {
        line.push_str(&format!("; wake_delivery#{wake_id}"));
    }
    if entry.ack_sync_status != wake::AckSyncStatus::None {
        line.push_str(&format!("; ack_sync:{:?}", entry.ack_sync_status));
    }
    if let Some(err) = &entry.last_error {
        line.push_str(&format!("; last: {}", safe(err)));
    }
    line
}

async fn required(paths: &Paths, start: Start, req: Request) -> Result<Value> {
    match service::request(paths, start, req).await? {
        Some(v) => Ok(v),
        None if paths.stopped() => bail!("service was stopped; use service start to resume it"),
        None => bail!("no local watches or deliveries; use watch add first"),
    }
}

async fn execute(cli: Cli) -> Result<()> {
    match cli.command {
        Action::Alerts(action) => execute_alerts(action).await,
        Action::Skill { command } => match command {
            SkillCommand::Show => {
                io::stdout().lock().write_all(skill::GUIDE)?;
                Ok(())
            }
            SkillCommand::Install { dir } => {
                skill::install(dir.as_deref(), &mut io::stdout().lock())
            }
        },
    }
}

async fn execute_alerts(action: AlertsAction) -> Result<()> {
    let p = Paths::new()?;
    match action {
        AlertsAction::Watch { command } => match command {
            WatchCommand::Add {
                target,
                recipient,
                ttl,
                until,
                merge_commit,
                events,
                json,
            } => {
                let selector = target.parse::<Selector>()?;
                let consumer = recipient.key()?;
                if merge_commit {
                    ensure!(
                        matches!(
                            selector.selection,
                            Selection::Numbered {
                                kind: None | Some(Resource::Pull),
                                ..
                            }
                        ),
                        "--merge-commit requires a pull request"
                    );
                }
                let all_groups = events.iter().any(|event| matches!(event, EventFilter::All));
                ensure!(
                    !all_groups || events.len() == 1,
                    "use --events all by itself, not with other event groups"
                );
                let groups: Vec<_> = events
                    .into_iter()
                    .filter_map(|event| match event {
                        EventFilter::Group(group) => Some(group),
                        EventFilter::All => None,
                    })
                    .collect();
                let commit = merge_commit || matches!(selector.selection, Selection::Commit(_));
                if commit {
                    ensure!(
                        until.is_none_or(|rule| rule == Until::Expiry),
                        "commit watches only support --until expiry"
                    );
                    ensure!(
                        groups.iter().all(|&group| group == Group::Ci),
                        "commit watches only support --events ci or --events all"
                    );
                    ensure!(
                        !consumer.starts_with("pi:")
                            || all_groups
                            || matches!(groups.as_slice(), [Group::Ci]),
                        "This Pi extension cannot display commit alerts. Update the Pi package first (manual registration for a compatible Pi inbox requires --events ci or --events all)."
                    );
                }
                let request = if let Some(script) = recipient.script {
                    script::check_executable(&script)?;
                    Request::AddScript {
                        target,
                        script,
                        ttl,
                        until,
                        groups,
                        all_groups,
                        merge_commit,
                    }
                } else if commit {
                    Request::AddCommit {
                        target,
                        consumer,
                        ttl: ttl.unwrap_or(model::MAX_TTL),
                        merge_commit,
                    }
                } else {
                    Request::Add {
                        target,
                        consumer,
                        ttl,
                        until: until.unwrap_or_default(),
                        groups,
                        all_groups,
                    }
                };
                let value = required(&p, Start::Resume, request).await?;
                let watch: Watch = serde_json::from_value(value.clone())?;
                ensure!(watch.id > 0, "service did not confirm a watch ID");
                if json {
                    output(&value)?
                } else {
                    text(&watch_line(&watch))?
                }
            }
            WatchCommand::List {
                recipient,
                history,
                json,
            } => {
                let consumer = recipient.key()?;
                let value =
                    service::request(&p, Start::Existing, Request::List { consumer, history })
                        .await?;
                if value.is_none() && p.stopped() {
                    bail!("service was stopped; use service start to resume it");
                }
                let value = value.unwrap_or_else(|| json!([]));
                if json {
                    output(&value)?
                } else {
                    let watches: Vec<Watch> = serde_json::from_value(value)?;
                    if watches.is_empty() {
                        text("No matching watches.")?;
                    }
                    for w in watches {
                        text(&watch_line(&w))?;
                    }
                }
            }
            WatchCommand::Remove {
                target_or_id,
                recipient,
                json,
            } => {
                let consumer = recipient.key()?;
                let value = service::request(
                    &p,
                    Start::Existing,
                    Request::Remove {
                        target: target_or_id,
                        consumer,
                    },
                )
                .await?;
                if value.is_none() && p.stopped() {
                    bail!("service was stopped; use service start to resume it");
                }
                let v = value.unwrap_or_else(|| json!({"removed":false}));
                if json {
                    output(&v)?
                } else {
                    text(if v["removed"] == true {
                        "Watch removed; queued deliveries retained."
                    } else {
                        "No matching watch."
                    })?
                }
            }
        },
        AlertsAction::Events { command } => match command {
            EventCommand::Inbox {
                recipient,
                limit,
                after,
                history,
                json,
            } => {
                let consumer = recipient.key()?;
                let v = if let Some(after) = after {
                    serde_json::to_value(service::inbox_page(
                        &p, &consumer, after, limit, history,
                    )?)?
                } else {
                    let value = service::request(
                        &p,
                        Start::Existing,
                        Request::Inbox {
                            consumer,
                            limit,
                            history,
                        },
                    )
                    .await?;
                    if value.is_none() && p.stopped() {
                        bail!("service was stopped; use service start to resume it");
                    }
                    value.unwrap_or_else(|| json!([]))
                };
                if json {
                    output(&v)?
                } else {
                    let items: Vec<Delivery> = serde_json::from_value(v)?;
                    if items.is_empty() {
                        text("No matching deliveries.")?;
                    }
                    for e in items {
                        text(&event_line(&e))?;
                    }
                }
            }
            EventCommand::Count { recipient } => {
                let consumer = recipient.key()?;
                let v = match service::request(&p, Start::Existing, Request::Count { consumer })
                    .await?
                {
                    Some(v) => v,
                    None if p.stopped() => {
                        bail!("service was stopped; use service start to resume it")
                    }
                    None => json!({"unread":0,"active_watches":0}),
                };
                output(&v)?;
            }
            EventCommand::Snapshot { recipient, after } => {
                output(&service::inbox_snapshot(&p, &recipient.key()?, after).await?)?;
            }
            EventCommand::Follow { recipient } => {
                let consumer = recipient.key()?;
                let mut reconnect = false;
                'connect: while let Some(mut reader) =
                    service::follow(&p, &consumer, reconnect).await?
                {
                    reconnect = true;
                    loop {
                        let frame = match protocol::response(&mut reader).await {
                            Ok(frame) => frame,
                            Err(err) if protocol::transport_closed(&err) => continue 'connect,
                            Err(err) => return Err(err),
                        };
                        match frame {
                            Some(Frame::Event { delivery }) => {
                                output(&serde_json::to_value(delivery)?)?
                            }
                            Some(Frame::End) => break 'connect,
                            Some(Frame::Error { message }) => bail!("{message}"),
                            Some(Frame::Updating) | None => continue 'connect,
                            _ => bail!("unexpected local event stream frame"),
                        }
                    }
                }
            }
            EventCommand::Show {
                recipient,
                id,
                metadata_only,
                json,
            } => {
                let consumer = recipient.key()?;
                let v = required(
                    &p,
                    Start::Existing,
                    Request::Show {
                        consumer,
                        id,
                        body: !metadata_only,
                    },
                )
                .await?;
                if json {
                    output(&v)?
                } else {
                    let entry: Delivery = serde_json::from_value(v["delivery"].clone())?;
                    text(&event_line(&entry))?;
                    if let Some(url) = entry.details["url"]
                        .as_str()
                        .or_else(|| entry.details["subject_url"].as_str())
                    {
                        text(&safe(url))?;
                    }
                    if let Some(body) = v["body"].as_str() {
                        for line in body.lines() {
                            text(&safe(line))?;
                        }
                    }
                    if let Some(error) = v["body_unavailable"].as_str() {
                        text(&format!("Body unavailable: {}", safe(error)))?;
                    }
                }
            }
            EventCommand::Ack {
                recipient,
                ids,
                json,
            } => {
                let consumer = recipient.key()?;
                let v = required(&p, Start::Existing, Request::Ack { consumer, ids }).await?;
                if json {
                    output(&v)?
                } else {
                    text("Acknowledged.")?;
                }
            }
        },
        AlertsAction::Service {
            command:
                ServiceCommand::Run {
                    detached,
                    launch_mode,
                },
        } => {
            service::run(
                p,
                detached,
                launch_mode.as_deref().map(Start::parse_mode).transpose()?,
            )
            .await?
        }
        AlertsAction::Service {
            command: ServiceCommand::Start { json },
        } => {
            let v = required(&p, Start::Resume, Request::Resume).await?;
            if json {
                output(&v)?
            } else {
                text("Service started (exits when there are no watches).")?;
            }
        }
        AlertsAction::Service {
            command: ServiceCommand::Stop { json },
        } => {
            let v = service::request(&p, Start::Never, Request::Stop)
                .await?
                .unwrap_or_else(|| json!({"stopped":false}));
            if json {
                output(&v)?
            } else {
                text(if v["stopped"] == true {
                    "Service stopped; watches retained."
                } else {
                    "Service is not running."
                })?;
            }
        }
        AlertsAction::Wake { command } => match command {
            WakeCommand::Status { consumer, json } => {
                let mut v = service::wake_status(&p)?;
                if let Some(name) = consumer {
                    model::consumer(&name)?;
                    let matched = v["consumers"]
                        .as_array()
                        .and_then(|rows| {
                            rows.iter()
                                .find(|row| row["consumer"].as_str() == Some(name.as_str()))
                                .cloned()
                        })
                        .unwrap_or_else(|| {
                            json!({
                                "consumer": name,
                                "authority": "alerts",
                                "authority_epoch": null,
                                "freshness_watermark_delivery_id": 0,
                            })
                        });
                    v["consumer"] = matched;
                }
                if json {
                    output(&v)?;
                } else {
                    for line in serde_json::to_string_pretty(&v)?.lines() {
                        text(&safe(line))?;
                    }
                }
            }
            WakeCommand::Outbox {
                status,
                consumer,
                limit,
                json,
            } => {
                let items =
                    service::wake_outbox(&p, status.map(Into::into), consumer.as_deref(), limit)?;
                if json {
                    output(&serde_json::to_value(&items)?)?;
                } else if items.is_empty() {
                    text("No matching wake outbox entries.")?;
                } else {
                    for entry in &items {
                        text(&outbox_line(entry))?;
                    }
                }
            }
            WakeCommand::Enable {
                binary,
                state_dir,
                profile,
                producer,
                as_producer,
                consumer_prefix,
                retarget,
                json,
            } => {
                let current = service::wake_status(&p)?;
                let mut config: WakeConfig =
                    serde_json::from_value(current["config"].clone()).unwrap_or_default();
                config.enabled = true;
                if let Some(binary) = binary {
                    config.binary = binary;
                }
                if let Some(state_dir) = state_dir {
                    let rendered = state_dir
                        .to_str()
                        .ok_or_else(|| anyhow::anyhow!("wake --state-dir must be valid UTF-8"))?;
                    config.state_dir = Some(rendered.to_owned());
                }
                if let Some(profile) = profile {
                    config.profile = profile;
                }
                if let Some(producer) = producer {
                    config.as_producer = None;
                    config.producer_namespace = producer;
                }
                if let Some(registered) = as_producer {
                    config.as_producer = Some(registered);
                }
                if let Some(consumer_prefix) = consumer_prefix {
                    config.consumer_prefix = consumer_prefix;
                }
                let v = service::configure_wake(&p, config, retarget).await?;
                if json {
                    output(&v)?;
                } else {
                    text("Wake shadow export enabled (policy ceiling: inbox_only).")?;
                }
            }
            WakeCommand::Disable { json } => {
                let current = service::wake_status(&p)?;
                let mut config: WakeConfig =
                    serde_json::from_value(current["config"].clone()).unwrap_or_default();
                config.enabled = false;
                let v = service::configure_wake(&p, config, false).await?;
                if json {
                    output(&v)?;
                } else {
                    let cutover_active = v["consumers"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(|row| row["authority"] == "wake"));
                    if cutover_active {
                        text(
                            "Wake shadow export disabled. Cut-over consumers remain on Agent Wake until you run `agent-pr-alerts wake rollback`.",
                        )?;
                    } else {
                        text(
                            "Wake shadow export disabled; Alerts local delivery remains authoritative.",
                        )?;
                    }
                }
            }
            WakeCommand::Cutover {
                consumer,
                binary,
                state_dir,
                profile,
                producer,
                as_producer,
                retarget,
                json,
            } => {
                let current = service::wake_status(&p)?;
                let mut config: WakeConfig =
                    serde_json::from_value(current["config"].clone()).unwrap_or_default();
                if let Some(binary) = binary {
                    config.binary = binary;
                }
                if let Some(state_dir) = state_dir {
                    let rendered = state_dir
                        .to_str()
                        .ok_or_else(|| anyhow::anyhow!("wake --state-dir must be valid UTF-8"))?;
                    config.state_dir = Some(rendered.to_owned());
                }
                if let Some(profile) = profile {
                    config.profile = profile;
                }
                if let Some(producer) = producer {
                    config.as_producer = None;
                    config.producer_namespace = producer;
                }
                if let Some(registered) = as_producer {
                    config.as_producer = Some(registered);
                }
                let v = service::cutover_wake(&p, &consumer, config, retarget).await?;
                if json {
                    output(&v)?;
                } else {
                    text(&format!(
                        "Cut over consumer {} to Agent Wake (policy: {}; existing unread backlog preserved without replay).",
                        safe(&consumer),
                        wake::CUTOVER_POLICY
                    ))?;
                }
            }
            WakeCommand::Rollback {
                consumer,
                all,
                json,
            } => {
                let target = if all { None } else { consumer.as_deref() };
                let v = service::rollback_wake(&p, target).await?;
                if json {
                    output(&v)?;
                } else if let Some(name) = target {
                    text(&format!(
                        "Rolled back consumer {} to Agent PR Alerts wake authority; watches and unread backlog preserved.",
                        safe(name)
                    ))?;
                } else {
                    text(
                        "Rolled back all cut-over consumers to Agent PR Alerts wake authority; watches and unread backlog preserved.",
                    )?;
                }
            }
            WakeCommand::Drain { delivery_id, json } => {
                let report = service::drain_wake(&p, delivery_id).await?;
                if json {
                    output(&serde_json::to_value(&report)?)?;
                } else {
                    let mut summary = format!(
                        "Attempted {}, delivered {} (duplicates {}), skipped {}, expired {}, retryable {}, permanent {}, pending remaining {}.",
                        report.attempted,
                        report.delivered,
                        report.duplicates,
                        report.skipped,
                        report.expired,
                        report.retryable_failures,
                        report.permanent_failures,
                        report.pending_remaining
                    );
                    if report.ack_attempted > 0 || report.ack_pending_remaining > 0 {
                        summary.push_str(&format!(
                            " ACK syncs: attempted {}, synced {}, retryable {}, permanent {}, pending remaining {}.",
                            report.ack_attempted,
                            report.ack_synced,
                            report.ack_retryable_failures,
                            report.ack_permanent_failures,
                            report.ack_pending_remaining
                        ));
                    }
                    text(&summary)?;
                }
            }
            WakeCommand::RotateIncarnation { json } => {
                let v = service::rotate_wake_incarnation(&p).await?;
                if json {
                    output(&v)?;
                } else {
                    let prev = v["previous_store_incarnation"].as_str().unwrap_or("");
                    let next = v["store_incarnation"].as_str().unwrap_or("");
                    text(&format!(
                        "Rotated wake store incarnation from {} to {}.",
                        safe(prev),
                        safe(next)
                    ))?;
                }
            }
        },
        AlertsAction::Doctor {
            state_dir_only: true,
            ..
        } => output(&json!({"state_dir": p.state}))?,
        AlertsAction::Doctor { json, .. }
        | AlertsAction::Service {
            command: ServiceCommand::Status { json },
        } => {
            let v = service::status(&p).await?;
            if json {
                output(&v)?
            } else if v["running"] != true {
                text(if p.stopped() {
                    "Service stopped. Run service start or add a new watch."
                } else {
                    "Service is not running. The first watch starts it."
                })?;
                text(&format!("State: {}", p.state.display()))?;
            } else {
                for line in serde_json::to_string_pretty(&v)?.lines() {
                    text(&safe(line))?;
                }
            }
        }
    }
    Ok(())
}
