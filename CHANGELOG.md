# Changelog

Notable changes are grouped according to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Watch a PR and see passive unread notices in a saved local Amp
  thread.
  ([#17](https://github.com/rwjblue/agent-pr-alerts/pull/17))

- Install the Agent PR Alerts skill through the Antigravity CLI.
  ([#16](https://github.com/rwjblue/agent-pr-alerts/pull/16))

- Install the Agent PR Alerts skill through the Copilot CLI plugin
  marketplace.
  ([#15](https://github.com/rwjblue/agent-pr-alerts/pull/15))

- Try the shared VSIX in a compatible Cursor editor build without
  modifying your normal profile.
  ([#14](https://github.com/rwjblue/agent-pr-alerts/pull/14))

- See PR alerts and manage a named inbox from a local VS Code window.
  ([#13](https://github.com/rwjblue/agent-pr-alerts/pull/13))

- See unread alerts for the displayed Codex thread in the
  experimental CLI status line.
  ([#12](https://github.com/rwjblue/agent-pr-alerts/pull/12))

- See unread counts in Pi even when polling is paused, without restarting
  the poller just to display an inbox with no active watches.
  ([#11](https://github.com/rwjblue/agent-pr-alerts/pull/11))

- Get unread notices for the displayed OpenCode 2 chat without
  starting a model turn.
  ([#10](https://github.com/rwjblue/agent-pr-alerts/pull/10))

- Get unread notices in saved Claude Code terminal chats without
  starting a model turn.
  ([#9](https://github.com/rwjblue/agent-pr-alerts/pull/9))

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

[unreleased]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/rwjblue/agent-pr-alerts/tree/v0.1.0
