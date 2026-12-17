# Changelog

Notable changes are grouped according to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Cut over PR alert wake delivery onto Agent Wake per consumer with
  `agent-pr-alerts wake cutover --consumer <CONSUMER>` and roll back cleanly
  (even while Agent Wake is offline) with `agent-pr-alerts wake rollback`,
  preserving existing watches and unread feedback, syncing local
  acknowledgements back into Agent Wake, and keeping closed chats from
  auto-launching.
  ([#61](https://github.com/rwjblue/agent-pr-alerts/pull/61))
- Opt in to a durable, reversible, non-waking (`inbox_only`) Agent Wake shadow
  outbox with `agent-pr-alerts wake enable|disable|status|outbox|drain` so newly
  committed non-script alerts are atomically recorded locally and handed off to
  a separate Agent Wake store under isolated `shadow:<consumer>` recipients
  without duplicate wakes or losing alerts during temporary Agent Wake outages.
  ([#60](https://github.com/rwjblue/agent-pr-alerts/pull/60))

## [0.3.1] - 2026-12-15

### Added

- Get `reaction_added` alerts in the new default-on `reactions` group when
  reactions are added to a watched PR/issue body or its last 10 conversation
  comments, using steady-state `reactionGroups` counts with lazy hydration on
  count increases (zero extra steady-state requests). Exclude them with an
  explicit `--events` filter such as `--events comments,reviews,ci,conflicts,state`.
  ([#54](https://github.com/rwjblue/agent-pr-alerts/pull/54))
- Get a single `checks_passed` alert in the default `ci` group when all checks
  on a watched PR head or commit finish green after being pending or failing (or
  when fast CI finishes after registration), without replaying already-green
  historical PRs or adding extra GitHub API requests.
  ([#53](https://github.com/rwjblue/agent-pr-alerts/pull/53))
- Bind the Pi extension to a stable logical consumer (such as `project:<slug>`
  via `PI_PROJECT_SLUG`, `AGENT_PR_ALERTS_CONSUMER`, `/agent-pr-alerts consumer`,
  or the runtime bridge) so PR watches survive fresh-chat rotation. If you switch
  inboxes in a running chat, explicit `/agent-pr-alerts` commands use the new
  inbox. Close and reopen the chat before using alert tools or automatic wakes.
  ([#43](https://github.com/rwjblue/agent-pr-alerts/pull/43))
- Page through unread deliveries without acknowledging older ones with
  `agent_pr_inbox({after_delivery_id: …})` in Pi or `events inbox --after` in
  the CLI. Use `agent_pr_ack` (`all` / `delivery_ids`) and `agent_pr_unwatch`
  in Pi. See unread-ID hints when a delivery is missing and confirmed IDs if batch
  acknowledgement stops partway through. Pi also suppresses verified echoes
  from your own `gh pr comment`, respects unwatch while auto-watch is still
  registering, and coordinates idle wakes through
  `Symbol.for("pi.idle-wake.v1")`. ([#43](https://github.com/rwjblue/agent-pr-alerts/pull/43))
- Let an idle Pi chat announce new feedback when other chats share its inbox
  but are busy or only have backlog. Pi checks that context filters did not
  remove the wake notice before marking it announced. Wakes resume after
  queued messages are delivered or a fresh prompt starts after unresolved input.
  If a wake cannot be confirmed, read the feedback in the inbox; Pi won't
  automatically retry it, but can still wake for newer feedback. If an upgrade
  changes the CLI profile, reopen the chat before using tools or automatic wakes.
  With an up-to-date CLI, Pi checks the profile without requesting daemon diagnostics.
  Pi follows the CLI's state path through symlinks and keeps wake checkpoints
  across ordinary database writes. If that path is redirected to a different
  directory, reopen the chat before using alert tools or automatic wakes.
  ([#43](https://github.com/rwjblue/agent-pr-alerts/pull/43))

## [0.2.1] - 2026-12-11

### Changed

- New default PR watches stay active until seven days pass without observed
  activity, even when an event filter hides the alerts. Explicit `--ttl`
  values and existing watches keep their fixed deadlines.
  ([#41](https://github.com/rwjblue/agent-pr-alerts/pull/41))

## [0.2.0] - 2026-12-08

### Changed

- Upgrading from 0.1.x starts a fresh default profile in `agent-pr-alerts/v2`.
  No cleanup is required; re-add any watches you still want. To discard the
  old profile, stop the old daemon and remove the old directory before first
  running 0.2.0. This is a one-time switch: future upgrades migrate state in
  place. ([#40](https://github.com/rwjblue/agent-pr-alerts/pull/40))

- Automatically watch PRs created in a saved Pi chat through `gh pr create`,
  `gh api`, or GitHub MCP. Use `/agent-pr-alerts auto off` to opt out of
  future auto-watches in that chat. ([#31](https://github.com/rwjblue/agent-pr-alerts/pull/31))

### Added

- See which events a watch delivers in `watch add` and `watch list`. Use
  `--events all` to explicitly choose all supported groups for the target.
  ([#29](https://github.com/rwjblue/agent-pr-alerts/pull/29))

- Re-add a watch with `--events` to change which alerts it delivers without
  restarting the watch or losing any existing alerts.
  ([#30](https://github.com/rwjblue/agent-pr-alerts/pull/30))

- Use `watch add --script /absolute/path/to/callback` to run a local script
  when an alert arrives, even after closing the terminal. Alerts that can't
  be handed off stay unread in the script's inbox.
  ([#27](https://github.com/rwjblue/agent-pr-alerts/pull/27))

- Get one alert when GitHub confirms a merge conflict on a watched PR. Default
  PR watches include it; use `--events conflicts` to receive only conflicts.
  ([#22](https://github.com/rwjblue/agent-pr-alerts/pull/22))


- Agent PR Alerts updates its background service automatically and preserves
  your watches and inbox when upgrading a managed profile.
  ([#25](https://github.com/rwjblue/agent-pr-alerts/pull/25))

### Fixed

- `watch add` and other foreground commands now wait up to three seconds
  for the service to start or finish updating, instead of failing after
  half a second before the request is sent.
  ([#33](https://github.com/rwjblue/agent-pr-alerts/pull/33))

- Get an error if a watch can't deliver a requested event group, such as
  `ci` on an issue.
  ([#29](https://github.com/rwjblue/agent-pr-alerts/pull/29))

## [0.1.3] - 2026-12-07

### Added

- Wake a saved Pi chat for fresh PR and CI updates, without replaying old alerts
  or changing the tools available for the operator's task.
  ([#11](https://github.com/rwjblue/agent-pr-alerts/pull/11))

- Watch CI failures and recoveries on an exact GitHub commit, even without a
  PR. Use a commit URL or `OWNER/REPO@FULL_SHA`, or add an already-merged PR
  with `--merge-commit` to watch its landing commit. For Pi alerts, update
  both the CLI and the extension.
  ([#19](https://github.com/rwjblue/agent-pr-alerts/pull/19))

## [0.1.2] - 2026-12-07

### Fixed

- Install or update the Pi extension from npm. The 0.1.1 CLI shipped, but its
  Pi package wasn't published to npm.
  ([#8](https://github.com/rwjblue/agent-pr-alerts/pull/8))

## [0.1.1] - 2026-12-07

### Added

- Check what changed before upgrading in the GitHub release notes or in
  `CHANGELOG.md` shipped with the Pi extension.
  ([#3](https://github.com/rwjblue/agent-pr-alerts/pull/3))
- Install the agent skill offline with `agent-pr-alerts skill install`. The
  skill reads its guide from the installed CLI, so upgrades keep the
  instructions current.
  ([#4](https://github.com/rwjblue/agent-pr-alerts/pull/4))
- Get new Pi extension releases with `pi update --extensions` when installed
  from npm. ([#6](https://github.com/rwjblue/agent-pr-alerts/pull/6))

## [0.1.0] - 2026-12-06

### Added

- Watch GitHub pull requests and issues for new comments, reviews, CI changes,
  and state changes with the prebuilt CLI on macOS arm64 or Linux x64.
  ([#1](https://github.com/rwjblue/agent-pr-alerts/pull/1))
- Get notices in the Pi chat that registered a watch without starting a model
  turn. Updates wait in that chat's inbox while it is closed.
  ([#1](https://github.com/rwjblue/agent-pr-alerts/pull/1))
- Watch from other coding agents with the portable skill, then ask the agent
  to summarize new feedback when you're ready.
  ([#1](https://github.com/rwjblue/agent-pr-alerts/pull/1))

[unreleased]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.2.1...v0.3.1
[0.2.1]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/rwjblue/agent-pr-alerts/tree/v0.1.0
