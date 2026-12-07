# Agent PR Alerts

commit-message-default: auto

Install the pinned toolchain with `mise install`. Run `mise tasks validate`,
`mise run check`, `mise run test`, and `mise run release:pi` for packaging
changes. Use disposable profiles and alert state for local tests.

See [RELEASE.md](RELEASE.md). For user-visible changes, add an Unreleased
[changelog](CHANGELOG.md) bullet from the user's point of view, with a full
link to the PR. Record Pi changes in [its packaged changelog](packages/pi/CHANGELOG.md)
as well. Do not push a release tag or publish without approval.
