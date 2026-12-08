# Agent PR Alerts for Pi

Watch GitHub PRs, issues, and commit CI from Pi. Each saved chat has its own
durable inbox and can wake for fresh GitHub feedback.

```sh
mise use -g github:rwjblue/agent-pr-alerts@latest
pi install npm:@rwjblue/pi-agent-pr-alerts
```

The native CLI is installed separately. Keep it on Pi's PATH or set
`AGENT_PR_ALERTS_BIN` to its absolute path. Then use
`/agent-pr-alerts watch https://github.com/OWNER/REPO/pull/42` in a saved Pi
chat. Use a commit URL for commit CI, or append `--merge-commit` to watch an
already-merged PR's landing commit. Use CLI 0.1.3 or later for commit watches
and for wake, which requires `events snapshot`. Default PR watches also
receive confirmed merge conflicts with a CLI that supports them. If an older
daemon is still running after a CLI upgrade, run `agent-pr-alerts service stop`
and `agent-pr-alerts service start` with the updated CLI.

New PRs created in a saved chat are watched by default when Pi recognizes the
successful create result. This covers `gh pr create`, `gh api` REST creates,
and GitHub MCP `create_pull_request`, including calls through codemode. Use
`/agent-pr-alerts auto off` to opt out for this chat, or launch Pi with
`AGENT_PR_ALERTS_AUTO_WATCH=off` to opt out by default. `auto on` also includes
`gh issue create`; `auto default` restores the launch default. Use an explicit
watch for other creation paths. Opting out doesn't remove existing watches.

A watch gets the [default groups for its target](https://github.com/rwjblue/agent-pr-alerts#default-event-groups).
To narrow a PR watch, append `--events ci`, or pass `events: ["ci"]` to
`agent_pr_watch`. With an up-to-date CLI, re-add an active watch with a filter
to change what it delivers, or use `all` by itself to restore the defaults.
Omit the filter to keep the current groups. The watch's expiry and existing
alerts stay the same. Auto-watch uses defaults for new watches.

Each watch in an open saved chat is active. Pi waits while a turn, queued
message, editor draft, or prompt dialog is active. Stopping a turn pauses
wakes until your next prompt or a new watch. Reopening a chat shows unread
backlog without starting a turn for it. Only one view of a saved chat admits
turns. If a crash leaves a `.agent-pr-alerts-wake` sidecar, remove it only after
closing **all** views of that saved chat.

GitHub bundles always contain a Pi tarball, but not every bundle publishes to
npm. You can keep using the current npm package when updating the CLI. See the
[project README](https://github.com/rwjblue/agent-pr-alerts#pi) for compatibility,
authentication, and usage.
