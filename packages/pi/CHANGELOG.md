# Pi package changelog

Versions refer to GitHub bundles. When a bundle is selected for npm, the same
tarball is published there. Some bundle versions never appear on npm.

## [Unreleased]

### Added

- Delegate Pi wake leasing, readiness deferral, self-comment echo release,
  confirmation, Stop handling, and `/agent-pr-alerts wake status|recover` to
  Agent Wake for consumers cut over via `agent-pr-alerts wake cutover`, without
  creating local `pi-wake-*` files or losing inbox tools if Agent Wake is
  temporarily unavailable.
  ([#61](https://github.com/rwjblue/agent-pr-alerts/pull/61))

## [0.3.1] - 2026-12-15

### Added

- Wake an idle Pi chat, filter with the `reactions` event group, and see emoji,
  author, and subject summaries in `/agent-pr-alerts inbox` when an up-to-date
  CLI delivers `reaction_added` alerts for PR/issue bodies or recent comments.
  ([#54](https://github.com/rwjblue/agent-pr-alerts/pull/54))
- Wake an idle Pi chat and show a concise summary in `/agent-pr-alerts inbox`
  when an up-to-date CLI emits a `checks_passed` rollup after all checks on a
  watched PR head or commit pass.
  ([#53](https://github.com/rwjblue/agent-pr-alerts/pull/53))
- Bind a Pi chat to a stable logical consumer (`project:<slug>` via
  `PI_PROJECT_SLUG`, `AGENT_PR_ALERTS_CONSUMER`, `/agent-pr-alerts consumer`,
  or the runtime bridge) so PR watches survive session rotation. If you switch
  inboxes in a running chat, explicit `/agent-pr-alerts` commands use the new
  inbox. Close and reopen the chat before using alert tools or automatic wakes.
  ([#43](https://github.com/rwjblue/agent-pr-alerts/pull/43))
- Page through unread deliveries without acknowledging older ones with
  `agent_pr_inbox({after_delivery_id: …})` and an up-to-date CLI. Use
  `agent_pr_ack` (`all` / `delivery_ids`) and `agent_pr_unwatch` in Pi.
  See unread-ID hints when a delivery is missing and confirmed IDs if batch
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

## [0.2.0] - 2026-12-08

### Changed

- Updating the CLI from 0.1.x starts a fresh default alerts profile. Re-add
  any ongoing watches; future CLI upgrades preserve watches and inbox history.
  ([#40](https://github.com/rwjblue/agent-pr-alerts/pull/40))

- Automatically watch PRs created in a saved Pi chat through `gh pr create`,
  `gh api`, or GitHub MCP. Use `/agent-pr-alerts auto off` to opt out of
  future auto-watches in that chat. ([#31](https://github.com/rwjblue/agent-pr-alerts/pull/31))

### Added

- Choose a narrower watch from Pi with `--events` in the watch command or
  `events` in `agent_pr_watch`. With an updated CLI, the watch list shows
  exactly which groups each watch delivers. Re-add a watch with a filter to
  change those groups without restarting the watch.
  ([#29](https://github.com/rwjblue/agent-pr-alerts/pull/29),
  [#30](https://github.com/rwjblue/agent-pr-alerts/pull/30))

- See merge conflict alerts by name in a saved Pi chat's inbox. Update the
  CLI as well to detect conflicts.
  ([#22](https://github.com/rwjblue/agent-pr-alerts/pull/22))


- Keep your unread count and inbox position while Agent PR Alerts updates its
  background service. ([#25](https://github.com/rwjblue/agent-pr-alerts/pull/25))

## [0.1.3] - 2026-12-07

### Added

- Wake a saved chat for fresh GitHub feedback without replaying old alerts.
  Update the CLI as well to enable wake.
  ([#11](https://github.com/rwjblue/agent-pr-alerts/pull/11))
- Watch CI on exact commits and the landing commits of merged PRs from a saved
  Pi chat. Update the CLI as well as Pi to use commit watches.
  ([#19](https://github.com/rwjblue/agent-pr-alerts/pull/19))

## [0.1.2] - 2026-12-07

### Added

- Read what changed before upgrading in the packaged changelog.
  ([#3](https://github.com/rwjblue/agent-pr-alerts/pull/3))
- Get new npm releases with `pi update --extensions`.
  ([#6](https://github.com/rwjblue/agent-pr-alerts/pull/6))

### Fixed

- Install or update the Pi extension from npm again after the GitHub-only
  0.1.1 bundle.
  ([#8](https://github.com/rwjblue/agent-pr-alerts/pull/8))

## [0.1.0] - 2026-12-06

### Added

- Get PR and issue notices in the Pi chat that registered the watch, without
  starting a model turn. Updates wait in the inbox while the chat is closed.
  ([#1](https://github.com/rwjblue/agent-pr-alerts/pull/1))

[unreleased]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.2.0...v0.3.1
[0.2.0]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.0...v0.1.2
[0.1.0]: https://github.com/rwjblue/agent-pr-alerts/tree/v0.1.0
