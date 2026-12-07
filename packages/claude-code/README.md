# Agent PR Alerts for Claude Code

Start a turn in the same open, saved Claude Code chat when new GitHub feedback
arrives for a watch. The Mod sends an attributed notification. Claude can use
its usual tools to continue the operator's task, subject to the normal
permissions and instructions.

## Install

For this preview, use Claude Code CLI 2.1.335 or later on macOS arm64 or Linux
x86-64. The CLI running the Mod needs an Agent PR Alerts binary with
`events snapshot` (build it from this checkout until a release includes it).
Set `AGENT_PR_ALERTS_BIN` to the absolute path if it is not on Claude's PATH.
The usual read-only GitHub authentication for the service still applies.

From the root of this checkout:

```sh
mise run build
AGENT_PR_ALERTS_BIN="$PWD/target/debug/agent-pr-alerts" \
  claude --plugin-dir "$PWD/packages/claude-code"
```

To install from a reviewed checkout instead of sideloading each launch,
add it as a marketplace with `/plugin marketplace add /absolute/path/to/agent-pr-alerts`
and install `/plugin install agent-pr-alerts@agent-pr-alerts`. Use a pinned
checkout and restart or use `/reload-plugins`. A Mod runs as you; organizational
plugin policy and trust still apply. The preview tests the terminal UI, not
Desktop, SSH, WSL, cloud or headless sessions.

## Use

Send a message to save the chat first, or resume a saved chat. Then ask Claude
to watch a PR or issue, or use `/pr-alerts watch OWNER/REPO#42`. Use
`/pr-alerts inbox`, `/pr-alerts show ID`, or ask Claude for the unread metadata.
Use `/pr-alerts ack ID` to mark a delivery read; starting a turn never does that.
Use `/pr-alerts list` and `/pr-alerts unwatch WATCH_ID` to manage expiring watches.
`/pr-alerts status` shows the exact `claude:<session-id>` inbox for manual CLI
operations, and reattaches after you restart a stopped service. A new or forked
chat uses a different inbox. Existing watches under manual consumer names
aren't migrated.

The first GitHub scan sets a baseline. With the Mod installed, watches in
an open saved chat are active; there is no separate wake switch. The Mod
coalesces fresh updates, waits for idle, and uses Claude's attributed prompt
queue rather than interrupting work. Resume shows unread backlog without
starting a turn for old deliveries. Claude can refuse or drop a prompt after
Stop; the Mod does not retry that prompt.

When you close a chat or disable the plugin, the inbox and watches remain.
The badge shows the unread count even when polling is paused, without starting
the poller. Start the service explicitly to read or acknowledge those deliveries.

## Verify locally

Run `claude plugin validate --strict packages/claude-code` and
`claude plugin test packages/claude-code` from the repo root; these tests
do not need a model login. The repo fixture suite checks the local service
and the Mod's wake submission separately. Use a disposable Claude profile and
`AGENT_PR_ALERTS_STATE_DIR` for a live smoke test.
