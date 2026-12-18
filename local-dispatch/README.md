# Local dispatch

Lets the owner hand work from Discord to T3 Code on their own machine. Reply to a message (for
example a failed Sonarr notification) with `@sushii fix this`. The agent calls
`dispatch_local_task`. The bot DMs the owner a JSON preview of the exact project, title and prompt.
Review it before choosing **Approve local task**. Approval gives T3 Code full access on the local
machine. Its final reply goes to the originating Discord thread, where others may see it.

Each approval applies to one task. Rejecting, stopping the turn, closing DMs or letting the
two-minute approval expire leaves the task out of the queue. If DMs are blocked, enable them
for the bot and ask again.

The daemon keeps one outbound WebSocket to `/local-dispatch` on the MCP bridge port, so the
machine needs no open ports. Tasks dispatched while it is offline wait in `local_tasks` and start
when it reconnects.

## Server

Set `LOCAL_DISPATCH_TOKEN` on sushii-agent. Without it, the route and the tool are both absent.
Only the owner principal sees the tool.

## Daemon

Needs `t3` (T3 Code running) and `bun install` in this checkout.

```bash
mkdir -p ~/.config/sushii-local-dispatch
cp local-dispatch/config.example.json ~/.config/sushii-local-dispatch/config.json   # then edit projects
printf '%s' "$LOCAL_DISPATCH_TOKEN" > ~/.config/sushii-local-dispatch/token && chmod 600 ~/.config/sushii-local-dispatch/token
cp local-dispatch/sushii-local-dispatch.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now sushii-local-dispatch
journalctl --user -u sushii-local-dispatch -f
```

Every project path must already be a T3 Code project (`t3 project add <path>`). The `about` text
is what the agent reads to pick a project, so name the services each one owns. Set
`"worktree": false` for ops repos where the fix should land in the live checkout.

Each task runs `t3 thread start <path> - --title <title> [--worktree HEAD] --wait --json`. If
the daemon restarts during a run, the T3 thread keeps going but the task is reported as failed,
with the thread title so you can find it in T3 Code.
