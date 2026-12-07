# Agent PR Alerts for OpenCode (preview)

The OpenCode 2.4.5 terminal plugin starts a turn in the displayed saved chat
when fresh GitHub feedback arrives. It uses the local `agent-pr-alerts` inbox
`opencode:<session-id>`. OpenCode 1, Desktop, remote servers and background tabs
are outside this preview.

## Try in a scratch profile

Build the CLI from this checkout (it must support `events snapshot`). From
`packages/opencode`, run `npm pack`, extract the tarball, and add its **absolute
package directory** to OpenCode's config:

```json
{ "plugins": ["/absolute/path/to/extracted/package"] }
```

This is a **local directory artifact**, not a published npm install. OpenCode's
local plugin loader supplies its server SDK and TUI runtime; do not install
SDK dependencies into the extracted directory. Launch the local server with
the CLI on its PATH, or set `AGENT_PR_ALERTS_BIN=/absolute/path/to/agent-pr-alerts`.
For isolated testing use disposable HOME, XDG config/data/state/cache paths,
alert state, and `opencode --standalone`. Don't configure two copies.

In a saved chat:

- `/pr-alerts watch OWNER/REPO#42` registers an exact PR or issue (a GitHub URL
  works too). The first scan establishes the baseline.
- `/pr-alerts inbox` reads delivery IDs, kinds and GitHub links.
- `/pr-alerts ack ID` marks a delivery read; `list` shows watch IDs and
  `unwatch ID` stops a watch without discarding alerts.
- The model can use `agent_pr_watch` and `agent_pr_inbox` during a user turn.

Watches in the displayed chat are active; there's no separate wake switch.
A turn starts through OpenCode's attributed synthetic queue, not keystrokes or
a steering message. The agent keeps its usual tools and permissions and follows
the operator's instructions. An update that races manual input may already be
in the host queue; leaving the chat stops new submissions.

The badge reads a metadata-only snapshot every four seconds when healthy and
shows the paused count without reviving polling. Resume establishes a new
baseline; older unread items don't start another turn. New sessions and forks
use separate inboxes. To move a watch from an old named inbox, register it here explicitly;
the plugin doesn't migrate watches or deliveries.

## Development

`mise run opencode:check` uses a separate lockfile for typechecking and fixtures.
The SDK and JSX peers are dev-only, excluded from the packed runtime, and not
installed by the root Pi packaging workflow. Overrides pin patched
`cross-spawn` and `tar` for the isolated developer install. These overrides do
not affect OpenCode's own shipped dependencies. The artifact is private until
an npm distribution path is independently verified.
