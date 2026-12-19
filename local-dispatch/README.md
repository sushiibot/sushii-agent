# Local dispatch

Lets the owner hand work from Discord to T3 Code on their own machine. Reply to a message (for
example a bot error) with `@sushii fix this`. The agent calls
`dispatch_local_task`. The bot DMs the owner a JSON preview of the exact project, title and prompt.
Review it before choosing **Approve local task**. The run uses the local T3 project's permissions. A worktree separates edits but does not sandbox the process. Its final reply goes to the originating Discord thread, where others may see it.

Each approval applies to one task. Rejecting, stopping the turn, closing DMs or letting the
two-minute approval expire leaves the task out of the queue. If DMs are blocked, enable them
for the bot and ask again.

The daemon keeps one outbound WebSocket to `/local-dispatch` on the MCP bridge port, so the
machine needs no open ports. Tasks dispatched while it is offline wait in `local_tasks` and start
when it reconnects.

## Server

Set `LOCAL_DISPATCH_TOKEN` on sushii-agent. Without it, the route and the tool are both absent.
Only the Discord owner sees the tool. Route this exact path through the Tailscale entrypoint and exclude it from public routing.

## Daemon

Needs a running T3 Code service, Node 24 and `bun install` in this checkout. The systemd example uses mise's Node 24 installation. Set `tailnetIp` to the server’s Tailscale IPv4 address in the local config if the URL normally resolves to the public address. TLS still verifies the original hostname.

```bash
umask 077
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

## T3 Code connection

Run `bun local-dispatch/login.ts` on the desktop and open the printed loopback link within 15 minutes.
Approve the T3 orchestration read and operate grant. Only the desktop stores the credential.
The next task uses the MCP endpoint on port 3773 automatically. Repeat login if the grant expires.
This is separate from approving each individual task in Discord.

Without a token file the daemon uses the installed `t3 thread start` CLI. An MCP error never
triggers a second launch through the CLI. Both paths use the configured base ref (default HEAD)
for new worktrees. The daemon reports a failure if it restarts mid-run or cannot confirm the
result within 45 minutes. Check T3 Code before retrying because the session may still be running.

## Using it in Discord

Reply to a bug report with “Can you debug this?” or “Reproduce this and add a regression test.”
New sessions have a `[Sushii]` prefix. The owner can ask “How’s that fix going?” to check the
last recorded task status in the same conversation. This checks the dispatch queue without
reading the T3 transcript. No approval is needed for a status check.

“Try another approach” requires a fresh DM approval and continues the latest completed MCP
task here. The desktop keeps the last project, session and run IDs for up to 512 conversation
bindings. It refuses a missing binding, a different project, or a session with a newer run.
If the session needs input, continue in T3 Code. Anyone who can read the original Discord thread
can see the returned summary. Review the destination and prompt before approving.
