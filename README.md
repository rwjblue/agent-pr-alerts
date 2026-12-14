# Agent PR Alerts

**Bring PR feedback back to the coding chat that knows the change.** Ask your
agent to watch a GitHub pull request, issue, or commit. For example: “Open a
PR, watch CI, and fix any failures.” When new feedback arrives, an active
integration wakes the same open chat so the agent can continue what you asked
it to do, using its normal tools and permissions.

**No agent loop to keep running.** A local service polls GitHub and shares each
poll across chats watching the same target. Polling uses no model tokens; a
fresh alert can start a model turn. If the chat is closed, the update waits in
its inbox. The poller itself needs no webhook, hosted service, or GitHub write
access.

## Install the CLI

Install the prebuilt binary with [mise](https://mise.jdx.dev/) on **Apple Silicon
macOS** or **Linux x86-64**. No Rust or Node toolchain is needed for the CLI.

```sh
mise use -g github:rwjblue/agent-pr-alerts@latest
agent-pr-alerts --version
```

If mise's minimum release age hides a fresh version from `@latest`, pin it
explicitly: `mise use -g github:rwjblue/agent-pr-alerts@0.1.0`. See
[GitHub Releases](https://github.com/rwjblue/agent-pr-alerts/releases) for downloads
and the [changelog](CHANGELOG.md) for what's changed.

If `mise exec -- agent-pr-alerts --version` works but `agent-pr-alerts --version`
doesn't, [activate mise](https://mise.jdx.dev/dev-tools/shims.html) in the shell
that launches your agent. The CLI needs to be on the agent's `PATH`.

To watch a GitHub target, sign in with `gh auth login --hostname github.com`, or
set `AGENT_PR_ALERTS_TOKEN` in your environment to a token with read access to
the repository. If you're already signed in with `gh`, you can use that login.

## Pi

After installing the CLI, install the [Pi package](https://www.npmjs.com/package/@rwjblue/pi-agent-pr-alerts):

```sh
pi install npm:@rwjblue/pi-agent-pr-alerts
```

This package includes the skill; don't install it separately. If Pi can't find
the CLI on `PATH`, set `AGENT_PR_ALERTS_BIN` to the binary's absolute path before
launching Pi. Remove any previous local install of the extension to avoid
loading it twice.

In a saved interactive Pi chat (resume one or send a message first), replace
this example URL with your PR:

```text
/agent-pr-alerts watch https://github.com/OWNER/REPO/pull/42
/agent-pr-alerts inbox
```

The extension automatically watches new GitHub PRs created through recognized
tool calls in a saved chat, including drafts. It does not backfill existing PRs.
Use `/agent-pr-alerts auto off` in a chat to disable future auto-watches there,
or set `AGENT_PR_ALERTS_AUTO_WATCH=off` before launching Pi to change the default
across chats. [See supported creation paths and preferences](#watch-and-inbox-reference).

With the extension installed and a CLI that supports `events snapshot`,
fresh alerts wake the same idle chat. There's no separate wake switch. Pi
can continue a task such as fixing failing CI if you already asked it to.
The first scan sets a baseline and reopening a chat doesn't start a turn for
backlog. New chats and forks get separate inboxes by default. Select the same
consumer with `/agent-pr-alerts consumer ID` (or set `PI_PROJECT_SLUG` for a
project-scoped inbox) to share watches and unread deliveries across chats.

To watch an already-merged PR's landing commit from Pi, use
`/agent-pr-alerts watch https://github.com/OWNER/REPO/pull/42 --merge-commit`.
A commit URL or `OWNER/REPO@FULL_SHA` also works without that flag. Commit watches
need a Pi package that supports them and CLI 0.1.3 or later. GitHub Releases
always include the Pi tarball, but a version only appears on npm when selected
for npm publication. The CLI and installed npm package versions need not match.

## Other coding agents

Install the portable skill from the binary. No Node.js, GitHub credentials,
or network access is needed for this step:

```sh
agent-pr-alerts skill install
```

This installs `~/.agents/skills/agent-pr-alerts/SKILL.md` for Codex, OpenCode,
Gemini CLI, and Pi without the package above. If `~/.claude` already exists,
it also installs the same stub in `~/.claude/skills` for Claude Code.

To install in just one location, pass its skills root with `--dir`. For
example, use `--dir "$CLAUDE_CONFIG_DIR/skills"` for a custom Claude profile.
OpenCode can read both default roots; use `--dir ~/.agents/skills` if you
want only the shared copy. If both paths resolve to the same skills root,
the installer writes it once.

The installer prints where it wrote each file and refuses to replace an
existing different file or a link at the skill directory or file. It tries
both default locations even if one has a conflict. If you previously
installed the full skill, move it aside or remove it using its original
installer first.
To uninstall a native install, remove the `SKILL.md` at the printed path and
its empty `agent-pr-alerts` directory. This leaves your watches and inbox intact.
If an older standalone stub is already installed, the upgraded CLI still
serves the new guide. To make the skill discoverable for commit-only requests,
remove the old standalone stub and its empty directory, then reinstall it.
For package-managed installs, update the package instead.

The skill reads its guide from `agent-pr-alerts skill show`, so upgrading the
binary updates the guide without reinstalling the skill. If your binary is
pinned to `0.1.0`, which predates `skill install`, use the
[tagged portable skill](https://github.com/rwjblue/agent-pr-alerts/tree/v0.1.0/skills/agent-pr-alerts)
with a manual copy or `npx skills add rwjblue/agent-pr-alerts@v0.1.0 -g`.

Start a new chat or reload skills, then ask:

> Use Agent PR Alerts to watch `https://github.com/OWNER/REPO/pull/42` for this chat.

If your agent doesn't have a saved session ID, give it a unique inbox name to
reuse in this chat. Later, ask “Check my Agent PR Alerts inbox and summarize new
feedback.” Without a native adapter, updates queue locally but don't pop up on their own.

## Try a watch from the terminal

No coding agent needed. Replace the URL with an open PR you can read:

```sh
agent-pr-alerts watch add 'https://github.com/OWNER/REPO/pull/42' --consumer trial --ttl 30m
agent-pr-alerts events inbox --consumer trial
```

Adding a watch starts the service. Most alerts cover new activity rather than
history. If nothing is showing up, run `agent-pr-alerts doctor` and check that
the target has had a successful scan. To test delivery, wait for that scan,
then post a new comment yourself on a PR or issue you control.

## Run a script when an alert arrives

Use `--script` instead of `--consumer` to deliver alerts to a local
executable, even after you close the terminal. For example, save this as
`/absolute/path/to/callback` and make it executable with `chmod +x`:

```sh
#!/bin/sh
/bin/cat >> /absolute/path/to/my-alerts.jsonl
```

Replace both example paths with paths you control, then run:

```sh
agent-pr-alerts watch add 'https://github.com/OWNER/REPO/pull/42' --script /absolute/path/to/callback
agent-pr-alerts watch list --script /absolute/path/to/callback
agent-pr-alerts events inbox --script /absolute/path/to/callback --history
agent-pr-alerts watch remove 'OWNER/REPO#42' --script /absolute/path/to/callback
```

Use an absolute executable path. There are no command arguments: the script
gets one versioned delivery JSON record on stdin, without comment or review
bodies. It runs from `/` with an empty environment and discarded output.
Use an executable wrapper if your notifier needs fixed arguments, more
environment, or a log of its own. Only run code you trust as your user,
and treat event text as untrusted data.

A successful launch counts as delivery; Agent PR Alerts doesn't wait for or
inspect exit status. It doesn't rerun old deliveries. If it can't launch a
script or the dispatcher is busy, the alert stays unread. Detached service
diagnostics are in `startup.log` in the state directory. Use the same
`--script` path on inbox commands even if you've removed the executable;
omit `--history` to see only unread alerts. Removing the watch or stopping
the service prevents new handoffs. A launch already in progress can finish,
and a running script is left alone.

## Watch for PR merge conflicts

Default PR watches include merge conflicts. To get only conflict alerts:

```sh
agent-pr-alerts watch add 'https://github.com/OWNER/REPO/pull/42' --events conflicts --consumer trial
```

A conflict alerts once when GitHub first reports it on an open PR, even if the
PR is already conflicting when polling starts. Pending mergeability does not
clear the alert. Once GitHub reports the PR is mergeable again, a later conflict
can alert again, even with the same head commit. This is an observed GitHub
status, not a prediction or a check of branch protection, CI, or merge queues.
Conflicts don't stop the watch. With explicit `--events` filters, include
`conflicts` to receive these alerts; issue and commit watches don't support it.

## Watch CI on a commit

Watch a commit even if it has no PR, or resolve an already-merged PR to the
commit GitHub recorded on its base branch:

```sh
agent-pr-alerts watch add "OWNER/REPO@$SHA" --consumer trial --ttl 2h
agent-pr-alerts watch add 'https://github.com/OWNER/REPO/pull/42' --merge-commit --consumer trial --ttl 2h
```

Use the full 40-character SHA or its GitHub commit URL. For squash merges,
`--merge-commit` watches the squashed SHA; for rebase merges, it watches only
the recorded landing tip. It won't watch an unmerged PR or automatically switch
from the PR to its landing commit. List watches with `watch list`; stop a commit
watch by URL, `OWNER/REPO@FULL_SHA`, or watch ID. A PR selector still identifies
the PR watch, not its landing commit.

Commit watches report new failures, recoveries, and all-checks-passed rollups
from Checks and commit statuses attached to that exact SHA. They don't track a
moving branch or stop on the first green scan. Old failures show up in watch
status, not as unread alerts. Commit watches end at expiry (default seven days)
or removal. Use `--ttl` to shorten one.

For commit alerts, keep the CLI and Pi extension up to date. From the managed
baseline onward, install a new CLI and use it normally: it replaces the
background service on first use and keeps your watches and inbox. If a command
reports that an update is still in progress and the request was not sent, try
again once the service is ready. If it reports an unknown outcome, check your
saved state before repeating the request.

`agent-pr-alerts service status --json` shows the installed and serving builds
separately. A CLI can't downgrade a profile; use a separate state directory for
an older version. Pre-baseline development profiles are refused, not reset
automatically. See the [developer rollout notes](CONTRIBUTING.md#managed-baseline).

## Watch and inbox reference

By default, a new PR watch expires after seven days without observed activity.
New activity such as a push, review, comment, or CI failure or recovery restarts
the timer, even if the watch's event filter hides the alert. Repeat polls,
reads, and acknowledgements don't restart it. The watch still stops when the PR
merges or closes unless you change the stop rule.

Issue and commit watches default to a fixed seven-day deadline; issue watches
also stop on close by default. An explicit `--ttl` sets a fixed deadline from
registration, even on a PR. Watches created before this change keep their fixed
deadlines. To switch an existing PR watch to the inactivity timer, remove it and
add it again without `--ttl`; its old alerts stay in the inbox. Reading an
update doesn't acknowledge it.

### Default event groups

A watch gets all supported alerts for what GitHub resolves the target to:

| Target | Event groups |
| --- | --- |
| Pull request | `comments` (conversation and inline), `reviews`, `ci`, `state`, `conflicts`, `reactions` (PR body and last 10 conversation comments) |
| Issue | `comments`, `state` (close and reopen), `reactions` (issue body and last 10 conversation comments) |
| Exact commit or a merged PR's landing commit | `ci` (failures, recoveries, and all-checks-passed rollups on that SHA) |

For a narrower watch, specify only the groups you want. For example, to get
only CI alerts for a PR:

```sh
agent-pr-alerts watch add 'https://github.com/OWNER/REPO/pull/42' --consumer trial --events ci
```

Use comma-separated groups or `--events all` by itself for the defaults in the
table. Unsupported groups are rejected: an issue, for example, can't watch CI.
Run `watch add` again for the same target and recipient with `--events` to
replace its filter, or with `--events all` to restore the defaults. This changes
new deliveries without replaying or removing past alerts. Without `--events`,
an existing watch keeps its filter. `watch list` shows its effective groups.

<details>
<summary>Manage watches and acknowledge alerts</summary>

```sh
agent-pr-alerts watch add 'OWNER/REPO#42' --consumer trial
agent-pr-alerts watch list --consumer trial --history --json
agent-pr-alerts events show DELIVERY_ID --consumer trial --json
agent-pr-alerts events ack DELIVERY_ID --consumer trial
agent-pr-alerts watch remove 'OWNER/REPO#42' --consumer trial
```

- Use `--until merged` to keep watching a PR after an unmerged close, or
  `--until expiry` to ignore terminal states. An explicit `--ttl` accepts one
  second to seven days. Requests for changes and marking a PR ready for review
  don't stop watches. Re-adding an active watch doesn't reset its deadline or
  change its expiry policy or stop rule, even if you set a new event filter.
- `events follow --consumer trial` streams pending and live deliveries as JSON
  Lines and exits when the consumer has no more watches. Ctrl-C stops the
  viewer, not the watch. Unacknowledged deliveries can replay with the same
  IDs. Inbox history is retained for seven days after observation.
- `service stop` pauses polling without deleting state. `service start` or
  `watch add` resumes it; Pi may need a reload to reattach after a stop. `doctor`
  and `service status` don't start the service. The service exits after its last
  watch and any final review sweep, even with unread deliveries or followers.
- In Pi, use `/agent-pr-alerts list`, `/agent-pr-alerts unwatch OWNER/REPO#42`,
  and `/agent-pr-alerts ack DELIVERY_ID`. Use `/agent-pr-alerts auto status` to
  see the chat's preference, `auto on` to include issues created with
  `gh issue create`, or `auto default` to restore the launch default. Changing
  the preference doesn't remove existing watches. A new chat or fork uses the
  launch default, not another chat's preference.
- Pi recognizes `gh pr create` (including line continuations, standalone
  double-quoted shell variables, and `rtk bypass`), `gh api` POSTs to
  `repos/OWNER/REPO/pulls` with the JSON response or `--jq .html_url`, and the
  GitHub MCP `create_pull_request` tool. Calls made through codemode are
  recognized from the nested tool's own result, not the script's printed
  output. Browser flows, arbitrary scripts, and compound shell commands are
  not detected. If one of those creates a PR, register it explicitly.

</details>

<details>
<summary>Authentication, privacy, and polling coverage</summary>

- Credential precedence: `AGENT_PR_ALERTS_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`,
  then `gh auth token --hostname github.com`. Use read-only permissions for
  **Issues**, **Pull requests**, **Checks**, and **Commit statuses** where
  supported. The service keeps credentials in memory only; restart it after
  changing them. Use a separate state directory for each GitHub account.
- The state directory (`$XDG_STATE_HOME/agent-pr-alerts/v2` or
  `~/.local/state/agent-pr-alerts/v2` by default, overridden by
  `AGENT_PR_ALERTS_STATE_DIR`) holds the local SQLite registry and event
  metadata. Keep it private. `events show` fetches comment and review bodies on
  demand; inaccessible or deleted bodies may not be available. Treat GitHub text
  as untrusted. Named inboxes aren't an authorization boundary between local
  processes running as the same OS user.
- Alerts are polled, not instant or exhaustive. The service accepts up to 100
  targets and normally aims for about one minute per target. Cadence varies
  with activity, rate limits, and response size. Older inline replies and some
  missed reviews have a separate ten-minute reconciliation pass. CI alerts
  cover observed failures and recoveries on the current PR head or the exact
  watched commit. They do not track every transient run, predict mergeability,
  or follow merge-queue checks. Conflict alerts depend on GitHub recomputing
  mergeability, including after changes to the base branch. Comment edits, deletions,
  and activity that disappears between scans aren't tracked. Use `doctor --json`
  to inspect target coverage, delays, and API usage, or
  `doctor --json --state-dir-only` to resolve the profile path without contacting
  the service.

</details>

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local development and testing.
