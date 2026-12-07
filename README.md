# Agent PR Alerts

**Bring PR feedback back to the coding chat that knows the change.** Ask your
agent to watch a GitHub pull request or issue, then move on. New reviews,
comments, CI failures, and state changes go into an inbox for that chat. When
you come back, ask “What did the reviewer ask me to change?” without refreshing
GitHub or explaining the change again.

**No agent loop to keep running.** A local service polls GitHub and shares each
poll across chats watching the same target. Polling uses no model tokens. In Pi,
you get a notice and unread count without starting a model turn; if the chat
is closed, the updates wait in its inbox. No webhook, hosted service, or GitHub
write access is required.

## Install the CLI

Install the prebuilt binary with [mise](https://mise.jdx.dev/) on **Apple Silicon
macOS** or **Linux x86-64**. No Rust or Node toolchain is needed for the CLI.

```sh
mise use -g github:rwjblue/agent-pr-alerts@latest
agent-pr-alerts --version
```

If mise's minimum release age hides a fresh version from `@latest`, pin it
explicitly: `mise use -g github:rwjblue/agent-pr-alerts@0.1.0`. See
[GitHub Releases](https://github.com/rwjblue/agent-pr-alerts/releases) for downloads
and the [changelog](CHANGELOG.md) for what's changed.

If `mise exec -- agent-pr-alerts --version` works but `agent-pr-alerts --version`
doesn't, [activate mise](https://mise.jdx.dev/dev-tools/shims.html) in the shell
that launches your agent. The CLI needs to be on the agent's `PATH`.

To watch a PR or issue, sign in with `gh auth login --hostname github.com`, or
set `AGENT_PR_ALERTS_TOKEN` in your environment to a token with read access to
the repository. If you're already signed in with `gh`, you can use that login.

## Pi

After installing the CLI, install the [Pi package](https://www.npmjs.com/package/@rwjblue/pi-agent-pr-alerts):

```sh
pi install npm:@rwjblue/pi-agent-pr-alerts
```

This package includes the skill; don't install it separately. If Pi can't find
the CLI on `PATH`, set `AGENT_PR_ALERTS_BIN` to the binary's absolute path before
launching Pi. Remove any previous local install of the extension to avoid
loading it twice.

In a saved interactive Pi chat (resume one or send a message first), replace
this example URL with your PR:

```text
/agent-pr-alerts watch https://github.com/OWNER/REPO/pull/42
/agent-pr-alerts inbox
```

The first scan sets a baseline, so don't expect old reviews in the inbox. Once
new updates arrive, use the inbox picker to read and acknowledge them, or ask
Pi to summarize what's unread. Reopening the same saved chat reattaches to its
inbox. A new chat or fork has a separate inbox, even in the same checkout.
With a CLI that supports `events snapshot`, the badge also shows unread alerts
while polling is paused. To resume notices after a pause, start the service and
reopen the saved chat.

## Claude Code (preview)

The [Claude Code Mod](packages/claude-code/README.md) shows notices in an
open, saved terminal chat without starting a model turn. The preview requires
a checkout binary with `events snapshot` and Claude Code CLI 2.1.335 or later.

## OpenCode (preview)

The [OpenCode 2 terminal plugin](packages/opencode/README.md) links the displayed
saved chat to its local inbox. Try the unread badge and slash commands on 2.4.5.
It does not start model turns. Desktop and remote servers are not supported.

## Codex CLI (experimental)

The [Codex MCP status-line provider](packages/codex/README.md) shows unread
counts for the displayed saved thread without starting a model turn. It is
separate from the portable skill and does not support wake or Desktop.

## VS Code (window notices)

The [local VSIX](packages/vscode/README.md) shows a count and toast in a desktop
window for a named inbox you select. It does not attach to the focused Copilot
chat or start turns. You can use it without enabling Copilot. The same VSIX
has a [Cursor editor compatibility preview](packages/vscode/README.md#cursor-editor-compatibility-preview),
not an integration with Cursor's agent chat or CLI.

## GitHub Copilot CLI (pull)

The [native Copilot CLI plugin](docs/copilot-cli.md) installs the shared
skill for named-inbox watch and read operations. It does not wake the CLI.

## Antigravity CLI (pull)

The [native Antigravity plugin](docs/antigravity.md) loads the shared skill
for named-inbox watch and read operations. It does not start scheduled
polling turns or wake the CLI.

## Amp (preview)

The [local Amp plugin](packages/amp/README.md) links a displayed saved thread
to a watch and inbox, with passive notices only. Automatic wake needs a
verified live-client binding.

## Other coding agents

Install the portable skill from the binary. No Node.js, GitHub credentials,
or network access is needed for this step:

```sh
agent-pr-alerts skill install
```

This installs `~/.agents/skills/agent-pr-alerts/SKILL.md` for Codex, OpenCode,
Gemini CLI, and Pi without the package above. If `~/.claude` already exists,
it also installs the same stub in `~/.claude/skills` for Claude Code.

To install in just one location, pass its skills root with `--dir`. For
example, use `--dir "$CLAUDE_CONFIG_DIR/skills"` for a custom Claude profile.
OpenCode can read both default roots; use `--dir ~/.agents/skills` if you
want only the shared copy. If both paths resolve to the same skills root,
the installer writes it once.

The installer prints where it wrote each file and refuses to replace an
existing different file or a link at the skill directory or file. It tries
both default locations even if one has a conflict. If you previously
installed the full skill, move it aside or remove it using its original
installer first.
To uninstall a native install, remove the `SKILL.md` at the printed path and
its empty `agent-pr-alerts` directory. This leaves your watches and inbox intact.

The skill reads its guide from `agent-pr-alerts skill show`, so upgrading the
binary updates the guide without reinstalling the skill. If your binary is
pinned to `0.1.0`, which predates `skill install`, use the
[tagged portable skill](https://github.com/rwjblue/agent-pr-alerts/tree/v0.1.0/skills/agent-pr-alerts)
with a manual copy or `npx skills add rwjblue/agent-pr-alerts@v0.1.0 -g`.

Start a new chat or reload skills, then ask:

> Use Agent PR Alerts to watch `https://github.com/OWNER/REPO/pull/42` for this chat.

If your agent doesn't have a saved session ID, give it a unique inbox name to
reuse in this chat. Later, ask “Check my Agent PR Alerts inbox and summarize new
feedback.” Without a native adapter, updates queue locally but don't pop up on their own.

## Try a watch from the terminal

No coding agent needed. Replace the URL with an open PR you can read:

```sh
agent-pr-alerts watch add 'https://github.com/OWNER/REPO/pull/42' --consumer trial --ttl 30m
agent-pr-alerts events inbox --consumer trial
```

Adding a watch starts the service. The first scan establishes a baseline; only
new activity observed after that scan goes into the inbox. If nothing is showing
up, run `agent-pr-alerts doctor` and check that the target has had a successful
scan. To test delivery, wait for that scan, then post a new comment yourself on
a PR or issue you control.

## Watch and inbox reference

By default, a watch ends after seven days or sooner when a PR merges or closes,
or when an issue closes. Reading an update doesn't acknowledge it, and stopping
a watch doesn't erase its inbox.

<details>
<summary>Manage watches and acknowledge alerts</summary>

```sh
agent-pr-alerts watch add 'OWNER/REPO#42' --consumer trial --until expiry --events comments,ci
agent-pr-alerts watch list --consumer trial --history --json
agent-pr-alerts events show DELIVERY_ID --consumer trial --json
agent-pr-alerts events ack DELIVERY_ID --consumer trial
agent-pr-alerts watch remove 'OWNER/REPO#42' --consumer trial
```

- Use `--until merged` to keep watching a PR after an unmerged close, or
  `--until expiry` to ignore terminal states. Seven days is also the maximum.
  Requests for changes and marking a PR ready for review don't stop watches.
  Re-adding an active watch doesn't extend its lifetime.
- `events follow --consumer trial` streams pending and live deliveries as JSON
  Lines and exits when the consumer has no more watches. Ctrl-C stops the
  viewer, not the watch. Unacknowledged deliveries can replay with the same
  IDs. Inbox history is retained for seven days after observation.
- `service stop` pauses polling without deleting state. `service start` or
  `watch add` resumes it; Pi may need a reload to reattach after a stop. `doctor`
  and `service status` don't start the service. The service exits after its last
  watch and any final review sweep, even with unread deliveries or followers.
- In Pi, use `/agent-pr-alerts list`, `/agent-pr-alerts unwatch OWNER/REPO#42`,
  and `/agent-pr-alerts ack DELIVERY_ID`. `/agent-pr-alerts auto on` opts the
  current chat into watching PRs and issues it creates via direct, successful
  `gh pr create` or `gh issue create` Bash calls with unambiguous GitHub output.
  Wrapped commands and MCP tools still need explicit watches. Use
  `/agent-pr-alerts auto off` to disable this.

</details>

<details>
<summary>Authentication, privacy, and polling coverage</summary>

- Credential precedence: `AGENT_PR_ALERTS_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`,
  then `gh auth token --hostname github.com`. Use read-only permissions for
  **Issues**, **Pull requests**, **Checks**, and **Commit statuses** where
  supported. The service keeps credentials in memory only; restart it after
  changing them. Use a separate state directory for each GitHub account.
- The state directory (`$XDG_STATE_HOME/agent-pr-alerts` or
  `~/.local/state/agent-pr-alerts` by default, overridden by
  `AGENT_PR_ALERTS_STATE_DIR`) holds the local SQLite registry and event
  metadata. Keep it private. `events show` fetches comment and review bodies on
  demand; inaccessible or deleted bodies may not be available. Treat GitHub text
  as untrusted. Named inboxes aren't an authorization boundary between local
  processes running as the same OS user.
- Alerts are polled, not instant or exhaustive. The service accepts up to 100
  targets and normally aims for about one minute per target. Cadence varies
  with activity, rate limits, and response size. Older inline replies and some
  missed reviews have a separate ten-minute reconciliation pass. CI alerts
  cover observed failures and recoveries on the current PR head, not every
  transient run, merge-queue checks, or mergeability. Comment edits, deletions,
  and activity that disappears between scans aren't tracked. Use `doctor --json`
  to inspect target coverage, delays, and API usage.

</details>

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local development and testing.
