# Agent PR Alerts for VS Code

Get a status item and a toast while a GitHub PR or issue is being watched.
The extension binds to a **local editor window**, not a Copilot chat. It
does not insert into the transcript, read prompts, or request a model turn.
A window reload or close disconnects the live receiver, not its watches.

## Try from source

Build the CLI with `events snapshot`. From this directory, use
`npx @vscode/vsce@4.1.1 package --no-dependencies --skip-license`, then install the VSIX in a disposable
profile with `code --user-data-dir DIR --extensions-dir EXT --install-extension FILE.vsix`.
Open a window with the same flags. If the extension host doesn't have the
CLI on PATH, set `AGENT_PR_ALERTS_BIN` to the absolute binary path in the
environment that launches the editor. No VS Code settings override the
binary path.

1. Run **PR Alerts: Select Window Inbox** and enter an exact `--consumer`
   name. Use distinct names in two windows (even in the same folder) to
   isolate each inbox. Deliberately choosing the same name shares read state.
2. **PR Alerts: Watch a PR or Issue** registers a target in that inbox. The
   initial GitHub scan sets a baseline. Updates add to the unread count and
   display a toast without requiring Copilot.
3. **PR Alerts: Open Inbox** shows metadata. Dismissing the picker or notice
   leaves the item unread; choose **Mark Read** to acknowledge it explicitly.
4. **PR Alerts: Stop a Watch** and **PR Alerts: Disconnect Window Inbox** do
   not delete the inbox. Reselect the name to see backlog in a later window.

The local VSIX is for desktop VS Code on macOS/Linux with the matching CLI.
SSH, WSL, dev containers and web are not supported. Uninstalling the
extension leaves the local service and inboxes intact.

## Cursor editor (compatibility preview)

Use the **same VSIX** in a desktop Cursor build that exposes the VS Code
extension host. There is no separate Cursor release or Agent Plugin to
install. Run `sh verify-cursor.sh FILE.vsix` from this directory to verify
installation and listing in a disposable profile. If the shell command
isn't named `cursor`, pass its absolute path as `CURSOR_BIN`. The verifier
does not open the editor or test notifications.

In a disposable local editor window, follow the same command-palette
steps above. This preview has not been runtime-tested on Cursor. The
extension does not attach to Composer, the Agents Window, or the Cursor
or Grok CLI. If your build lacks a compatible extension host, use
`agent-pr-alerts events follow --consumer NAME` in a separate terminal.
