# Contributing to Agent PR Alerts

## Set up the checkout

You'll need Git, [mise](https://mise.jdx.dev/), and a native C toolchain for
bundled SQLite (Xcode Command Line Tools on macOS, or a C compiler and linker
on Linux). Review `mise.toml` and `mise/tasks/` before trusting the checkout.

```sh
git clone https://github.com/rwjblue/agent-pr-alerts.git
cd agent-pr-alerts
mise trust
mise install
```

Mise installs the Rust and Node versions pinned in `mise.toml`. The tasks run
`setup` as needed to install the locked npm dependencies. The native service and
CLI live in `src/`, the Pi extension in `packages/pi/`, the portable skill in
`skills/agent-pr-alerts/`, and the integration fixtures in `test/`.

## Run the CI checks locally

```sh
mise tasks validate
mise run release:check
mise run check
mise run test
mise run release:pi
```

| Command | What it checks |
| --- | --- |
| `mise tasks validate` | Mise task definitions. |
| `mise run release:check` | Changelog format, PR links, and release-note generation. |
| `mise run check` | Rust formatting and Clippy, plus TypeScript types. |
| `mise run test` | Builds the debug CLI, runs Rust tests, then exercises the CLI and Pi adapter with local fixtures. |
| `mise run release:pi` | Packs the npm workspace and checks that Pi loads the extension and bundled skill from the installed tarball. It doesn't publish anything. |

The tests use a loopback GitHub fixture and temporary state; no GitHub or model
credentials are needed. Run `mise run test` at least once before running a single
integration test (for example, `mise exec -- node --test test/pi.test.ts`): the
fixtures expect the debug binary to exist. `mise run release:pi` leaves the
tarball in `dist/`.

## Managed baseline

Managed upgrades start with database schema 2. There is no upgrade bridge
from the original schema 1. Start checkout experiments with a new disposable
profile. For the one-time developer rollout, archive the old development
profile only after stopping the verified old daemon and other database users
and taking its launch and writer locks. Treat the SQLite database and its
WAL/SHM sidecars as a unit and clear the obsolete pause marker as part of that
deliberate reset. Never remove the lock files or reset a mismatched profile
automatically. The reset discards the development watches and inbox; do not
apply it to a managed profile.

See [the architecture](docs/architecture.md) for the handoff and recovery
contracts. Before publishing, exercise disposable packaged macOS arm64 and
Linux x64 A → B pairs with both an executable-only upgrade and a test-only
schema migration. Check watch IDs/deadlines, unread and ACKed deliveries,
pause intent, and saved poll checkpoints; measure verified readiness separately
from GitHub request completion.

## Try the checkout CLI

From the repo root, run the debug binary directly to avoid picking up a released
version from `PATH`. Use temporary state so the trial can't see your normal
watches. The commands below don't start a service or call GitHub.

```sh
mise run build
(
  set -eu
  bin="$(cd "${CARGO_TARGET_DIR:-target}/debug" && pwd -P)/agent-pr-alerts"
  export AGENT_PR_ALERTS_STATE_DIR="$(mktemp -d /tmp/apa-cli.XXXXXX)"
  trap 'rm -rf "$AGENT_PR_ALERTS_STATE_DIR"' EXIT
  "$bin" --version
  "$bin" doctor --json
  "$bin" watch list --consumer trial --json
)
```

Expect the checkout version, `running: false`, and an empty watch list (`[]`).

<details>
<summary>Optional: test delivery against GitHub</summary>

In a separate terminal at the repo root, authenticate as described in the
[README](README.md#install-the-cli) and substitute an open PR or issue you
control:

```sh
bin="$(cd "${CARGO_TARGET_DIR:-target}/debug" && pwd -P)/agent-pr-alerts"
export AGENT_PR_ALERTS_STATE_DIR="$(mktemp -d /tmp/apa-live.XXXXXX)"
target='OWNER/REPO#42'
"$bin" watch add "$target" --consumer trial --ttl 30m
"$bin" doctor --json
```

Check `doctor` again until the target's `coverage` has a `last_ok_at` and no
`base_error`. Post a **new** comment yourself, then run
`"$bin" events follow --consumer trial` and look for a JSON Lines delivery.
Ctrl-C stops only the follower. In the same terminal, clean up the trial:

```sh
"$bin" watch remove "$target" --consumer trial
"$bin" service stop
"$bin" doctor --json
```

Once `doctor` reports `running: false`, delete the temporary state directory
and close the trial terminal.

</details>

## Try the checkout Pi extension

To load the locally packed extension and bundled skill in Pi, run these
commands from the checkout root. They use the checkout's pinned Pi host and
CLI with a temporary profile, session directory, and alerts database. Nothing
is installed into your usual Pi profile.

```sh
mise run build
mise run release:pi
(
  set -eu
  repo="$(pwd -P)"
  bin="$(cd "${CARGO_TARGET_DIR:-target}/debug" && pwd -P)/agent-pr-alerts"
  scratch="$(mktemp -d /tmp/apa-pi.XXXXXX)"
  export PI_CODING_AGENT_DIR="$scratch/agent"
  export AGENT_PR_ALERTS_STATE_DIR="$scratch/alerts"
  export AGENT_PR_ALERTS_BIN="$bin"
  trap '"$bin" service stop >/dev/null && rm -rf "$scratch"' EXIT
  version="$(mise exec -- node -p 'require("./packages/pi/package.json").version')"
  tar -xzf "$repo/dist/rwjblue-pi-agent-pr-alerts-$version.tgz" -C "$scratch"
  mise exec -- sh -c '
    cd "$1"
    exec node "$2/node_modules/.bin/pi" --no-extensions \
      --session-dir "$1/sessions" -e "$1/package"
  ' sh "$scratch" "$repo"
)
```

Check that `/agent-pr-alerts` is available. To exercise watches and the inbox,
send a message to create a saved chat in that profile first; provide model
credentials via the environment or sign in only to the temporary profile if
needed. Use the [Pi walkthrough](README.md#pi) with a test PR. After a new event,
expect a notice and unread count, not a model turn. For repeatable tests of
resume, fork, and inbox isolation without real credentials, use the fixtures.

## Packaging and releases

Add user-visible changes to [Unreleased](CHANGELOG.md) as described in the
[maintainer checklist](RELEASE.md#prepare-a-release).

`mise run release:stage` is an optional local smoke test for the native release
archive on macOS arm64 or Linux x86-64. It builds an optimized binary, packs
it in `dist/`, then extracts it and checks its version and CLI help. The
[tagged-release workflow](.github/workflows/release.yml) handles publishing and
published-install checks; contributors don't need to run those steps. See
[RELEASE.md](RELEASE.md) for the maintainer checklist.
