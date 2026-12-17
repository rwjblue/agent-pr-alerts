# Agent PR Alerts for Pi

Watch GitHub PRs, issues, and commit CI from Pi. Each saved chat has its own
durable inbox and can wake for fresh GitHub feedback.

```sh
mise use -g github:rwjblue/agent-pr-alerts@latest
pi install npm:@rwjblue/pi-agent-pr-alerts
```

The native CLI is installed separately. Keep it on Pi's PATH or set
`AGENT_PR_ALERTS_BIN` to its absolute path. Then use
`/agent-pr-alerts watch https://github.com/OWNER/REPO/pull/42` in a saved Pi
chat. Use a commit URL for commit CI, or append `--merge-commit` to watch an
already-merged PR's landing commit. Use CLI 0.1.3 or later for commit watches
and for wake, which requires `events snapshot`. Default PR watches also
receive confirmed merge conflicts with a CLI that supports them. If an older
daemon is still running after a CLI upgrade, run `agent-pr-alerts service stop`
and `agent-pr-alerts service start` with the updated CLI.

New PRs created in a saved chat are watched by default when Pi recognizes the
successful create result. This covers `gh pr create`, `gh api` REST creates,
and GitHub MCP `create_pull_request`, including calls through codemode. Use
`/agent-pr-alerts auto off` to opt out for this chat, or launch Pi with
`AGENT_PR_ALERTS_AUTO_WATCH=off` to opt out by default. `auto on` also includes
`gh issue create`; `auto default` restores the launch default. Use an explicit
watch for other creation paths. Opting out doesn't remove existing watches.

A watch gets the [default groups for its target](https://github.com/rwjblue/agent-pr-alerts#default-event-groups).
To narrow a PR watch, append `--events ci`, or pass `events: ["ci"]` to
`agent_pr_watch`. With an up-to-date CLI, re-add an active watch with a filter
to change what it delivers, or use `all` by itself to restore the defaults.
Omit the filter to keep the current groups. The watch's expiry and existing
alerts stay the same. Auto-watch uses defaults for new watches.

When the first unread page is full, pass its last delivery ID as
`after_delivery_id` to `agent_pr_inbox` to see more without acknowledging
older deliveries. Paging requires an up-to-date CLI; older CLIs can still list
the first page.

Each watch in an open saved chat is active. Alerts waits while a prompt it
has seen is being prepared or Pi reports a turn, queued message, editor draft,
or prompt dialog. Stopping a turn pauses wakes until your next prompt or a
new watch. Reopening a chat shows unread backlog without starting a turn for it. When multiple chats share a consumer,
only one eligible chat wakes for a delivery. A busy chat or a chat showing
only backlog doesn't prevent another eligible chat from waking.
A chat can suppress an echo when it verifies a comment it posted for that
consumer. Another chat sharing the consumer may still wake for the comment.

Pi does not let Alerts see an input while an earlier extension's input handler
is still running. A wake can start in that window, and Pi may reject the original
prompt. When you control extension order, load Alerts before extensions with
asynchronous input handlers. If Pi rejects a prompt, resubmit it after the wake
turn. For manual-only alerts, use the native CLI without loading the Pi extension.

If you change a live chat to a different inbox, Pi pauses alert tools and
automatic wakes for that chat. A prompt may have been submitted for the old
inbox before this extension saw it. `/agent-pr-alerts` commands still use the
newly selected inbox immediately. Close and reopen the saved chat to use the
new inbox from the agent; `/reload` does not clear the pause. Send a message
before selecting a consumer in a brand-new chat so Pi can save the choice.
A fresh project chat can use its registered inbox without this pause.

If the alert state directory changes while Pi is open, including through a
redirected symlink, close and reopen the chat before using tools or wakes in
the new profile. Avoid redirecting an active profile while a CLI operation
is in progress; a check between CLI calls cannot stop a running process. Batch
acknowledgement stops before continuing in another profile and reports any
confirmed IDs; inspect the inbox before retrying.

### Wake recovery

A wake is checkpointed only when its notice is still present at Pi's
`before_provider_request` hook, after context transformations. This checks
that the notice made it into the request at that boundary, not that the model
received it. If Pi cannot confirm a triggering wake, other chats sharing the
inbox do not retry the same feedback, even after reopening. The chat that
attempted the wake can show a one-time warning. Use `/agent-pr-alerts inbox`
to review unread feedback manually. Later, genuinely new unread feedback
can still wake a chat.

Wakes resume after Pi finishes a user turn and delivers its queued messages.
If Pi shows **wakes waiting for prompt** or **send a new prompt to resume
wakes** after a prompt failed to start, inputs overlapped, or you withdrew a
queued message, send a new prompt that reaches a user turn. If Pi reports
**waiting for overlapping prompts** and a prompt never starts, close and
reopen the chat to resume automatic wakes. Reading the inbox manually still
works.

If Pi reports that an interrupted wake needs recovery, a `pi-wake-*.pending`
file could not be finished, so automatic wakes stop for that inbox rather
than replay a notice. You can still read and acknowledge feedback manually.
Fix any problem writing to the alert state directory, close all Pi chats
using that profile, then remove only the reported `.pending` file and reopen
Pi. Existing unread feedback remains available without replaying it.

If Pi reports that alert polling stopped after repeated errors, run
`agent-pr-alerts doctor`, check Pi's access to the alert state directory,
and reopen Pi.

Close Pi and stop all other database users before restoring a backup. Batch
acknowledgement does not make a concurrent restore safe. After restoring,
remove the `pi-wake-*.cursor` and `pi-wake-*.pending` files from the restored
profile's state directory before restarting Pi, even if restoring the database
in place. The same file can still have checkpoints that refer to deliveries
newer than the backup. Do not remove SQLite `-wal`/`-shm` sidecars or lease
files. See the
[offline recovery procedure](https://github.com/rwjblue/agent-pr-alerts/blob/main/docs/architecture.md#migration-and-recovery).

### Agent Wake cutover

When a consumer has been cut over to Agent Wake (`agent-pr-alerts wake cutover --consumer <CONSUMER>`), Pi delegates wake leasing, readiness deferral, confirmation, and Stop handling to `agent-wake` instead of creating local `pi-wake-*` files, while continuing to read and acknowledge feedback through `agent-pr-alerts` (`watch.sqlite3`). If `agent-wake` is temporarily unavailable, automatic wakes pause safely without falling back to legacy wake files, while inbox tools and commands keep working.

Use `/agent-pr-alerts wake status` to inspect the active wake authority and Agent Wake lease state, or `/agent-pr-alerts wake recover <attempt_id> dismiss|retry [--verified-old-sender-stopped]` to resolve an interrupted wake attempt. To return a consumer to local Agent PR Alerts wakes (even offline), run `agent-pr-alerts wake rollback --consumer <CONSUMER>` (or `--all`). See [Agent Wake integration](https://github.com/rwjblue/agent-pr-alerts/blob/main/docs/wake-export.md) for the full compatibility and rollback matrix.

GitHub bundles always contain a Pi tarball, but not every bundle publishes to
npm. You can keep using the current npm package when updating the CLI. See the
[project README](https://github.com/rwjblue/agent-pr-alerts#pi) for compatibility,
authentication, and usage.
