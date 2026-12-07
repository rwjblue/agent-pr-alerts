# Agent PR Alerts for GitHub Copilot CLI

This native plugin packages the existing portable skill. It is **pull-only**:
Copilot can register a watch and read a named local inbox during a turn. It
does not create a background shell job, publish notifications to the TUI,
or start another model turn. For window notices in VS Code, use the
[separate VSIX](../packages/vscode/README.md).

Install the `agent-pr-alerts` CLI on the PATH and sign in to GitHub with
read access. From a checkout of this repository:

```sh
copilot plugin marketplace add "$PWD"
copilot plugin install agent-pr-alerts@agent-pr-alerts-copilot
```

To try it without installing a plugin, start `copilot --plugin-dir "$PWD"`.
Ask Copilot to watch a specific PR using an explicitly named inbox (for
example, `release-notes`). Keep using that same name when asking about
updates. The plugin does not bind to Copilot's saved-chat identity or move
an existing watch. Avoid loading a second copy of the skill if you
already installed it separately. Uninstalling the plugin doesn't remove
your watches or inbox. If your organization blocks local plugins, use
the documented portable skill or the CLI directly.
