use agent_pr_alerts::{
    model::{self, DEFAULT_CONSUMER, Delivery, Group, Resource, Selection, Selector, Until, Watch},
    protocol::{self, Frame, Request},
    service::{self, Paths, Start},
};
use anyhow::{Result, bail, ensure};
use clap::{Parser, Subcommand};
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
    /// Show polling coverage, GitHub quota, and local service diagnostics.
    Doctor {
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum WatchCommand {
    /// Watch a GitHub PR, issue, or commit URL, owner/repo#number, or owner/repo@SHA.
    Add {
        target: String,
        #[arg(long,default_value=DEFAULT_CONSUMER)]
        consumer: String,
        /// Duration (1s–7d); repeated adds don't renew the watch.
        #[arg(long,default_value="7d",value_parser=model::ttl)]
        ttl: i64,
        /// Defaults to terminal for PRs/issues and expiry for commits.
        #[arg(long, value_enum)]
        until: Option<Until>,
        /// Watch the actual landing commit of an already-merged PR instead of the PR.
        #[arg(long)]
        merge_commit: bool,
        /// Restrict notices to these groups; default is all applicable groups.
        #[arg(long, value_enum, value_delimiter = ',')]
        events: Vec<Group>,
        #[arg(long)]
        json: bool,
    },
    /// List active watches (or include stopped ones with --history).
    List {
        #[arg(long,default_value=DEFAULT_CONSUMER)]
        consumer: String,
        #[arg(long)]
        history: bool,
        #[arg(long)]
        json: bool,
    },
    /// Stop a watch by target or watch ID, scoped to its consumer.
    Remove {
        target_or_id: String,
        #[arg(long,default_value=DEFAULT_CONSUMER)]
        consumer: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum EventCommand {
    /// List pending deliveries without acknowledging them.
    Inbox {
        #[arg(long,default_value=DEFAULT_CONSUMER)]
        consumer: String,
        #[arg(long,default_value_t=30,value_parser=clap::value_parser!(u32).range(1..=100))]
        limit: u32,
        #[arg(long)]
        history: bool,
        #[arg(long)]
        json: bool,
    },
    /// Show pending delivery and active watch counts as JSON.
    Count {
        #[arg(long,default_value=DEFAULT_CONSUMER)]
        consumer: String,
    },
    /// Read local inbox counts and freshness as JSON without starting the service.
    Snapshot {
        #[arg(long)]
        consumer: String,
        /// Cursor from the previous snapshot; omit to establish a baseline without replay.
        #[arg(long, value_parser = clap::value_parser!(i64).range(0..))]
        after: Option<i64>,
    },
    /// Stream pending then live deliveries as JSON Lines. Exits when there's no active watch.
    Follow {
        #[arg(long,default_value=DEFAULT_CONSUMER)]
        consumer: String,
    },
    /// Show a delivery and, for a comment/review, fetch its current body.
    Show {
        id: i64,
        #[arg(long,default_value=DEFAULT_CONSUMER)]
        consumer: String,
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
        #[arg(long,default_value=DEFAULT_CONSUMER)]
        consumer: String,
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
        "#{} {} [{status}] until {}",
        w.id,
        w.target.url(),
        model::iso(w.expires_at)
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
    if let Some(error) = &w.last_error {
        s.push_str(&format!("; delayed: {}", safe(error)));
    }
    s
}

fn event_line(e: &Delivery) -> String {
    let hint = e.details["name"]
        .as_str()
        .or_else(|| e.details["verdict"].as_str())
        .or_else(|| e.details["path"].as_str())
        .or_else(|| e.details["author"].as_str());
    format!(
        "#{} {} — {}{}",
        e.id,
        e.target_url,
        e.kind.label(),
        hint.map(|s| format!(" ({})", safe(s))).unwrap_or_default()
    )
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
                consumer,
                ttl,
                until,
                merge_commit,
                events,
                json,
            } => {
                let selector = target.parse::<Selector>()?;
                model::consumer(&consumer)?;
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
                let request = if merge_commit || matches!(selector.selection, Selection::Commit(_))
                {
                    ensure!(
                        until.is_none_or(|rule| rule == Until::Expiry),
                        "commit watches only support --until expiry"
                    );
                    ensure!(
                        events.iter().all(|&group| group == Group::Ci),
                        "commit watches only support --events ci"
                    );
                    ensure!(
                        !consumer.starts_with("pi:") || matches!(events.as_slice(), [Group::Ci]),
                        "This Pi extension cannot display commit alerts. Update the Pi package first (manual registration for a compatible Pi inbox requires --events ci)."
                    );
                    Request::AddCommit {
                        target,
                        consumer,
                        ttl,
                        merge_commit,
                    }
                } else {
                    Request::Add {
                        target,
                        consumer,
                        ttl,
                        until: until.unwrap_or_default(),
                        groups: events,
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
                consumer,
                history,
                json,
            } => {
                model::consumer(&consumer)?;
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
                consumer,
                json,
            } => {
                model::consumer(&consumer)?;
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
                consumer,
                limit,
                history,
                json,
            } => {
                model::consumer(&consumer)?;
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
                let v = value.unwrap_or_else(|| json!([]));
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
            EventCommand::Count { consumer } => {
                model::consumer(&consumer)?;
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
            EventCommand::Snapshot { consumer, after } => {
                output(&service::inbox_snapshot(&p, &consumer, after).await?)?;
            }
            EventCommand::Follow { consumer } => {
                model::consumer(&consumer)?;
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
                consumer,
                id,
                metadata_only,
                json,
            } => {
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
                    if let Some(url) = entry.details["url"].as_str() {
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
                consumer,
                ids,
                json,
            } => {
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
        AlertsAction::Doctor { json }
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
