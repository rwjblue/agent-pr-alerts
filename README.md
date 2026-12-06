# Agent PR Alerts

Watch GitHub PRs and issues and send comments, reviews, CI updates, and state changes to the coding chat that asked. One local service polls each target, even when several chats watch it. Delivery is durable and scoped to a named inbox. No webhook, hosted service, or GitHub write access is required.

## Try it from this checkout

With [mise](https://mise.jdx.dev/) and a GitHub credential:

```sh
mise trust
mise run build
export PATH="$PWD/target/debug:$PATH"

# Optional: keep this trial separate from your normal watches.
export AGENT_PR_ALERTS_STATE_DIR="$(mktemp -d /tmp/agent-pr-alerts.XXXXXX)"
gh auth status --hostname github.com  # or set a read-only token in your environment

# Replace these placeholders with an open PR you can read.
agent-pr-alerts watch add 'OWNER/REPO#42' --consumer trial --ttl 30m
agent-pr-alerts doctor
agent-pr-alerts events follow --consumer trial
```

`watch add` starts the service. Wait for `doctor` to report a successful scan, then create a **new** comment on a PR or issue you control to test live delivery. Existing activity seeds the watch; it isn't dumped into the inbox. A second `watch add` for the same target with a different `--consumer` gets its own copy of subsequent updates. Exit `events follow` with Ctrl-C; the watch continues in the background.

After the first release is published, install the native CLI without a Rust or Node toolchain:

```sh
mise use -g github:rwjblue/agent-pr-alerts@latest
# Or pin a release: mise use -g github:rwjblue/agent-pr-alerts@0.1.0
```

The initial release platforms are **macOS arm64** and **Linux x64**. `mise install github:rwjblue/agent-pr-alerts@0.1.0` downloads without selecting the binary on PATH.

## Pi

For development, run from the checkout:

```sh
mise run build
mise run release:pi
AGENT_PR_ALERTS_BIN="$PWD/target/debug/agent-pr-alerts" pi -e "$PWD/dist/pi"
```

To install a released Pi package, extract `rwjblue-pi-agent-pr-alerts-<version>.tgz` from GitHub Releases into a stable directory and run `pi install /absolute/path/to/package` on the extracted `package/` directory. The package includes the portable skill. The CLI must already be on Pi's PATH, or set `AGENT_PR_ALERTS_BIN` to its absolute path; the extension never downloads or installs it.

In a saved interactive Pi chat (resume one, or send a message first):

```text
/agent-pr-alerts watch https://github.com/OWNER/REPO/pull/42
/agent-pr-alerts list
/agent-pr-alerts inbox
/agent-pr-alerts unwatch OWNER/REPO#42
```

The extension shows a native notice and an unread count, without starting a model turn. The next ordinary user turn can get an unread-count hint. The model can register a watch with `agent_pr_watch` and read notices with `agent_pr_inbox`; neither acknowledges deliveries. Use the inbox picker or `/agent-pr-alerts ack DELIVERY_ID` to mark them read.

`/agent-pr-alerts auto on` opts this chat into watching PRs and issues it creates using direct, successful `gh pr create` or `gh issue create` Bash tool calls with unambiguous GitHub output. `auto off` disables it. Wrapped commands and MCP calls need explicit registration. Resuming or reloading a saved chat attaches to its inbox. A fork or a different chat in the same checkout gets a different inbox. Closed chats aren't launched by incoming updates.

Without Pi, copy [`skills/agent-pr-alerts/`](skills/agent-pr-alerts/) into your harness's skills directory, or use the CLI directly.

## Watches and inboxes

```sh
agent-pr-alerts watch add 'OWNER/REPO#42' --consumer trial --until expiry --events comments,ci
agent-pr-alerts watch list --consumer trial --history --json
agent-pr-alerts events inbox --consumer trial --json
agent-pr-alerts events show DELIVERY_ID --consumer trial --json
agent-pr-alerts events ack DELIVERY_ID --consumer trial
agent-pr-alerts watch remove 'OWNER/REPO#42' --consumer trial  # or pass the watch ID
```

- A watch runs for at most **seven days** (also the default). PR watches normally end on merge **or unmerged close**; issue watches end on close. Use `--until merged` on a PR to keep watching after an unmerged close, or `--until expiry` to ignore terminal states. Marking a PR ready for review delivers an update without stopping the watch. A request for changes does not stop the watch either. Re-adding an active watch does not extend it.
- `events follow` prints pending and live deliveries as versioned JSON Lines, then exits when that consumer has no more watches. Until explicitly acknowledged, deliveries can replay with the same IDs; reading or displaying an alert isn't acknowledgment. Deliveries, including acknowledged history, are retained for seven days after observation and pruned while the service runs. Removing a watch does not discard its existing inbox.
- `service stop` pauses polling without deleting state. `service start` or `watch add` resumes it; after an explicit stop you may need to reload Pi to reattach. `doctor` and `service status` do not start the service. A running service exits after its last watch and any bounded final review sweep, even with followers or unread events.

## Authentication, privacy, and coverage

Credential precedence: `AGENT_PR_ALERTS_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, then `gh auth token --hostname github.com`. Use read-only access to **Issues**, **Pull requests**, **Checks**, and **Commit statuses** for the repositories you watch where supported. The service keeps the credential in memory, does not store it, and binds the state directory to one GitHub account. Restart the service after changing credentials. Use separate state directories for separate accounts.

State lives under `$XDG_STATE_HOME/agent-pr-alerts` or `~/.local/state/agent-pr-alerts` by default. `AGENT_PR_ALERTS_STATE_DIR` overrides it. Keep it private; it holds a SQLite registry and inbox with repository names and event metadata. GitHub comment and review bodies are fetched on demand by `events show`; deleted or inaccessible bodies may be unavailable. Treat GitHub text as untrusted data. Named inboxes keep adapters scoped; they are not an authorization boundary between processes running as the same OS user.

`doctor --json` reports coverage by target, delays and API budget use. The service accepts up to 100 distinct targets. Normal polling aims for about one minute per target, with faster polling for recent activity and slower polling for quiet ones. Older-thread inline replies and reviews missed by the timeline have a separate ten-minute reconciliation path. Rate limits and inaccessible or very large responses can delay delivery. CI reports observed failures and recoveries on the **current PR head**, not every transient attempt, merge-queue checks, or whether a PR is mergeable. Comment edits/deletions and activity that disappears between scans are not tracked.

## Development

`mise tasks validate`, `mise run check`, and `mise run test` run the static checks, Rust tests, and local GitHub/Pi fixtures. The fixtures don't call GitHub and test batching at 30 and 100 targets, replay, rate and partial-response handling, and session isolation. `mise run release:stage` builds and smoke-tests a native archive. Tagged releases build both platforms, attest the exact archives and attach `SHA256SUMS`, then verify installation in disposable mise profiles. No package is published to crates.io or npm.
