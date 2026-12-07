# Agent PR Alerts for local Amp (preview)

The Amp plugin uses a saved thread's own `amp:<thread-id>` inbox. It can show
passive unread notices for the current thread and add or read watches from
the command palette. No model turn is required for these operations.

In a disposable Amp configuration, copy `index.ts` into the user plugin
directory (as `agent-pr-alerts/index.ts`). See [Amp plugin
locations](https://ampcode.com/docs/customize/plugins) for the directory
your CLI reads. Put a local `agent-pr-alerts` binary with `events snapshot`
on the CLI's PATH, or use the absolute `AGENT_PR_ALERTS_BIN` override.
Open a saved thread and use **PR Alerts: Watch a PR or issue** and
**PR Alerts: Open inbox**. A selected delivery remains unread unless you
confirm **Mark Read**. Switching threads or unloading the plugin ends
the binding; reopening shows unread backlog. This does not run on a
remote executor, Orb, or runner.

The adapter typechecks against the Amp plugin API build
`0.0.0-20261207001343-g138d65e`. CLI `0.0.1796601654-g6f91b4` installed in a
scratch profile, but its plugin loader could not connect to Amp; actual idle
TUI delivery remains unverified.

## Wake spike

Amp exposes `thread.state.get()` and `appendUserMessage` with
`steer: false`. That can address a stored thread, but a thread state of
`idle` does not establish that a particular live TUI still displays it.
Amp's executor attachment observable is explicitly internal, and
`appendUserMessage` is a user-message API, not an attributed synthetic
model turn. No opt-in automatic wake is shipped here until the
client/thread lifetime and non-steering behavior can be demonstrated
with two real views, switching/closing a view, and Stop.
