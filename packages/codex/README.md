# Agent PR Alerts for Codex CLI (experimental badge)

The stock terminal UI can show a count for the displayed saved thread with its
**Custom status line** feature (contract from CLI 0.174.0). This is a passive
footer, not a transcript notification or a model wake. Desktop and unconfigured
terminal sessions still use the portable skill.

Build `agent-pr-alerts` from this checkout (with `events snapshot`) and put it
on the app-server's PATH, or set `AGENT_PR_ALERTS_BIN` to its absolute path.

In a scratch `CODEX_HOME`, register the local MCP provider on the same machine:

```sh
codex mcp add pr-alerts-status -- node /absolute/path/packages/codex/statusline.mjs
```

Enable **Custom status line** in `/experimental`, restart, start or resume a
saved conversation, and choose **Agent PR Alerts** under the status-line
provider picker in `/statusline`. The footer only counts one inbox. Get the
thread ID from `/status`; substitute that exact ID in these commands or tell
the portable skill to use this named inbox:

```sh
agent-pr-alerts watch add OWNER/REPO#42 --consumer codex:THREAD_ID
agent-pr-alerts events inbox --consumer codex:THREAD_ID
agent-pr-alerts events ack DELIVERY_ID --consumer codex:THREAD_ID
```

The server does not redirect a watch from an existing named inbox. Each
displayed thread has its own count; switch back or reopen it to see unread
updates. Counts refresh asynchronously, so they can lag a few seconds; the
provider doesn't start a stopped PR alert service. Remove the MCP entry with
`codex mcp remove pr-alerts-status`; doing so leaves watches and inboxes intact.

## Why there is no Codex wake sidecar

Codex 0.174.0 documents connecting the TUI and another client to the same
app-server over a private Unix socket. That solves transport, not admission:
[the pinned `turn/start` implementation](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/app-server/src/request_processors/turn_processor.rs)
calls `start_or_steer_turn`. Checking that a thread is idle first would still
let a racing human turn receive the unsolicited text. There is no atomic
idle-only or queue-only contract on this API. Do not substitute `turn/steer`,
keystroke injection, or headless resume. The managed wake spike stops at
this source gate; a future host admission API can reopen it.
