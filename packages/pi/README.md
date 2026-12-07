# Agent PR Alerts for Pi

Watch GitHub PRs, issues, and commit CI from Pi. Each saved chat has its own
durable inbox for comments, reviews, and CI alerts.

```sh
mise use -g github:rwjblue/agent-pr-alerts@latest
pi install npm:@rwjblue/pi-agent-pr-alerts
```

The native CLI is installed separately. Keep it on Pi's PATH or set
`AGENT_PR_ALERTS_BIN` to its absolute path. Then use
`/agent-pr-alerts watch https://github.com/OWNER/REPO/pull/42` in a saved Pi
chat. Use a commit URL for commit CI, or append `--merge-commit` to watch an
already-merged PR's landing commit. Commit alerts need a CLI version that
supports commit watches. See the
[project README](https://github.com/rwjblue/agent-pr-alerts#pi) for
compatibility, authentication and usage.
