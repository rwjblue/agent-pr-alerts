use crate::model::*;
use anyhow::{Context, Result, anyhow, bail, ensure};
use reqwest::{Client, RequestBuilder, StatusCode, header::HeaderMap};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    env,
    time::Duration,
};
use tokio::{process::Command, time::timeout};

const DEFAULT_BUDGET: u32 = 1500;
const MAX_BODY: usize = 12 * 1024 * 1024;
const CHECK_COUNTS: &str =
    "totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }";
const CHECK_FIELDS: &str = "__typename ... on CheckRun { id name status conclusion startedAt completedAt detailsUrl checkSuite { app { slug } } } ... on StatusContext { id context state createdAt targetUrl }";
const ISSUE_TIMELINE_FIELDS: &str = "pageInfo { hasNextPage endCursor } nodes {
    __typename ... on IssueComment { id createdAt url author { login } }
    ... on ClosedEvent { createdAt } ... on ReopenedEvent { createdAt }
}";
const TIMELINE_FIELDS: &str = "pageInfo { hasNextPage endCursor } nodes {
    __typename ... on IssueComment { id createdAt url author { login } }
    ... on PullRequestReview { id state submittedAt url author { login } comments { totalCount } }
    ... on ReviewDismissedEvent { id createdAt previousReviewState review { id } }
    ... on ReadyForReviewEvent { id createdAt url actor { login } }
    ... on ClosedEvent { createdAt } ... on MergedEvent { createdAt } ... on ReopenedEvent { createdAt }
}";
const INLINE_FIELDS: &str = "id path line originalLine url createdAt publishedAt author { login } replyTo { id } pullRequestReview { id state submittedAt }";

#[derive(Clone, Debug)]
pub struct CheckPage {
    pub commit: String,
    pub checks: Vec<Check>,
    pub next: Option<String>,
    pub signature: String,
    pub expected: u32,
}

#[derive(Clone, Debug)]
pub struct ReactionSnapshot {
    pub subject_id: String,
    pub subject_kind: ReactionSubjectKind,
    pub subject_url: String,
    pub created_at: Option<i64>,
    pub counts: BTreeMap<String, u64>,
}

pub struct Base {
    pub state: State,
    pub terminal_at: Option<i64>,
    pub head: Option<String>,
    // None is inconclusive or not applicable; it is not evidence of resolution.
    pub merge_conflict: Option<bool>,
    pub facts: Vec<Fact>,
    pub reviews: Vec<String>,
    pub reactions: Option<Vec<ReactionSnapshot>>,
    pub since: i64,
    pub started_at: i64,
    pub next: Option<String>,
    pub ci: Result<Option<CheckPage>>,
    pub timeline_error: Option<String>,
}

#[derive(Default)]
struct Meter {
    spent: VecDeque<(i64, u32)>,
    requests: u64,
    remaining: Option<u32>,
    reset: Option<i64>,
}

#[derive(Serialize)]
pub struct Rate {
    pub requests_since_start: u64,
    pub spent_last_hour: u32,
    pub local_cap_per_hour: u32,
    pub remaining_on_github: Option<u32>,
    pub resets_at: Option<i64>,
}

impl Meter {
    fn rate(&self, at: i64) -> Rate {
        Rate {
            requests_since_start: self.requests,
            spent_last_hour: self
                .spent
                .iter()
                .filter(|(t, _)| *t > at - 3600)
                .map(|(_, n)| *n)
                .sum(),
            local_cap_per_hour: DEFAULT_BUDGET,
            remaining_on_github: self.remaining,
            resets_at: self.reset,
        }
    }

    fn before(&mut self, at: i64) -> Result<()> {
        while self.spent.front().is_some_and(|(t, _)| *t <= at - 3600) {
            self.spent.pop_front();
        }
        ensure!(
            self.spent.iter().map(|(_, n)| *n).sum::<u32>() < DEFAULT_BUDGET,
            "local GitHub budget used up; waiting for the last-hour window"
        );
        if let (Some(n), Some(reset)) = (self.remaining, self.reset) {
            ensure!(
                n > 50 || reset <= at,
                "holding GitHub quota in reserve until {}",
                iso(reset)
            );
        }
        self.requests += 1;
        Ok(())
    }

    fn response(&mut self, headers: &HeaderMap, at: i64, cost: u32) {
        self.remaining =
            header_number(headers, "x-ratelimit-remaining").and_then(|n| n.try_into().ok());
        self.reset = header_number(headers, "x-ratelimit-reset");
        if cost != 0 {
            self.spent.push_back((at, cost));
        }
    }
}

fn header_number(headers: &HeaderMap, key: &str) -> Option<i64> {
    headers.get(key)?.to_str().ok()?.parse().ok()
}

#[derive(Clone)]
struct Cached {
    tag: String,
    value: Value,
    next: bool,
}

pub struct Github {
    client: Client,
    api: String,
    token: Option<String>,
    actor: Option<String>,
    graph: Meter,
    rest: Meter,
    pause_until: i64,
    strikes: u32,
    cached: HashMap<String, Cached>,
}

struct Reply {
    data: Value,
    errors: Vec<Value>,
}

impl Reply {
    fn maybe_deleted(&self, index: usize) -> Result<Option<Value>> {
        let path = [json!("nodes"), json!(index)];
        let nodes = array(&self.data, "nodes")?;
        let value = nodes
            .get(index)
            .context("GitHub returned a truncated node list")?;
        // A listing can race with deletion. Don't let an unresolvable node pin a sweep.
        if value.is_null()
            && !self.errors.iter().any(|err| {
                err["path"].as_array().is_some_and(|p| p.starts_with(&path))
                    && err["type"] != "NOT_FOUND"
            })
        {
            return Ok(None);
        }
        self.entry(&path, value).map(Some)
    }

    fn entry(&self, path: &[Value], value: &Value) -> Result<Value> {
        if let Some(error) = self
            .errors
            .iter()
            .find(|e| e["path"].as_array().is_none_or(|p| p.starts_with(path)))
        {
            bail!("GitHub GraphQL: {}", safe_error(&error["message"]));
        }
        ensure!(
            !value.is_null(),
            "GitHub object missing or no longer accessible"
        );
        Ok(value.clone())
    }
}

fn safe_error(v: &Value) -> String {
    v.as_str()
        .unwrap_or("request failed")
        .chars()
        .filter(|c| !c.is_control())
        .take(240)
        .collect()
}

impl Github {
    pub fn new() -> Result<Self> {
        let api = "https://api.github.com".to_string();
        // Debug/test-only transport for an inert loopback fixture. Never give it a real token.
        #[cfg(debug_assertions)]
        let api = if let Ok(url) = env::var("AGENT_PR_ALERTS_TEST_API") {
            let parsed = reqwest::Url::parse(&url)?;
            ensure!(
                parsed.scheme() == "http"
                    && parsed.host_str() == Some("127.0.0.1")
                    && parsed.port().is_some()
                    && parsed.path() == "/"
                    && parsed.username().is_empty()
                    && parsed.password().is_none()
                    && parsed.query().is_none()
                    && parsed.fragment().is_none(),
                "test API must be a loopback HTTP origin"
            );
            url.trim_end_matches('/').to_owned()
        } else {
            api
        };
        Ok(Self {
            client: Client::builder()
                .user_agent(concat!("agent-pr-alerts/", env!("CARGO_PKG_VERSION")))
                .timeout(Duration::from_secs(18))
                .connect_timeout(Duration::from_secs(6))
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            api,
            token: None,
            actor: None,
            graph: Meter::default(),
            rest: Meter::default(),
            pause_until: 0,
            strikes: 0,
            cached: HashMap::new(),
        })
    }

    pub fn rates(&self) -> Value {
        let at = now();
        json!({"graphql": self.graph.rate(at), "rest": self.rest.rate(at), "paused_until": (self.pause_until > at).then_some(self.pause_until)})
    }

    async fn token(&mut self) -> Result<&str> {
        if self.token.is_none() {
            let token = if self.api.starts_with("http://127.0.0.1:") {
                "fixture-token".into()
            } else if let Some(token) = ["AGENT_PR_ALERTS_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]
                .iter()
                .find_map(|name| env::var(name).ok().filter(|s| !s.trim().is_empty()))
            {
                token
            } else {
                let out = timeout(
                    Duration::from_secs(5),
                    Command::new("gh")
                        .args(["auth", "token", "--hostname", "github.com"])
                        .current_dir("/")
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                .context("gh auth token timed out")?
                .context("install and authenticate gh, or set AGENT_PR_ALERTS_TOKEN")?;
                ensure!(
                    out.status.success(),
                    "authenticate with gh auth login or set AGENT_PR_ALERTS_TOKEN"
                );
                String::from_utf8(out.stdout).context("gh auth token returned invalid text")?
            };
            let t = token.trim();
            ensure!(
                !t.is_empty() && t.bytes().all(|b| b.is_ascii_graphic()),
                "GitHub token has an invalid format"
            );
            self.token = Some(t.to_owned());
        }
        Ok(self.token.as_deref().unwrap())
    }

    fn rate_pause(&mut self, headers: &HeaderMap, at: i64) {
        self.strikes = (self.strikes + 1).min(6);
        let seconds = header_number(headers, "retry-after")
            .filter(|v| *v > 0)
            .unwrap_or(60 * (1_i64 << (self.strikes - 1)));
        let reset = if header_number(headers, "x-ratelimit-remaining") == Some(0) {
            header_number(headers, "x-ratelimit-reset").unwrap_or(0)
        } else {
            0
        };
        self.pause_until = at.saturating_add(seconds).max(reset) + (at % 7);
    }

    async fn send(
        &mut self,
        pg: bool,
        request: RequestBuilder,
    ) -> Result<(StatusCode, HeaderMap, Value)> {
        let at = now();
        ensure!(
            at >= self.pause_until,
            "GitHub requested a pause until {}",
            iso(self.pause_until)
        );
        let token = self.token().await?.to_owned();
        let meter = if pg { &mut self.graph } else { &mut self.rest };
        meter.before(at)?;
        let mut response = match request.bearer_auth(token).send().await {
            Ok(response) => response,
            Err(e) => {
                meter.spent.push_back((at, 1));
                return Err(e.without_url()).context("GitHub connection failed");
            }
        };
        let status = response.status();
        let headers = response.headers().clone();
        // Reserve one point even if decoding fails. A successful GraphQL reply adjusts this below.
        meter.response(&headers, at, u32::from(status != StatusCode::NOT_MODIFIED));
        let value = if status == StatusCode::NOT_MODIFIED {
            Value::Null
        } else {
            let mut bytes = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(reqwest::Error::without_url)?
            {
                ensure!(
                    bytes.len() + chunk.len() <= MAX_BODY,
                    "GitHub response exceeds local size limit"
                );
                bytes.extend_from_slice(&chunk);
            }
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        if pg
            && let Some(cost) = value["data"]["rateLimit"]["cost"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
            && let Some((_, spent)) = meter.spent.back_mut()
        {
            *spent = cost;
        }
        let limited = status == StatusCode::TOO_MANY_REQUESTS
            || (status == StatusCode::FORBIDDEN
                && (headers.contains_key("retry-after")
                    || header_number(&headers, "x-ratelimit-remaining") == Some(0)
                    || safe_error(&value["message"])
                        .to_ascii_lowercase()
                        .contains("secondary rate")))
            || value["errors"].as_array().is_some_and(|es| {
                es.iter().any(|e| {
                    e["type"] == "RATE_LIMITED"
                        || safe_error(&e["message"])
                            .to_ascii_lowercase()
                            .contains("secondary rate")
                })
            });
        if limited {
            self.rate_pause(&headers, at);
            bail!(
                "GitHub rate limited requests until {}",
                iso(self.pause_until)
            );
        }
        if status == StatusCode::UNAUTHORIZED {
            self.token = None;
            self.actor = None;
        }
        if status != StatusCode::NOT_MODIFIED {
            ensure!(
                status.is_success(),
                "GitHub HTTP {}: {}",
                status.as_u16(),
                safe_error(&value["message"])
            );
        }
        self.strikes = 0;
        Ok((status, headers, value))
    }

    async fn gql(&mut self, query: &str, vars: Value) -> Result<Reply> {
        let request = self
            .client
            .post(format!("{}/graphql", self.api))
            .json(&json!({"query":query,"variables":vars}));
        let (_, _, value) = self.send(true, request).await?;
        let errors = value["errors"].as_array().cloned().unwrap_or_default();
        let data = value["data"].clone();
        ensure!(
            !data.is_null(),
            "GitHub GraphQL: {}",
            errors
                .first()
                .map(|e| safe_error(&e["message"]))
                .unwrap_or_else(|| "response had no data".into())
        );
        if let Some(e) = errors.iter().find(|e| e["path"].is_null()) {
            bail!("GitHub GraphQL: {}", safe_error(&e["message"]));
        }
        Ok(Reply { data, errors })
    }

    pub async fn actor(&mut self) -> Result<String> {
        if let Some(actor) = &self.actor {
            return Ok(actor.clone());
        }
        let reply = self
            .gql(
                "query Identity { viewer { id } rateLimit { cost } }",
                json!({}),
            )
            .await?;
        let id = string(&reply.data["viewer"], "id")?;
        self.actor = Some(id.clone());
        Ok(id)
    }

    pub async fn resolve(&mut self, selector: &Selector, merge_commit: bool) -> Result<Target> {
        let (number, kind) = match &selector.selection {
            Selection::Commit(sha) => {
                ensure!(!merge_commit, "--merge-commit requires a pull request");
                return self
                    .resolve_commit(&selector.owner, &selector.repo, sha)
                    .await;
            }
            Selection::Numbered { number, kind } => (*number, *kind),
        };
        ensure!(
            !merge_commit || kind != Some(Resource::Issue),
            "--merge-commit requires a pull request"
        );
        let reply = self
            .gql(
                r#"query Resolve($owner:String!,$repo:String!,$number:Int!,$merge:Boolean!) {
            repository(owner:$owner,name:$repo) {
                issueOrPullRequest(number:$number) {
                    __typename
                    ... on Issue { id number repository { name owner { login } } }
                    ... on PullRequest {
                        id number repository { name owner { login } }
                        state @include(if:$merge)
                        baseRepository @include(if:$merge) { name owner { login } }
                        mergeCommit @include(if:$merge) { oid }
                    }
                }
            }
            rateLimit { cost }
        }"#,
                json!({"owner":selector.owner,"repo":selector.repo,"number":number,"merge":merge_commit}),
            )
            .await?;
        let node = reply.entry(
            &[json!("repository")],
            &reply.data["repository"]["issueOrPullRequest"],
        )?;
        let pull = node["__typename"] == "PullRequest";
        ensure!(
            pull || node["__typename"] == "Issue",
            "unsupported GitHub resource"
        );
        // GitHub sometimes redirects /issues/N to the same numbered pull request.
        ensure!(
            pull || kind != Some(Resource::Pull),
            "that number is an issue, not a pull request"
        );
        if merge_commit {
            ensure!(pull, "--merge-commit requires a pull request");
            ensure!(
                node["state"] == "MERGED",
                "this pull request hasn't merged; retry after it merges or watch the PR without --merge-commit"
            );
            let sha = string(&node["mergeCommit"], "oid")
                .context("GitHub has not exposed this PR's landing commit; try again or supply the exact commit URL")?
                .parse()?;
            let base = &node["baseRepository"];
            let owner =
                string(&base["owner"], "login").context("PR base repository unavailable")?;
            let repo = string(base, "name").context("PR base repository unavailable")?;
            validate_repository(&owner, &repo)?;
            return self.resolve_commit(&owner, &repo, &sha).await;
        }
        let canonical_repo = &node["repository"];
        let owner = string(&canonical_repo["owner"], "login")?;
        let repo = string(canonical_repo, "name")?;
        validate_repository(&owner, &repo)?;
        let number = node["number"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| (1..=i32::MAX as u32).contains(n))
            .context("GitHub returned no valid target number")?;
        Ok(Target {
            id: string(&node, "id")?,
            owner,
            repo,
            kind: if pull {
                TargetKind::Pull { number }
            } else {
                TargetKind::Issue { number }
            },
        })
    }

    async fn resolve_commit(&mut self, owner: &str, repo: &str, sha: &CommitSha) -> Result<Target> {
        let reply = self
            .gql(
                r#"query ResolveCommit($owner:String!,$repo:String!,$sha:GitObjectID!) {
                repository(owner:$owner,name:$repo) {
                    id name owner { login }
                    object(oid:$sha) { ... on Commit { oid } }
                }
                rateLimit { cost }
            }"#,
                json!({"owner":owner,"repo":repo,"sha":sha}),
            )
            .await?;
        let repository = reply.entry(&[json!("repository")], &reply.data["repository"])?;
        ensure!(
            repository["object"]["oid"].as_str() == Some(sha.as_str()),
            "commit not found or inaccessible in {owner}/{repo}; check the repository and exact SHA"
        );
        let repository_id = string(&repository, "id")?;
        let owner = string(&repository["owner"], "login")?;
        let repo = string(&repository, "name")?;
        validate_repository(&owner, &repo)?;
        Ok(Target {
            id: format!("commit:{repository_id}:{}", sha.as_str()),
            owner,
            repo,
            kind: TargetKind::Commit {
                sha: sha.clone(),
                repository_id,
            },
        })
    }

    /// Resolve each rollup under its repository, including continuation pages. The
    /// same SHA may be present in more than one repo (e.g. a fork and its upstream).
    pub async fn commit_checks(
        &mut self,
        jobs: &[Job],
        continuing: bool,
    ) -> Result<Vec<Result<Option<CheckPage>>>> {
        ensure!(
            !jobs.is_empty() && jobs.len() <= if continuing { 4 } else { 20 },
            "invalid commit batch size"
        );
        let mut decl = vec!["$size:Int!".to_owned()];
        let mut query = String::new();
        let mut vars = Map::new();
        vars.insert("size".into(), json!(if continuing { 100 } else { 25 }));
        for (i, job) in jobs.iter().enumerate() {
            let TargetKind::Commit { sha, repository_id } = &job.target.kind else {
                bail!("commit batch contains a numbered target");
            };
            decl.push(format!("$r{i}:ID!,$s{i}:GitObjectID!,$c{i}:String"));
            vars.insert(format!("r{i}"), json!(repository_id));
            vars.insert(format!("s{i}"), json!(sha));
            vars.insert(
                format!("c{i}"),
                json!(if continuing {
                    Some(
                        &job.poll
                            .check_scan
                            .as_ref()
                            .context("missing commit check cursor")?
                            .cursor,
                    )
                } else {
                    None
                }),
            );
            query.push_str(&format!(
                r#"
                a{i}: node(id:$r{i}) {{ ... on Repository {{
                    id object(oid:$s{i}) {{ ... on Commit {{
                        id oid statusCheckRollup {{
                            contexts(first:$size,after:$c{i}) {{
                                {CHECK_COUNTS}
                                pageInfo {{ hasNextPage endCursor }}
                                nodes {{ {CHECK_FIELDS} }}
                            }}
                        }}
                    }} }}
                }} }}
            "#
            ));
        }
        let reply = self
            .gql(
                &format!(
                    "query CommitChecks({}) {{ {query} rateLimit {{ cost }} }}",
                    decl.join(",")
                ),
                Value::Object(vars),
            )
            .await?;
        Ok(jobs
            .iter()
            .enumerate()
            .map(|(i, job)| {
                let key = format!("a{i}");
                let repo = reply.entry(&[json!(key)], &reply.data[&key])?;
                let TargetKind::Commit { sha, repository_id } = &job.target.kind else {
                    bail!("expected a commit target");
                };
                ensure!(
                    repo["id"].as_str() == Some(repository_id),
                    "GitHub returned the wrong commit repository"
                );
                let commit = &repo["object"];
                ensure!(
                    commit["oid"].as_str() == Some(sha.as_str()),
                    "GitHub commit missing, inaccessible or not the watched SHA"
                );
                let id = string(commit, "id")?;
                let rollup = commit
                    .get("statusCheckRollup")
                    .context("GitHub response is missing the commit rollup field")?;
                if rollup.is_null() {
                    ensure!(!continuing, "commit rollup unavailable during pagination");
                    return Ok(None);
                }
                Ok(Some(parse_checks(&id, &rollup["contexts"])?))
            })
            .collect())
    }

    pub async fn base(&mut self, jobs: &[Job]) -> Result<Vec<Result<Base>>> {
        ensure!(
            !jobs.is_empty() && jobs.len() <= 20,
            "invalid GitHub batch size"
        );
        let at = now();
        let active = jobs[0].poll.timeline.as_ref();
        ensure!(
            active.is_none() || jobs.len() == 1,
            "paged timeline requires its own cursor"
        );
        let since = active.map(|c| c.since).unwrap_or_else(|| {
            jobs.iter()
                .map(|j| j.poll.timeline_checkpoint)
                .min()
                .unwrap_or(at)
                - OVERLAP
        });
        let since = since.max(0);
        let started = active.map(|c| c.started_at).unwrap_or(at);
        let query = r#"query Poll($ids:[ID!]!,$since:DateTime!,$after:String) {
            nodes(ids:$ids) {
                __typename id
                ... on Issue {
                    state closedAt
                    reactionGroups { content reactors { totalCount } }
                    comments(last:10) { nodes { id url createdAt reactionGroups { content reactors { totalCount } } } }
                    timelineItems(since:$since,after:$after,first:20,itemTypes:[ISSUE_COMMENT,CLOSED_EVENT,REOPENED_EVENT]) { ISSUE_FIELDS }
                }
                ... on PullRequest {
                    state closedAt mergedAt headRefOid mergeable
                    reactionGroups { content reactors { totalCount } }
                    comments(last:10) { nodes { id url createdAt reactionGroups { content reactors { totalCount } } } }
                    commits(last:1) { nodes { commit { id oid statusCheckRollup {
                        contexts(first:25) { CHECK_COUNTS pageInfo { hasNextPage endCursor } nodes { CHECK_FIELDS } }
                    } } } }
                    timelineItems(since:$since,after:$after,first:20,itemTypes:[ISSUE_COMMENT,PULL_REQUEST_REVIEW,REVIEW_DISMISSED_EVENT,READY_FOR_REVIEW_EVENT,CLOSED_EVENT,REOPENED_EVENT,MERGED_EVENT]) { TIMELINE_FIELDS }
                }
            }
            rateLimit { cost }
        }"#.replace("ISSUE_FIELDS", ISSUE_TIMELINE_FIELDS)
        .replace("TIMELINE_FIELDS", TIMELINE_FIELDS).replace("CHECK_COUNTS",CHECK_COUNTS).replace("CHECK_FIELDS", CHECK_FIELDS);
        let reply=self.gql(&query,json!({"ids":jobs.iter().map(|j|&j.target.id).collect::<Vec<_>>(),"since":iso(since),"after":active.map(|c|&c.cursor)})).await?;
        Ok(jobs
            .iter()
            .enumerate()
            .map(|(i, job)| {
                let node = &reply.data["nodes"][i];
                ensure!(
                    !node.is_null(),
                    "GitHub object missing or no longer accessible"
                );
                ensure!(
                    node["id"].as_str() == Some(&job.target.id),
                    "GitHub returned the wrong target"
                );
                let path = [json!("nodes"), json!(i)];
                let mut timeline_error = None;
                let mut ci_error = None;
                let mut mergeability_failed = false;
                let mut reactions_failed = false;
                for err in reply
                    .errors
                    .iter()
                    .filter(|e| e["path"].as_array().is_some_and(|p| p.starts_with(&path)))
                {
                    let message = safe_error(&err["message"]);
                    match err["path"][2].as_str() {
                        Some("commits") => ci_error = Some(message),
                        Some("timelineItems") => timeline_error = Some(message),
                        Some("mergeable") => mergeability_failed = true,
                        Some("reactionGroups") | Some("comments") => reactions_failed = true,
                        _ => bail!("GitHub GraphQL: {message}"),
                    }
                }
                let mut base = parse_base(
                    node,
                    &job.target,
                    since,
                    started,
                    timeline_error,
                    reactions_failed,
                )?;
                if let Some(err) = ci_error {
                    base.ci = Err(anyhow!("check list incomplete: {err}"));
                }
                if mergeability_failed {
                    base.merge_conflict = None;
                }
                Ok(base)
            })
            .collect())
    }

    pub async fn check_pages(&mut self, pages: &[(&str, &str)]) -> Result<Vec<Result<CheckPage>>> {
        ensure!(
            !pages.is_empty() && pages.len() <= 4,
            "invalid check page batch size"
        );
        let mut decl = Vec::new();
        let mut selections = String::new();
        let mut vars = Map::new();
        for (i, (id, cursor)) in pages.iter().enumerate() {
            decl.push(format!("$i{i}:ID!,$c{i}:String!"));
            vars.insert(format!("i{i}"), json!(id));
            vars.insert(format!("c{i}"), json!(cursor));
            selections.push_str(&format!("a{i}: node(id:$i{i})"));
            selections.push_str(&"{ ... on Commit { id statusCheckRollup { contexts(first:100,after:CURSOR) { CHECK_COUNTS pageInfo { hasNextPage endCursor } nodes { CHECK_FIELDS } } } } }".replace("CURSOR",&format!("$c{i}")).replace("CHECK_COUNTS",CHECK_COUNTS).replace("CHECK_FIELDS",CHECK_FIELDS));
        }
        let reply = self
            .gql(
                &format!(
                    "query CheckPages({}){{{selections} rateLimit{{cost}}}}",
                    decl.join(",")
                ),
                Value::Object(vars),
            )
            .await?;
        Ok(pages
            .iter()
            .enumerate()
            .map(|(i, (id, _))| {
                let key = format!("a{i}");
                let node = reply.entry(&[json!(key)], &reply.data[&key])?;
                ensure!(
                    node["id"].as_str() == Some(id),
                    "GitHub returned wrong commit page"
                );
                parse_checks(id, &node["statusCheckRollup"]["contexts"])
            })
            .collect())
    }

    pub async fn reactions(
        &mut self,
        subjects: &[(String, ReactionSubject)],
        registered_at: i64,
    ) -> Result<Vec<Result<Vec<Fact>>>> {
        let query = r#"query Reactions($ids:[ID!]!) {
            nodes(ids:$ids) {
                __typename id
                ... on Reactable {
                    reactions(last:20) {
                        nodes { id content createdAt user { login } }
                    }
                }
            }
            rateLimit { cost }
        }"#;
        let mut results = Vec::new();
        for chunk in subjects.chunks(12) {
            let ids: Vec<&str> = chunk.iter().map(|(id, _)| id.as_str()).collect();
            let reply = self.gql(query, json!({"ids": ids})).await?;
            for (i, (id, subject)) in chunk.iter().enumerate() {
                results.push(parse_hydrated_reactions(
                    &reply,
                    i,
                    id,
                    subject,
                    registered_at,
                ));
            }
        }
        Ok(results)
    }

    pub async fn review_comments(&mut self, ids: &[String]) -> Result<Vec<Result<Vec<Fact>>>> {
        let query = "query Inline($ids:[ID!]!) { nodes(ids:$ids) { ... on PullRequestReview { id comments(first:30) { pageInfo { hasNextPage endCursor } nodes { INLINE_FIELDS } } } } rateLimit { cost } }"
            .replace("INLINE_FIELDS", INLINE_FIELDS);
        let mut results = Vec::new();
        for chunk in ids.chunks(12) {
            let reply = self.gql(&query, json!({"ids":chunk})).await?;
            for (i, id) in chunk.iter().enumerate() {
                results.push(self.review_pages(&reply, i, id).await);
            }
        }
        Ok(results)
    }

    async fn review_pages(&mut self, reply: &Reply, i: usize, id: &str) -> Result<Vec<Fact>> {
        let Some(node) = reply.maybe_deleted(i)? else {
            return Ok(Vec::new());
        };
        ensure!(
            node["id"].as_str() == Some(id),
            "GitHub returned wrong review"
        );
        let mut connection = node["comments"].clone();
        let mut facts = Vec::new();
        for page_no in 0..=10 {
            for comment in array(&connection, "nodes")? {
                if let Some(fact) = inline(comment)? {
                    facts.push(fact);
                }
            }
            let Some(cursor) = next(&connection)? else {
                return Ok(facts);
            };
            ensure!(page_no < 10, "review exceeded the inline pagination limit");
            let query = "query InlinePage($id:ID!,$after:String!) { node(id:$id) { ... on PullRequestReview { comments(first:100,after:$after) { pageInfo { hasNextPage endCursor } nodes { INLINE_FIELDS } } } } rateLimit { cost } }"
                .replace("INLINE_FIELDS", INLINE_FIELDS);
            let page = self.gql(&query, json!({"id":id,"after":cursor})).await?;
            connection = page.entry(&[json!("node")], &page.data["node"]["comments"])?;
        }
        unreachable!("last allowed page either returns or reports incomplete coverage")
    }

    pub async fn inline_candidates(&mut self, target: &Target, since: i64) -> Result<Vec<String>> {
        let path = format!(
            "/repos/{}/{}/pulls/{}/comments?per_page=100&sort=updated&direction=asc&since={}",
            target.owner,
            target.repo,
            pull_number(target)?,
            iso(since.max(0))
        );
        let values = self.rest_pages(&path).await?;
        values.iter().map(|v| string(v, "node_id")).collect()
    }

    pub async fn inline_by_id(&mut self, ids: &[String]) -> Result<Vec<Fact>> {
        let mut facts = Vec::new();
        let query="query InlineById($ids:[ID!]!) { nodes(ids:$ids) { ... on PullRequestReviewComment { INLINE_FIELDS } } rateLimit { cost } }".replace("INLINE_FIELDS",INLINE_FIELDS);
        for chunk in ids.chunks(30) {
            let reply = self.gql(&query, json!({"ids":chunk})).await?;
            for (i, id) in chunk.iter().enumerate() {
                let Some(node) = reply.maybe_deleted(i)? else {
                    continue;
                };
                ensure!(
                    node["id"].as_str() == Some(id),
                    "GitHub returned wrong comment"
                );
                if let Some(f) = inline(&node)? {
                    facts.push(f);
                }
            }
        }
        Ok(facts)
    }

    pub async fn review_audit(&mut self, target: &Target, since: i64) -> Result<Vec<Fact>> {
        let path = format!(
            "/repos/{}/{}/pulls/{}/reviews?per_page=100",
            target.owner,
            target.repo,
            pull_number(target)?
        );
        Ok(self
            .rest_pages(&path)
            .await?
            .into_iter()
            .filter_map(|v| {
                let at = time(&v["submitted_at"])?;
                let state = v["state"].as_str()?;
                if state == "PENDING" || at < since {
                    return None;
                }
                let id = v["node_id"].as_str()?.to_owned();
                Some(review_fact(
                    id,
                    at,
                    state,
                    &v["html_url"],
                    &v["user"]["login"],
                ))
            })
            .collect())
    }

    async fn rest_pages(&mut self, path: &str) -> Result<Vec<Value>> {
        let mut all = Vec::new();
        for page in 1..=20 {
            let url = format!("{}{path}&page={page}", self.api);
            let mut request = self
                .client
                .get(&url)
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2026-03-10")
                .header("X-Github-Next-Global-ID", "1");
            if let Some(cache) = self.cached.get(&url) {
                request = request.header("If-None-Match", &cache.tag);
            }
            let (status, headers, value) = self.send(false, request).await?;
            let (value, more) = if status == StatusCode::NOT_MODIFIED {
                let cached = self.cached.get(&url).context("304 with no cached page")?;
                (cached.value.clone(), cached.next)
            } else {
                let more = headers
                    .get("link")
                    .and_then(|h| h.to_str().ok())
                    .is_some_and(|h| h.contains("rel=\"next\""));
                if let Some(tag) = headers.get("etag").and_then(|h| h.to_str().ok())
                    && value.is_array()
                {
                    if self.cached.len() >= 256 {
                        self.cached.clear();
                    }
                    self.cached.insert(
                        url,
                        Cached {
                            tag: tag.into(),
                            value: value.clone(),
                            next: more,
                        },
                    );
                }
                (value, more)
            };
            all.extend(
                value
                    .as_array()
                    .context("GitHub REST list response had no array")?
                    .iter()
                    .cloned(),
            );
            if !more {
                return Ok(all);
            }
        }
        bail!("GitHub list exceeded 20 pages; sweep checkpoint retained")
    }

    pub async fn body(&mut self, id: &str) -> Result<String> {
        let reply=self.gql("query Detail($id:ID!){node(id:$id){... on IssueComment{body} ... on PullRequestReview{body} ... on PullRequestReviewComment{body}}rateLimit{cost}}",json!({"id":id})).await?;
        let node = reply.entry(&[json!("node")], &reply.data["node"])?;
        Ok(string(&node, "body")?.chars().take(24_000).collect())
    }
}

fn string(object: &Value, key: &str) -> Result<String> {
    object[key]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| anyhow!("GitHub response is missing {key}"))
}
fn pull_number(target: &Target) -> Result<u32> {
    match target.kind {
        TargetKind::Pull { number } => Ok(number),
        _ => bail!("pull request sweep requires a pull request"),
    }
}

fn array<'a>(object: &'a Value, key: &str) -> Result<&'a Vec<Value>> {
    object[key]
        .as_array()
        .ok_or_else(|| anyhow!("GitHub response is missing {key}"))
}
fn next(connection: &Value) -> Result<Option<String>> {
    let more = connection["pageInfo"]["hasNextPage"]
        .as_bool()
        .context("GitHub response is missing page info")?;
    more.then(|| string(&connection["pageInfo"], "endCursor"))
        .transpose()
}

fn review_fact(id: String, at: i64, state: &str, url: &Value, author: &Value) -> Fact {
    Fact {
        key: format!("review:{id}"),
        kind: EventKind::ReviewSubmitted,
        source_at: Some(at),
        node_id: Some(id.clone()),
        details: json!({"review_id":id,"verdict":state,"url":url,"author":author}),
    }
}

fn inline(v: &Value) -> Result<Option<Fact>> {
    let review = &v["pullRequestReview"];
    if review["state"] == "PENDING" {
        return Ok(None);
    }
    let Some(at) = time(&v["publishedAt"])
        .or_else(|| time(&v["createdAt"]).filter(|_| time(&review["submittedAt"]).is_some()))
        .map(|t| t.max(time(&review["submittedAt"]).unwrap_or(t)))
    else {
        return Ok(None);
    };
    let id = string(v, "id")?;
    Ok(Some(Fact {
        key: format!("inline:{id}"),
        kind: EventKind::ReviewCommentCreated,
        source_at: Some(at),
        node_id: Some(id.clone()),
        details: json!({"comment_id":id,"review_id":review["id"],"parent_comment_id":v["replyTo"]["id"],"path":v["path"],"line":v["line"],"original_line":v["originalLine"],"url":v["url"],"author":v["author"]["login"]}),
    }))
}

fn parse_reaction_groups(value: &Value) -> Option<BTreeMap<String, u64>> {
    let groups = value.as_array()?;
    let mut counts = BTreeMap::new();
    for group in groups {
        let Some(content) = group["content"].as_str() else {
            continue;
        };
        let count = group["reactors"]["totalCount"].as_u64().unwrap_or(0);
        if count > 0 {
            counts.insert(content.to_owned(), count);
        }
    }
    Some(counts)
}

fn parse_reaction_snapshots(node: &Value, target: &Target) -> Option<Vec<ReactionSnapshot>> {
    let subject_kind = match target.kind {
        TargetKind::Pull { .. } => ReactionSubjectKind::PullRequest,
        TargetKind::Issue { .. } => ReactionSubjectKind::Issue,
        TargetKind::Commit { .. } => return None,
    };
    let root_counts = parse_reaction_groups(&node["reactionGroups"])?;
    let mut snapshots = vec![ReactionSnapshot {
        subject_id: target.id.clone(),
        subject_kind,
        subject_url: target.url(),
        created_at: None,
        counts: root_counts,
    }];
    if let Some(comments) = node["comments"]["nodes"].as_array() {
        for comment in comments {
            if comment.is_null() {
                continue;
            }
            let (Some(id), Some(url), Some(counts)) = (
                comment["id"].as_str(),
                comment["url"].as_str(),
                parse_reaction_groups(&comment["reactionGroups"]),
            ) else {
                continue;
            };
            snapshots.push(ReactionSnapshot {
                subject_id: id.to_owned(),
                subject_kind: ReactionSubjectKind::Comment,
                subject_url: url.to_owned(),
                created_at: time(&comment["createdAt"]),
                counts,
            });
        }
    }
    Some(snapshots)
}

fn parse_hydrated_reactions(
    reply: &Reply,
    i: usize,
    subject_id: &str,
    subject: &ReactionSubject,
    registered_at: i64,
) -> Result<Vec<Fact>> {
    let Some(node) = reply.maybe_deleted(i)? else {
        return Ok(Vec::new());
    };
    ensure!(
        node["id"].as_str() == Some(subject_id),
        "GitHub returned wrong reaction subject"
    );
    let mut facts = Vec::new();
    for entry in array(&node["reactions"], "nodes")? {
        if entry.is_null() {
            continue;
        }
        let id = string(entry, "id")?;
        let content = string(entry, "content")?;
        let created_at = time(&entry["createdAt"]).context("reaction has no creation time")?;
        if created_at < registered_at {
            continue;
        }
        facts.push(Fact {
            key: format!("reaction:{id}"),
            kind: EventKind::ReactionAdded,
            source_at: Some(created_at),
            node_id: None,
            details: json!({
                "subject_kind": subject.kind,
                "subject_id": subject_id,
                "subject_url": subject.url,
                "content": content,
                "author": entry["user"]["login"],
            }),
        });
    }
    Ok(facts)
}

fn parse_base(
    node: &Value,
    target: &Target,
    since: i64,
    started_at: i64,
    timeline_error: Option<String>,
    reactions_failed: bool,
) -> Result<Base> {
    let state = match node["state"].as_str() {
        Some("OPEN") => State::Open,
        Some("MERGED") => State::Merged,
        Some("CLOSED") => State::Closed,
        _ => bail!("GitHub returned an unknown target state"),
    };
    let head = node["headRefOid"].as_str().map(str::to_owned);
    let merge_conflict = match node["mergeable"].as_str() {
        Some("CONFLICTING") => Some(true),
        Some("MERGEABLE") => Some(false),
        _ => None,
    };
    let terminal_at = time(
        &node[if state == State::Merged {
            "mergedAt"
        } else {
            "closedAt"
        }],
    );
    let (timeline, timeline_error) = match timeline_error.map_or_else(
        || parse_timeline(&node["timelineItems"], state, terminal_at),
        |err| Err(anyhow!(err)),
    ) {
        Ok(timeline) => (timeline, None),
        Err(err) => (TimelinePage::default(), Some(err.to_string())),
    };
    let reactions = if reactions_failed {
        None
    } else {
        parse_reaction_snapshots(node, target)
    };
    let ci = (|| {
        let Some(head) = &head else { return Ok(None) };
        let commit = &node["commits"]["nodes"][0]["commit"];
        ensure!(
            commit["oid"].as_str() == Some(head),
            "latest returned commit doesn't match the PR head"
        );
        let rollup = &commit["statusCheckRollup"];
        if rollup.is_null() {
            return Ok(None);
        }
        Ok(Some(parse_checks(
            &string(commit, "id")?,
            &rollup["contexts"],
        )?))
    })();
    Ok(Base {
        state,
        terminal_at,
        head,
        merge_conflict,
        facts: timeline.facts,
        reviews: timeline.reviews,
        reactions,
        since,
        started_at,
        next: timeline.next,
        ci,
        timeline_error,
    })
}

#[derive(Default)]
struct TimelinePage {
    facts: Vec<Fact>,
    reviews: Vec<String>,
    next: Option<String>,
}

fn parse_timeline(
    timeline: &Value,
    state: State,
    terminal_at: Option<i64>,
) -> Result<TimelinePage> {
    let mut page = TimelinePage {
        next: next(timeline)?,
        ..TimelinePage::default()
    };
    for entry in array(timeline, "nodes")? {
        let typ = string(entry, "__typename")?;
        let at = time(&entry["createdAt"]);
        match typ.as_str() {
            "IssueComment" => {
                let id = string(entry,"id")?;
                page.facts.push(Fact { key: format!("comment:{id}"), kind: EventKind::CommentCreated,
                    source_at: Some(at.context("conversation comment has no creation time")?), node_id: Some(id.clone()),
                    details: json!({"comment_id":id,"url":entry["url"],"author":entry["author"]["login"]}) });
            }
            "PullRequestReview" if entry["state"] != "PENDING" => {
                if let Some(at) = time(&entry["submittedAt"]) {
                    let id = string(entry,"id")?;
                    if entry["comments"]["totalCount"].as_u64().unwrap_or(0)>0 { page.reviews.push(id.clone()); }
                    page.facts.push(review_fact(id,at,&string(entry,"state")?,&entry["url"],&entry["author"]["login"]));
                }
            }
            "ReviewDismissedEvent" => page.facts.push(Fact { key: format!("dismissed:{}",string(entry,"id")?),
                kind: EventKind::ReviewDismissed, source_at: Some(at.context("dismissal has no creation time")?), node_id: None,
                details: json!({"review_id":entry["review"]["id"],"previous_verdict":entry["previousReviewState"]}) }),
            "ReadyForReviewEvent" => page.facts.push(Fact {
                key: format!("ready:{}", string(entry, "id")?),
                kind: EventKind::ReadyForReview,
                source_at: Some(at.context("ready-for-review event has no creation time")?),
                node_id: None,
                details: json!({"url":entry["url"],"author":entry["actor"]["login"]}),
            }),
            "MergedEvent" | "ClosedEvent" | "ReopenedEvent" => {
                let at = at.context("lifecycle update has no creation time")?;
                // A merge can include a close at the same timestamp; keep only the merge.
                if typ == "ClosedEvent" && state == State::Merged && terminal_at == Some(at) { continue; }
                let kind = match typ.as_str() { "MergedEvent" => EventKind::Merged, "ClosedEvent" => EventKind::Closed, _ => EventKind::Reopened };
                page.facts.push(Fact::lifecycle(kind, at));
            }
            _ => (),
        }
    }
    Ok(page)
}

fn parse_checks(commit: &str, connection: &Value) -> Result<CheckPage> {
    let checks = array(connection, "nodes")?
        .iter()
        .map(|v| {
            let (name, logical, verdict, at, url) = if v["__typename"] == "CheckRun" {
                let name = string(v, "name")?;
                let app = v["checkSuite"]["app"]["slug"].as_str().unwrap_or("");
                (
                    name.clone(),
                    format!("check:{app}:{name}"),
                    v["conclusion"]
                        .as_str()
                        .or_else(|| v["status"].as_str())
                        .unwrap_or("UNKNOWN"),
                    time(&v["completedAt"]).or_else(|| time(&v["startedAt"])),
                    v["detailsUrl"].as_str(),
                )
            } else {
                ensure!(
                    v["__typename"] == "StatusContext",
                    "unexpected check context type"
                );
                let name = string(v, "context")?;
                (
                    name.clone(),
                    format!("status:{name}"),
                    v["state"].as_str().unwrap_or("UNKNOWN"),
                    time(&v["createdAt"]),
                    v["targetUrl"].as_str(),
                )
            };
            let outcome = match verdict {
                "ERROR" | "FAILURE" | "TIMED_OUT" | "STARTUP_FAILURE" | "ACTION_REQUIRED" => {
                    Outcome::Failed
                }
                "SUCCESS" => Outcome::Passed,
                "PENDING" | "QUEUED" | "REQUESTED" | "WAITING" | "IN_PROGRESS" | "EXPECTED" => {
                    Outcome::Pending
                }
                _ => Outcome::Other,
            };
            Ok(Check {
                id: string(v, "id")?,
                logical,
                name,
                outcome,
                verdict: verdict.into(),
                at,
                url: url.map(str::to_owned),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(CheckPage {
        commit: commit.into(),
        checks,
        next: next(connection)?,
        expected: connection["totalCount"]
            .as_u64()
            .and_then(|n| n.try_into().ok())
            .context("check connection is missing totalCount")?,
        signature: json!([
            connection["totalCount"],
            connection["checkRunCountsByState"],
            connection["statusContextCountsByState"],
        ])
        .to_string(),
    })
}
