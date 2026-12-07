# Agent PR Alerts for Pi

Watch GitHub PRs and issues and get comments, reviews, and CI alerts in the
Pi chat that asked to watch them. Each saved chat has its own durable inbox.

```sh
mise use -g github:rwjblue/agent-pr-alerts@latest
pi install npm:@rwjblue/pi-agent-pr-alerts
```

The native CLI is installed separately. Keep it on Pi's PATH or set
`AGENT_PR_ALERTS_BIN` to its absolute path. Then use
`/agent-pr-alerts watch https://github.com/OWNER/REPO/pull/42` in a saved Pi
chat. See the [project README](https://github.com/rwjblue/agent-pr-alerts#pi)
for authentication and usage.
