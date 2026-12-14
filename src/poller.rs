use crate::{
    github::{Base, CheckPage, ReactionSnapshot},
    model::*,
    service::App,
};
use anyhow::{Context, Result, anyhow};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

const ERROR_RETRY: i64 = 60;
const HEAVY_SWEEP: i64 = 180;
const MAX_PENDING_REACTIONS: usize = 64;

pub(crate) async fn run(app: Arc<App>) -> Result<()> {
    let mut pruned_at = 0;
    let mut wakes = app.changes.subscribe();
    loop {
        if app.paused()? {
            wakes.changed().await?;
            continue;
        }
        let at = now();
        if app.store()?.expire(at)? {
            app.changed();
        }
        if at - pruned_at >= 3600 {
            app.store()?.prune(at)?;
            pruned_at = at;
        }
        let mut jobs = app.store()?.jobs(at)?;
        let mut due: Vec<_> = jobs
            .iter()
            .filter(|j| j.live && j.poll.next_poll <= at)
            .cloned()
            .collect();
        due.sort_by_key(|j| (j.poll.next_poll, j.poll.timeline_checkpoint));
        if let Some(first) = due.first() {
            if first.target.commit_sha().is_some() {
                due.retain(|j| j.target.commit_sha().is_some());
                due.truncate(20);
                poll_commits(&app, due).await?;
            } else {
                if first.poll.timeline.is_some() {
                    due.truncate(1);
                } else {
                    let old = first.poll.timeline_checkpoint;
                    due.retain(|j| {
                        j.target.commit_sha().is_none()
                            && j.poll.timeline.is_none()
                            && (j.poll.timeline_checkpoint - old).abs() <= OVERLAP
                    });
                    due.truncate(20);
                }
                poll_base(&app, due).await?;
            }
            jobs = app.store()?.jobs(now())?;
        }
        let mut deep = jobs
            .iter()
            .filter_map(|j| {
                j.poll
                    .check_scan
                    .as_ref()
                    .filter(|s| s.due_at <= now())
                    .map(|s| (s.due_at, j))
            })
            .collect::<Vec<_>>();
        deep.sort_by_key(|(at, _)| *at);
        if let Some((_, first)) = deep.first() {
            let commits = first.target.commit_sha().is_some();
            deep.retain(|(_, job)| job.target.commit_sha().is_some() == commits);
            continue_checks(
                &app,
                deep.into_iter().take(4).map(|(_, j)| j.clone()).collect(),
            )
            .await?;
            jobs = app.store()?.jobs(now())?;
        }
        if let Some(job) = jobs
            .iter()
            .filter(|j| !j.poll.pending_reviews.is_empty() && j.poll.next_hydrate <= now())
            .min_by_key(|j| (!j.finalizing, j.poll.next_hydrate))
        {
            hydrate(&app, job.clone()).await?;
            jobs = app.store()?.jobs(now())?;
        }
        if let Some(job) = jobs
            .iter()
            .filter(|j| {
                !j.poll.pending_reaction_subjects.is_empty() && j.poll.next_hydrate <= now()
            })
            .min_by_key(|j| (!j.finalizing, j.poll.next_hydrate))
        {
            hydrate_reactions(&app, job.clone()).await?;
            jobs = app.store()?.jobs(now())?;
        }
        // Interleave detail sweeps so a busy conversation can't starve inline review coverage.
        let at = now();
        if let Some(job) = jobs
            .into_iter()
            .filter(|j| j.target.is_pull() && j.poll.next_sweep <= at)
            .min_by_key(|j| (!j.finalizing, j.poll.next_sweep))
        {
            sweep(&app, job).await?;
        }
        // Wake on a new registration/expiry or the next shared scheduling tick; no per-target timers.
        let _ = tokio::time::timeout(Duration::from_millis(650), wakes.changed()).await;
    }
}

async fn poll_base(app: &App, jobs: Vec<Job>) -> Result<()> {
    let result = {
        let mut github = app.github.lock().await;
        match app.authenticate(&mut github).await {
            Ok(()) => github.base(&jobs).await,
            Err(err) => Err(err),
        }
    };
    match result {
        Ok(bases) => {
            for (mut job, result) in jobs.into_iter().zip(bases) {
                match result {
                    Ok(base) => apply_base(app, &mut job, base)?,
                    Err(err) => base_failure(app, &mut job, &err)?,
                }
            }
        }
        Err(err) => {
            for mut job in jobs {
                base_failure(app, &mut job, &err)?;
            }
        }
    }
    Ok(())
}

async fn poll_commits(app: &App, jobs: Vec<Job>) -> Result<()> {
    let result = {
        let mut github = app.github.lock().await;
        match app.authenticate(&mut github).await {
            Ok(()) => github.commit_checks(&jobs, false).await,
            Err(err) => Err(err),
        }
    };
    let results = match result {
        Ok(results) => results,
        Err(err) => (0..jobs.len()).map(|_| Err(anyhow!("{err}"))).collect(),
    };
    let at = now();
    for (mut job, result) in jobs.into_iter().zip(results) {
        let sha = job.target.commit_sha().context("expected a commit job")?;
        if result.is_ok() {
            job.poll.last_ok = Some(at);
        }
        let facts = apply_first_check_page(
            &mut job.poll,
            CheckSubject::Commit(sha),
            result,
            job.registered_at,
            at,
        );
        if has_recent_new_fact(app, &job, &facts, at)? {
            job.poll.last_change = at;
        }
        job.poll.next_poll = if job.poll.ci_error.is_some() {
            at + ERROR_RETRY
        } else {
            next_slot(&job.poll, at)
        };
        app.save(&job, facts, None, false, at)?;
    }
    Ok(())
}

async fn continue_checks(app: &App, jobs: Vec<Job>) -> Result<()> {
    let result = {
        let mut github = app.github.lock().await;
        match app.authenticate(&mut github).await {
            Ok(()) if jobs[0].target.commit_sha().is_some() => {
                github.commit_checks(&jobs, true).await.map(|pages| {
                    pages
                        .into_iter()
                        .map(|page| page.and_then(|p| p.context("missing commit check page")))
                        .collect()
                })
            }
            Ok(()) => {
                let pages = jobs
                    .iter()
                    .filter_map(|job| job.poll.check_scan.as_ref())
                    .map(|scan| (scan.commit.as_str(), scan.cursor.as_str()))
                    .collect::<Vec<_>>();
                github.check_pages(&pages).await
            }
            Err(err) => Err(err),
        }
    };
    let results = match result {
        Ok(results) => results,
        Err(err) => (0..jobs.len()).map(|_| Err(anyhow!("{err}"))).collect(),
    };
    let at = now();
    for (mut job, result) in jobs.into_iter().zip(results) {
        let Some(mut scan) = job.poll.check_scan.take() else {
            continue;
        };
        let mut facts = Vec::new();
        match result {
            Ok(page)
                if page.commit == scan.commit
                    && page.signature == scan.signature
                    && page.next.as_deref() != Some(&scan.cursor) =>
            {
                let head = job.poll.head.clone().unwrap_or_default();
                let subject = job
                    .target
                    .commit_sha()
                    .map_or(CheckSubject::Head(&head), CheckSubject::Commit);
                scan.checks.extend(page.checks.iter().cloned());
                let complete = page.next.is_none()
                    && scan.checks.len() == scan.expected as usize
                    && scan
                        .checks
                        .iter()
                        .map(|c| &c.id)
                        .collect::<HashSet<_>>()
                        .len()
                        == scan.checks.len();
                let checks = if complete {
                    std::mem::take(&mut scan.checks)
                } else {
                    page.checks
                };
                facts = apply_checks(&mut job.poll, subject, checks, complete, job.registered_at);
                if complete {
                    job.poll.ci_next_full = at + HEAVY_SWEEP;
                    job.poll.ci_signature = Some(scan.signature);
                    job.poll.ci_error = None;
                } else if let Some(cursor) = page.next
                    && scan.checks.len() < scan.expected as usize
                {
                    scan.cursor = cursor;
                    scan.due_at = at;
                    job.poll.check_scan = Some(scan);
                } else {
                    restart_check_scan(&mut job.poll, at);
                }
            }
            Ok(_) => restart_check_scan(&mut job.poll, at),
            Err(error) => {
                job.poll.ci_error = Some(error.to_string());
                scan.due_at = at + ERROR_RETRY;
                job.poll.check_scan = Some(scan);
            }
        }
        if has_recent_new_fact(app, &job, &facts, at)? {
            job.poll.last_change = at;
        }
        app.save(&job, facts, None, false, at)?;
    }
    Ok(())
}

fn restart_check_scan(poll: &mut PollState, at: i64) {
    poll.ci_error =
        Some("check connection changed during pagination; retrying the snapshot".into());
    poll.ci_next_full = at;
    poll.next_poll = poll.next_poll.min(at + 5);
}

async fn hydrate(app: &App, mut job: Job) -> Result<()> {
    let ids = job
        .poll
        .pending_reviews
        .iter()
        .take(12)
        .cloned()
        .collect::<Vec<_>>();
    let result = {
        let mut github = app.github.lock().await;
        match app.authenticate(&mut github).await {
            Ok(()) => github.review_comments(&ids).await,
            Err(err) => Err(err),
        }
    };
    let at = now();
    let mut facts = Vec::new();
    match result {
        Ok(reviews) => {
            job.poll.hydrate_error = None;
            for (id, result) in ids.into_iter().zip(reviews) {
                match result {
                    Ok(comments) => {
                        job.poll.pending_reviews.remove(&id);
                        facts.extend(comments);
                    }
                    Err(error) => job.poll.hydrate_error = Some(error.to_string()),
                }
            }
        }
        Err(error) => job.poll.hydrate_error = Some(error.to_string()),
    }
    job.poll.next_hydrate = if job.poll.hydrate_error.is_some() {
        at + if job.finalizing { 15 } else { ERROR_RETRY }
    } else {
        at
    };
    app.save(&job, facts, None, false, at)
}

async fn hydrate_reactions(app: &App, mut job: Job) -> Result<()> {
    let batch = job
        .poll
        .pending_reaction_subjects
        .iter()
        .take(12)
        .map(|(id, subject)| (id.clone(), subject.clone()))
        .collect::<Vec<_>>();
    let result = {
        let mut github = app.github.lock().await;
        match app.authenticate(&mut github).await {
            Ok(()) => github.reactions(&batch, job.registered_at).await,
            Err(err) => Err(err),
        }
    };
    let at = now();
    let mut facts = Vec::new();
    match result {
        Ok(subjects) => {
            job.poll.hydrate_error = None;
            for ((id, _), result) in batch.into_iter().zip(subjects) {
                match result {
                    Ok(reactions) => {
                        job.poll.pending_reaction_subjects.remove(&id);
                        facts.extend(reactions);
                    }
                    Err(error) => job.poll.hydrate_error = Some(error.to_string()),
                }
            }
        }
        Err(error) => job.poll.hydrate_error = Some(error.to_string()),
    }
    if has_recent_new_fact(app, &job, &facts, at)? {
        job.poll.last_change = at;
    }
    job.poll.next_hydrate = if job.poll.hydrate_error.is_some() {
        at + if job.finalizing { 15 } else { ERROR_RETRY }
    } else {
        at
    };
    let finish_issue = job.finalizing
        && matches!(job.target.kind, TargetKind::Issue { .. })
        && job.poll.timeline.is_none()
        && job.poll.base_error.is_none()
        && job.poll.pending_reaction_subjects.is_empty();
    app.save(&job, facts, None, finish_issue, at)
}

fn apply_reaction_snapshots(
    poll: &mut PollState,
    snapshots: Vec<ReactionSnapshot>,
    registered_at: i64,
) {
    let mut seen = HashSet::with_capacity(snapshots.len());
    for snapshot in snapshots {
        seen.insert(snapshot.subject_id.clone());
        let increased = match poll.reaction_counts.get(&snapshot.subject_id) {
            Some(previous) => snapshot
                .counts
                .iter()
                .any(|(content, &count)| count > previous.get(content).copied().unwrap_or(0)),
            None => {
                snapshot.subject_kind == ReactionSubjectKind::Comment
                    && snapshot.created_at.is_some_and(|t| t >= registered_at)
                    && !snapshot.counts.is_empty()
            }
        };
        if increased
            && (poll
                .pending_reaction_subjects
                .contains_key(&snapshot.subject_id)
                || poll.pending_reaction_subjects.len() < MAX_PENDING_REACTIONS)
        {
            poll.pending_reaction_subjects.insert(
                snapshot.subject_id.clone(),
                ReactionSubject {
                    kind: snapshot.subject_kind,
                    url: snapshot.subject_url,
                },
            );
        }
        poll.reaction_counts
            .insert(snapshot.subject_id, snapshot.counts);
    }
    poll.reaction_counts
        .retain(|id, _| seen.contains(id) || poll.pending_reaction_subjects.contains_key(id));
}

fn has_recent_new_fact(app: &App, job: &Job, facts: &[Fact], at: i64) -> Result<bool> {
    let db = app.store()?;
    for fact in facts {
        if fact.source_at.is_none_or(|t| t >= at - 30) && !db.has_fact(&job.target.id, &fact.key)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn base_failure(app: &App, job: &mut Job, err: &anyhow::Error) -> Result<()> {
    let at = now();
    job.poll.next_poll = at + if job.finalizing { 15 } else { ERROR_RETRY };
    job.poll.base_error = Some(err.to_string());
    app.save(job, vec![], None, false, at)
}

fn apply_base(app: &App, job: &mut Job, base: Base) -> Result<()> {
    let at = now();
    let mut facts = base.facts;
    let load_reviews = {
        let db = app.store()?;
        base.reviews
            .into_iter()
            .filter(|id| {
                facts.iter().any(|f| {
                    f.kind == EventKind::ReviewSubmitted
                        && f.node_id.as_ref() == Some(id)
                        && f.source_at.is_some_and(|t| t >= job.registered_at)
                })
            })
            .filter_map(
                |id| match db.has_fact(&job.target.id, &format!("review:{id}")) {
                    Ok(false) => Some(Ok(id)),
                    Ok(true) => None,
                    Err(err) => Some(Err(err)),
                },
            )
            .collect::<Result<Vec<_>>>()?
    };
    let poll = &mut job.poll;
    poll.pending_reviews.extend(load_reviews);
    if let Some(snapshots) = base.reactions {
        apply_reaction_snapshots(poll, snapshots, job.registered_at);
    }
    let previous_head = poll.head.clone();
    let head_changed = previous_head != base.head;
    if head_changed {
        if let (Some(from), Some(to)) = (&previous_head, &base.head) {
            facts.push(Fact {
                key: format!("head:{from}:{to}:{at}"),
                kind: EventKind::HeadChanged,
                source_at: Some(at),
                node_id: None,
                details: json!({"previous_sha":from,"head_sha":to}),
            });
        }
        poll.checks.clear();
        poll.failures.clear();
        poll.ci_signature = None;
        poll.check_scan = None;
        poll.ci_passed_sha = None;
        poll.ci_passed_episode = 0;
        poll.ci_saw_non_green = false;
    }
    if job.target.is_pull() {
        if base.state != State::Open {
            // An observed closure ends the episode even if an expiry watch survives it.
            poll.conflict_active = false;
        } else if let Some(conflicting) = base.merge_conflict {
            if conflicting && !poll.conflict_active {
                poll.conflict_episode += 1;
                facts.push(Fact {
                    // The same head can enter a new episode when only the base moves.
                    key: format!(
                        "merge-conflict:{}:{}",
                        job.generation, poll.conflict_episode
                    ),
                    kind: EventKind::MergeConflictDetected,
                    source_at: None,
                    node_id: None,
                    details: json!({"head_sha":base.head}),
                });
            }
            poll.conflict_active = conflicting;
        }
    }
    if let (Some(t), state @ (State::Closed | State::Merged)) = (base.terminal_at, base.state)
        && !facts
            .iter()
            .any(|f| f.kind.terminal() == Some(state) && f.source_at == Some(t))
    {
        facts.push(Fact::lifecycle(
            if state == State::Merged {
                EventKind::Merged
            } else {
                EventKind::Closed
            },
            t,
        ));
    }
    if poll.timeline.is_none() && poll.base_error.is_none() {
        poll.pending_terminals.clear();
    }
    for fact in &facts {
        if let Some(pair) = fact.kind.terminal().zip(fact.source_at)
            && !poll.pending_terminals.contains(&pair)
        {
            poll.pending_terminals.push(pair);
        }
    }
    if base.timeline_error.is_some() {
        // Preserve the cursor/checkpoint and keep making independent CI observations.
    } else if let Some(cursor) = base.next {
        poll.timeline = Some(TimelineScan {
            since: base.since,
            started_at: base.started_at,
            cursor,
        });
    } else {
        poll.timeline = None;
        poll.timeline_checkpoint = poll.timeline_checkpoint.max(base.started_at);
    }
    facts.extend(apply_first_check_page(
        poll,
        CheckSubject::Head(base.head.as_deref().unwrap_or_default()),
        base.ci,
        job.registered_at,
        at,
    ));
    if head_changed || poll.state != Some(base.state) {
        poll.last_change = at;
    }
    poll.head = base.head;
    poll.state = Some(base.state);
    poll.base_error = base.timeline_error;
    if poll.base_error.is_none() {
        poll.last_ok = Some(at);
    }
    if has_recent_new_fact(app, job, &facts, at)? {
        job.poll.last_change = at;
    }
    job.poll.next_poll = if job.poll.base_error.is_some() {
        at + if job.finalizing { 15 } else { ERROR_RETRY }
    } else if job.poll.timeline.is_some() {
        at
    } else {
        next_slot(&job.poll, at)
    };
    app.save(
        job,
        facts,
        base.terminal_at.map(|t| (base.state, t)),
        job.finalizing
            && matches!(job.target.kind, TargetKind::Issue { .. })
            && job.poll.timeline.is_none()
            && job.poll.base_error.is_none()
            && job.poll.pending_reaction_subjects.is_empty(),
        at,
    )
}

fn next_slot(poll: &PollState, at: i64) -> i64 {
    // Round to shared five-second slots rather than making separate per-watch timers.
    ((at + poll.cadence(at) + 4) / 5) * 5
}

#[derive(Clone, Copy)]
enum CheckSubject<'a> {
    Head(&'a str),
    Commit(&'a str),
}

impl<'a> CheckSubject<'a> {
    fn field_and_sha(self) -> (&'static str, &'a str) {
        match self {
            Self::Head(sha) => ("head_sha", sha),
            Self::Commit(sha) => ("commit_sha", sha),
        }
    }

    fn sha(self) -> &'a str {
        self.field_and_sha().1
    }
}

fn apply_first_check_page(
    poll: &mut PollState,
    subject: CheckSubject<'_>,
    page: Result<Option<CheckPage>>,
    registered_at: i64,
    at: i64,
) -> Vec<Fact> {
    match page {
        Ok(Some(page)) => {
            let complete = page.next.is_none()
                && page.checks.len() == page.expected as usize
                && page
                    .checks
                    .iter()
                    .map(|c| &c.id)
                    .collect::<HashSet<_>>()
                    .len()
                    == page.checks.len();
            let facts = apply_checks(poll, subject, page.checks.clone(), complete, registered_at);
            if complete {
                poll.check_scan = None;
                poll.ci_next_full = at + HEAVY_SWEEP;
                poll.ci_signature = Some(page.signature);
                poll.ci_error = None;
            } else if page.expected > 10_000 {
                poll.check_scan = None;
                poll.ci_error =
                    Some("check connection exceeds the local 10,000-context limit".into());
            } else if let Some(cursor) = page.next {
                let superseded = poll.check_scan.as_ref().is_some_and(|old| {
                    old.signature != page.signature
                        || old.commit != page.commit
                        || at - old.started_at >= HEAVY_SWEEP
                });
                if superseded
                    || (poll.check_scan.is_none()
                        && (poll.ci_signature.as_ref() != Some(&page.signature)
                            || poll.ci_next_full <= at))
                {
                    poll.check_scan = Some(CheckScan {
                        commit: page.commit,
                        cursor,
                        checks: page.checks,
                        signature: page.signature,
                        expected: page.expected,
                        started_at: at,
                        due_at: at,
                    });
                }
            } else {
                poll.check_scan = None;
                poll.ci_error = Some("check connection is incomplete".into());
            }
            facts
        }
        Ok(None) => {
            poll.check_scan = None;
            poll.ci_error = None;
            if !subject.sha().is_empty() {
                poll.ci_saw_non_green = true;
                poll.ci_passed_sha = None;
            }
            Vec::new()
        }
        Err(err) => {
            poll.ci_error = Some(err.to_string());
            Vec::new()
        }
    }
}

fn apply_checks(
    poll: &mut PollState,
    subject: CheckSubject<'_>,
    checks: Vec<Check>,
    complete: bool,
    registered_at: i64,
) -> Vec<Fact> {
    let mut facts = Vec::new();
    let mut present = HashSet::new();
    let mut successes = HashMap::<String, Vec<Check>>::new();
    let mut failed = HashSet::new();
    let check_count = checks.len();
    let mut passed_count = 0usize;
    let mut has_pending = false;
    let mut has_failed = false;
    let mut completed_at: Option<i64> = None;
    for check in checks {
        present.insert(check.id.clone());
        if let Some(at) = check.at {
            completed_at = Some(completed_at.map_or(at, |prev| prev.max(at)));
        }
        if check.outcome == Outcome::Pending {
            has_pending = true;
        }
        if check.outcome == Outcome::Failed {
            has_failed = true;
            failed.insert(check.logical.clone());
            let changed = poll.checks.get(&check.id).is_none_or(|old| {
                old.outcome != Outcome::Failed || old.at != check.at || old.verdict != check.verdict
            });
            if changed && check.at.is_some() {
                facts.push(check_fact(&check, subject, EventKind::CheckFailed));
            }
            if poll
                .failures
                .get(&check.logical)
                .is_none_or(|old| old.at <= check.at)
            {
                poll.failures.insert(check.logical.clone(), check.clone());
            }
        }
        if check.outcome == Outcome::Passed {
            passed_count += 1;
            successes
                .entry(check.logical.clone())
                .or_default()
                .push(check.clone());
        }
        poll.checks.insert(check.id.clone(), check);
    }
    if has_pending || has_failed {
        poll.ci_saw_non_green = true;
        poll.ci_passed_sha = None;
    }
    if complete {
        poll.checks.retain(|id, _| present.contains(id));
        for (logical, checked) in successes {
            if checked.len() != 1 || failed.contains(&logical) {
                continue;
            }
            let check = &checked[0];
            if poll
                .failures
                .get(&logical)
                .is_some_and(|failure| failure.at <= check.at)
            {
                poll.failures.remove(&logical);
                facts.push(check_fact(check, subject, EventKind::CheckRecovered));
            }
        }
        let all_green = check_count > 0 && !has_pending && !has_failed && passed_count > 0;
        let (field, sha) = subject.field_and_sha();
        if !all_green {
            poll.ci_saw_non_green = true;
            poll.ci_passed_sha = None;
        } else if !sha.is_empty() && poll.ci_passed_sha.as_deref() != Some(sha) {
            let is_fresh =
                poll.ci_saw_non_green || completed_at.is_some_and(|t| t >= registered_at);
            poll.ci_passed_sha = Some(sha.to_owned());
            if is_fresh {
                poll.ci_passed_episode += 1;
                facts.push(Fact {
                    key: format!(
                        "ChecksPassed:{sha}:{}:{:?}",
                        poll.ci_passed_episode, completed_at
                    ),
                    kind: EventKind::ChecksPassed,
                    source_at: completed_at.filter(|&t| t >= registered_at),
                    node_id: None,
                    details: json!({
                        (field): sha,
                        "check_count": check_count,
                        "passed_count": passed_count,
                        "completed_at": completed_at,
                    }),
                });
            }
        }
    }
    facts
}

fn check_fact(c: &Check, subject: CheckSubject<'_>, kind: EventKind) -> Fact {
    let (field, sha) = subject.field_and_sha();
    Fact {
        key: format!("{kind:?}:{sha}:{}:{}:{:?}", c.id, c.verdict, c.at),
        kind,
        source_at: c.at,
        node_id: None,
        details: json!({(field):sha,"name":c.name,"conclusion":c.verdict,"url":c.url,"check_id":c.id}),
    }
}

async fn sweep(app: &App, mut job: Job) -> Result<()> {
    let at = now();
    let since = (job.poll.inline_checkpoint - OVERLAP).max(job.registered_at);
    let mut github = app.github.lock().await;
    let mut facts = Vec::new();
    let mut error = None;
    if let Err(err) = app.authenticate(&mut github).await {
        error = Some(err.to_string());
    } else {
        let inline = async {
            let candidates = github.inline_candidates(&job.target, since).await?;
            let ids = {
                let db = app.store()?;
                candidates
                    .into_iter()
                    .filter_map(
                        |id| match db.has_fact(&job.target.id, &format!("inline:{id}")) {
                            Ok(false) => Some(Ok(id)),
                            Ok(true) => None,
                            Err(err) => Some(Err(err)),
                        },
                    )
                    .collect::<Result<Vec<_>>>()?
            };
            github.inline_by_id(&ids).await
        }
        .await;
        match inline {
            Ok(inline) => facts.extend(inline),
            Err(err) => error = Some(format!("inline sweep: {err}")),
        }
        match github.review_audit(&job.target, since).await {
            Ok(reviews) => {
                let db = app.store()?;
                for fact in &reviews {
                    if !db.has_fact(&job.target.id, &fact.key)?
                        && let Some(id) = &fact.node_id
                    {
                        job.poll.pending_reviews.insert(id.clone());
                    }
                }
                facts.extend(reviews);
            }
            Err(err) => {
                error = Some(format!(
                    "{}review sweep: {err}",
                    error.map(|text| format!("{text}; ")).unwrap_or_default()
                ))
            }
        }
    }
    drop(github);
    if error.is_none() {
        job.poll.inline_checkpoint = at;
    }
    // Keep a draining consumer attached until any recovered review is hydrated.
    let complete = error.is_none()
        && job.poll.pending_reviews.is_empty()
        && job.poll.pending_reaction_subjects.is_empty()
        && job.poll.check_scan.is_none()
        && job.poll.timeline.is_none()
        && job.poll.base_error.is_none();
    job.poll.sweep_error = error;
    job.poll.next_sweep = at
        + if job.finalizing && !complete {
            15
        } else if job.poll.sweep_error.is_some() {
            ERROR_RETRY
        } else {
            SWEEP
        };
    app.save(&job, facts, None, complete, now())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(id: &str, name: &str, outcome: Outcome, at: i64) -> Check {
        Check {
            id: id.into(),
            logical: name.into(),
            name: name.into(),
            outcome,
            verdict: format!("{outcome:?}"),
            at: Some(at),
            url: None,
        }
    }

    #[test]
    fn detects_per_run_failure_and_does_not_infer_recovery_from_a_missing_page() {
        let mut state = PollState::default();
        let a = check("1", "a", Outcome::Failed, 100);
        let b = check("2", "b", Outcome::Failed, 110);
        assert_eq!(
            apply_checks(
                &mut state,
                CheckSubject::Head("sha"),
                vec![a.clone()],
                true,
                50
            )
            .len(),
            1
        );
        let events = apply_checks(
            &mut state,
            CheckSubject::Head("sha"),
            vec![a.clone(), b],
            true,
            50,
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].details["name"], "b");
        let success = check("3", "a", Outcome::Passed, 120);
        assert!(
            apply_checks(
                &mut state,
                CheckSubject::Head("sha"),
                vec![success.clone()],
                false,
                50
            )
            .is_empty()
        );
        let recovered = apply_checks(
            &mut state,
            CheckSubject::Head("sha"),
            vec![success],
            true,
            50,
        );
        assert_eq!(recovered.len(), 2);
        assert_eq!(recovered[0].kind, EventKind::CheckRecovered);
        assert_eq!(recovered[1].kind, EventKind::ChecksPassed);
    }

    #[test]
    fn checks_passed_emits_once_on_pending_to_green_and_skips_partial_pages() {
        let sha256 = "0123456789abcdef".repeat(4);
        let mut state = PollState::fresh(100);
        let pending = vec![
            check("1", "lint", Outcome::Passed, 105),
            check("2", "test", Outcome::Pending, 105),
        ];
        assert!(
            apply_checks(&mut state, CheckSubject::Head(&sha256), pending, true, 100).is_empty()
        );
        assert!(state.ci_saw_non_green);

        let green = vec![
            check("1", "lint", Outcome::Passed, 105),
            check("2", "test", Outcome::Passed, 115),
            check("3", "skipped", Outcome::Other, 110),
        ];
        assert!(
            apply_checks(
                &mut state,
                CheckSubject::Head(&sha256),
                green[..2].to_vec(),
                false,
                100
            )
            .is_empty(),
            "partial pages must not emit checks_passed"
        );

        let emitted = apply_checks(
            &mut state,
            CheckSubject::Head(&sha256),
            green.clone(),
            true,
            100,
        );
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, EventKind::ChecksPassed);
        assert_eq!(emitted[0].source_at, Some(115));
        assert_eq!(emitted[0].details["head_sha"], sha256);
        assert_eq!(emitted[0].details["check_count"], 3);
        assert_eq!(emitted[0].details["passed_count"], 2);
        assert_eq!(emitted[0].details["completed_at"], 115);

        assert!(
            apply_checks(&mut state, CheckSubject::Head(&sha256), green, true, 100).is_empty(),
            "steady-state green polls must not duplicate checks_passed"
        );
    }

    #[test]
    fn checks_passed_baseline_suppresses_historical_green_and_catches_fast_ci_or_reruns() {
        let sha = "a".repeat(40);
        let mut historical = PollState::fresh(200);
        let old_green = vec![check("1", "ci", Outcome::Passed, 150)];
        assert!(
            apply_checks(
                &mut historical,
                CheckSubject::Commit(&sha),
                old_green.clone(),
                true,
                200
            )
            .is_empty()
        );
        assert_eq!(historical.ci_passed_sha.as_deref(), Some(sha.as_str()));
        assert!(
            apply_checks(
                &mut historical,
                CheckSubject::Commit(&sha),
                old_green,
                true,
                200
            )
            .is_empty()
        );

        // Rerun transitions passed -> pending -> passed and emits once.
        assert!(
            apply_checks(
                &mut historical,
                CheckSubject::Commit(&sha),
                vec![check("2", "ci", Outcome::Pending, 250)],
                false,
                200
            )
            .is_empty()
        );
        let rerun = apply_checks(
            &mut historical,
            CheckSubject::Commit(&sha),
            vec![check("2", "ci", Outcome::Passed, 260)],
            true,
            200,
        );
        assert_eq!(rerun.len(), 1);
        assert_eq!(rerun[0].kind, EventKind::ChecksPassed);
        assert_eq!(rerun[0].details["commit_sha"], sha);
        assert_eq!(rerun[0].details["completed_at"], 260);

        // Fast CI finishing at or after registered_at emits on the first green poll.
        let mut fast = PollState::fresh(200);
        let fast_events = apply_checks(
            &mut fast,
            CheckSubject::Head(&sha),
            vec![check("1", "ci", Outcome::Passed, 200)],
            true,
            200,
        );
        assert_eq!(fast_events.len(), 1);
        assert_eq!(fast_events[0].kind, EventKind::ChecksPassed);

        // Empty rollup or Other-only checks never emit checks_passed, but arm subsequent green.
        let mut empty = PollState::fresh(300);
        assert!(
            apply_first_check_page(&mut empty, CheckSubject::Head(&sha), Ok(None), 300, 300)
                .is_empty()
        );
        assert!(empty.ci_saw_non_green);
        assert!(
            apply_checks(
                &mut empty,
                CheckSubject::Head(&sha),
                vec![check("1", "skip", Outcome::Other, 305)],
                true,
                300
            )
            .is_empty()
        );
        let after_empty = apply_checks(
            &mut empty,
            CheckSubject::Head(&sha),
            vec![check("2", "ci", Outcome::Passed, 310)],
            true,
            300,
        );
        assert_eq!(after_empty.len(), 1);
        assert_eq!(after_empty[0].kind, EventKind::ChecksPassed);
    }

    #[test]
    fn reaction_snapshots_baseline_without_hydration_and_queue_only_on_increase_or_new_comment() {
        let mut poll = PollState::fresh(1_000);
        let snap = |id: &str,
                    kind: ReactionSubjectKind,
                    created_at: Option<i64>,
                    pairs: &[(&str, u64)]| {
            ReactionSnapshot {
                subject_id: id.into(),
                subject_kind: kind,
                subject_url: format!("https://github.com/acme/demo/pull/1#{id}"),
                created_at,
                counts: pairs.iter().map(|(k, v)| ((*k).to_owned(), *v)).collect(),
            }
        };

        // First observation of PR and pre-existing comment records baseline without hydrating.
        apply_reaction_snapshots(
            &mut poll,
            vec![
                snap(
                    "pr-1",
                    ReactionSubjectKind::PullRequest,
                    None,
                    &[("THUMBS_UP", 2)],
                ),
                snap(
                    "c-old",
                    ReactionSubjectKind::Comment,
                    Some(900),
                    &[("EYES", 1)],
                ),
            ],
            1_000,
        );
        assert!(poll.pending_reaction_subjects.is_empty());

        // Steady-state poll with identical counts queues nothing.
        apply_reaction_snapshots(
            &mut poll,
            vec![
                snap(
                    "pr-1",
                    ReactionSubjectKind::PullRequest,
                    None,
                    &[("THUMBS_UP", 2)],
                ),
                snap(
                    "c-old",
                    ReactionSubjectKind::Comment,
                    Some(900),
                    &[("EYES", 1)],
                ),
            ],
            1_000,
        );
        assert!(poll.pending_reaction_subjects.is_empty());

        // Newly created comment (>= registered_at) with an immediate reaction hydrates on first sight,
        // and count increase on PR also queues hydration.
        apply_reaction_snapshots(
            &mut poll,
            vec![
                snap(
                    "pr-1",
                    ReactionSubjectKind::PullRequest,
                    None,
                    &[("THUMBS_UP", 3)],
                ),
                snap(
                    "c-old",
                    ReactionSubjectKind::Comment,
                    Some(900),
                    &[("EYES", 1)],
                ),
                snap(
                    "c-new",
                    ReactionSubjectKind::Comment,
                    Some(1_005),
                    &[("THUMBS_UP", 1)],
                ),
            ],
            1_000,
        );
        assert!(poll.pending_reaction_subjects.contains_key("pr-1"));
        assert!(poll.pending_reaction_subjects.contains_key("c-new"));
        assert!(!poll.pending_reaction_subjects.contains_key("c-old"));

        // Subjects that drop out of comments(last: 10) are pruned once not pending.
        poll.pending_reaction_subjects.clear();
        apply_reaction_snapshots(
            &mut poll,
            vec![snap(
                "pr-1",
                ReactionSubjectKind::PullRequest,
                None,
                &[("THUMBS_UP", 3)],
            )],
            1_000,
        );
        assert_eq!(
            poll.reaction_counts.keys().collect::<Vec<_>>(),
            vec!["pr-1"]
        );
    }
}
