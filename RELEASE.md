# Release Agent PR Alerts

Push a protected version tag to publish. That tag is the release approval.
The workflow checks the tag, generates release notes from the changelog, and
builds and attests native archives for macOS arm64 and Linux x64 plus a Pi
tarball. The GitHub release contains those archives and their checksums. The
install jobs verify the published archives.

## Prepare a release

Add noteworthy changes to **Unreleased** in the [changelog](CHANGELOG.md).
Write for people who use the CLI, Pi extension, or portable skill. Start
each bullet with what they can do now, what behaves differently, or what no
longer goes wrong. If upgrading requires action, say who is affected and what
to do in the same bullet. Skip internal changes with no user-visible effect.

Use the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) headings
Added, Changed, Deprecated, Removed, Fixed, and Security; omit empty headings.
End each bullet with a full Markdown link to the PR once it has a number, so
the link works outside GitHub too. CI checks for that link.

```markdown
- Check what's new in the release notes before upgrading. ([#123](https://github.com/example/repo/pull/123))
```

1. From a clean checkout, run `mise install` and
   `mise run release:prepare X.Y.Z`. This moves Unreleased into a dated
   entry, updates the compare links, and bumps the Rust CLI and Pi package
   versions and lockfiles. Use a stable SemVer version. Review the wording
   and change the date if the release shifts to another day.
2. Open a PR for the changelog and version bump. Merge it after CI passes.
3. Fetch and confirm `main@origin` is the merged release commit, then push
   **just that tag** when ready to publish:

   ```sh
   jj tag set --revision main@origin vX.Y.Z
   jj git push --remote origin --tag vX.Y.Z
   ```

4. Check the **Release** workflow, including both published-install jobs.
   Confirm the GitHub release notes match the dated changelog entry. Don't
   move or delete a release tag if a job fails. Retry failed checks on the
   same tag; if publishing partially succeeded, inspect the existing GitHub
   release and assets before retrying.
