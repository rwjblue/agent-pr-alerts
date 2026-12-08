# Pi package changelog

Versions refer to GitHub bundles. When a bundle is selected for npm, the same
tarball is published there. Some bundle versions never appear on npm.

## [Unreleased]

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

[unreleased]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/rwjblue/agent-pr-alerts/compare/v0.1.0...v0.1.2
[0.1.0]: https://github.com/rwjblue/agent-pr-alerts/tree/v0.1.0
