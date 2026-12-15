# Release Agent PR Alerts

A protected version tag approves a **complete GitHub Release**: native archives
for macOS arm64 and Linux x64, the Pi tarball, and their checksums. The workflow
builds, tests, and attests every archive. Every tag updates GitHub's native
install, even when only Pi changed.

External publication is separate. If the preparation PR selects `--publish pi`,
the npm job publishes the **same** Pi tarball after both public native install
checks pass. Otherwise the tarball is only on GitHub and npm stays at its last
published version. GitHub bundle versions may be skipped on npm; a tag is not
proof that its version exists in the registry.

## Prepare a release

Add user-facing notes to **Unreleased** in the [GitHub changelog](CHANGELOG.md).
Record Pi changes in the [Pi changelog](packages/pi/CHANGELOG.md) as well, so
users updating from npm see changes across skipped versions. Don't add a Pi
note for a CLI-only fix or present a source preview as a marketplace launch.

Use the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) headings and link
each bullet to its full GitHub PR URL. Explain what users can do or what was
fixed. Skip internal changes.

1. From a clean checkout, run `mise install` and prepare the full GitHub bundle:

   ```sh
   mise run release:prepare X.Y.Z
   ```

   If Pi has changes worth shipping **since the last npm release**, use
   `mise run release:prepare X.Y.Z --publish pi` instead. The command advances
   both bundle versions/lockfiles, promotes the notes, and records the
   external publish choice in `release.json`. It does not tag or publish.
   A CLI-only changelog change or a new bundle version isn't by itself a
   reason to publish Pi.
2. Run `mise run release:check` and review the inventory, notes, and publish
   selection in the prep PR. Merge it after CI passes. The Pi package's
   `prepack` hook compiles the extension and bundles the skill and Pi
   changelog; users don't run this hook on install. Run `mise run release:pi`
   for a clean package load smoke. After `mise run test`, you can use
   `mise run release:pi --behavior` and `mise run release:pi-compat` for
   fixture-backed checks of the packed extension. The latter reads
   published npm/GitHub metadata and needs the historical CLI tags locally.
   Verify the Linux `pi-compat` job on the preparation PR before tagging.
3. Identify the **exact reviewed, merged preparation commit** on `main`. When
   separately approved to publish, push just its protected tag. Release one
   tag at a time; wait for its workflow to finish before the next tag.

   ```sh
   jj tag set --revision <reviewed-merged-commit> vX.Y.Z
   jj git push --remote origin --tag vX.Y.Z
   ```

4. Check the full asset set and both native install jobs in **Release**. If
   selected, verify the npm job and test
   `pi install npm:@rwjblue/pi-agent-pr-alerts@X.Y.Z` in a clean profile. If
   not selected, check that the npm job skipped and npm `latest` did not move.

## Verify packaged upgrades

Check the **packaged-upgrade** jobs on macOS arm64 and Linux x64 before tagging.
CI builds synthetic managed releases (not the published pre-baseline releases)
and replaces a running installation in a disposable profile, first without a
schema change and then with a test-only migration. It checks watches, inbox
history, acknowledgement, and the migration backup through the packaged CLI
and its recovery artifact. No GitHub credentials or manually managed Linux
machine are needed.

To run the same check on a supported machine:

```sh
archives="$(mktemp -d)"
mise run release:stage-upgrade-fixtures "$archives"
mise run release:accept-upgrade "$archives/a.tar.gz" "$archives/b.tar.gz" same-schema
mise run release:accept-upgrade "$archives/b.tar.gz" "$archives/c.tar.gz" next-schema
```

The acceptance task also takes two already-staged, trusted managed release
archives and their expected SQLite schema versions. It doesn't build anything.
The setup seeds a local inbox while the first service is stopped and schedules
polls in the future; the upgrade and inbox checks don't contact GitHub. Keep
the synthetic archives out of release staging and delete them afterward.

The separate [happy-path performance benchmark](docs/performance.md) reports
startup, registration, and handoff latency. It does not replace the packaged
correctness checks or make timing on shared runners a required check.

## Recover a failed release

Retry the failed jobs on the same tag with the original checked artifacts
(retained for 30 days). Don't rebuild successful producers to recover a
publisher. A matching public GitHub Release or npm version is a no-op. A
matching partial GitHub draft can be finished by uploading only the original
missing assets. Stop if files differ, the originals are gone, or an already
public release is incomplete. Fix content or release selection in a newly
reviewed version; never move a tag or overwrite public assets.

## npm Trusted Publishing

Keep `main` and release tags protected. The `npm-release` environment allows
only tags matching `v[0-9]*`, not branches. The existing [Trusted
Publisher](https://docs.npmjs.com/trusted-publishers/) for
`@rwjblue/pi-agent-pr-alerts` must match this repository, `release.yml`,
`npm-release`, and allow direct publishing. No npm token is needed in CI.
Don't rotate a working configuration for this release change.
