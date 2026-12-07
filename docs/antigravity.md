# Agent PR Alerts for Antigravity CLI

Install the local `agent-pr-alerts` binary and sign in to GitHub with read
access. In a scratch Antigravity CLI profile, from the root of a checkout:

```sh
agy plugin validate "$PWD"
agy plugin install "$PWD"
```

The native plugin packages the same portable skill as the standalone CLI.
Use `/agent-pr-alerts` or ask it to watch a specific PR or issue and choose a
named inbox. Give that same name when checking your inbox again; it isn't
tied to this Antigravity conversation. Don't install a duplicate standalone
skill into the same profile.

This is **pull-only** for the local CLI. It does not start a schedule,
use remote control, or wake an idle chat. Antigravity's `/schedule` can start
a model turn on a timer, but it is not triggered by a local inbox event.
Legacy Gemini CLI installations can use the portable skill directly.
