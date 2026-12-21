# sushii-agent

AI agent community bot for Discord, Slack and buzz. Mention it with a plain-English question. It
runs a tool-calling agent against a local message cache and the platform's API, then posts an
answer. Follow-ups in the same thread continue the conversation.

```
@sushii-agent has user 123456789 been causing problems recently?
@sushii-agent show me what was said in #general around that deleted message
@sushii-agent what channels does this user post in most?
```

The personal agent lives in [sushiibot/omakase](https://github.com/sushiibot/omakase).

## Features

- **Discord diagrams**: Ask for a flowchart, sequence, class, state, or ER diagram. The bot renders
  up to three fenced `mermaid` blocks per reply locally as inline PNGs using beautiful-mermaid.
  Grant Attach Files and install DejaVu Sans (included in Docker). Unsupported diagram types,
  oversized blocks and rendering failures fall back to source.
- **Message cache**: Discord messages in SQLite with FTS5 search, retained for at most 30 days.
- **Thread conversations**: each thread is its own session and survives restarts.
- **Per-team config**: one process serves many Discord guilds, Slack workspaces and buzz relays.
- **Modules** per Discord guild (`enabledModules`):
  - `moderation`: the auto-mod flow, triggered by pinging `modRoleId`, can time out members,
    delete messages and post an alert.
  - `screening`: checks new members.
  - `ops-triage`: Grafana and Linear tools.
  - `mcp`: sushii MCP tools.
  - `server-actions` (opt-in): the agent drafts channel, permission, role, AutoMod and server
    setting changes and posts them as one approval card. Nothing changes until someone with the
    required permissions approves it.
- **Wiki sync**: summarizes channel history into a git-backed wiki on a schedule.
- **MCP server**: exposes tools to external MCP clients over HTTP with Discord OAuth.
- **Provider-agnostic**: any OpenAI-compatible API (Anthropic, OpenRouter, local).

## Setup

**Prerequisites:** [Bun](https://bun.sh) and a Discord bot token with the **Server Members**
privileged intent. Turn on **Message Content** once it is approved (see `DISCORD_MESSAGE_CONTENT`).
Bot permissions: Read Messages, Send Messages, Create/Send in Threads, Read Message History. The
`moderation` module also needs Moderate Members (timeouts), Manage Messages (deletes), View Audit
Log and Manage Server (AutoMod rules). The `server-actions` module needs Manage Channels and
Manage Roles, plus Manage Server for AutoMod rules and server settings.

```bash
bun install
cp .env.example .env               # fill in DISCORD_BOT_TOKEN and OPENAI_API_KEY
cp teams.example.json teams.json   # replace the IDs with your own
bun src/index.ts
```

To find IDs, turn on Developer Mode (Settings → Advanced), then right-click a server, user or
channel and copy its ID.

## Configuration reference

| Variable | Required | Default | Description |
|---|---|---|---|
| `DISCORD_BOT_TOKEN` | yes | — | Bot token from the Discord Developer Portal |
| `OPENAI_API_KEY` | yes | — | API key for your LLM provider |
| `OPENAI_BASE_URL` | no | `https://openrouter.ai/api/v1` | OpenAI-compatible endpoint |
| `OPENAI_MODEL` | no | `openai/gpt-6-luna` | Chat model with tool calling |
| `OPENAI_CONTEXT_LIMIT` | no | `200000` | Working context budget in tokens |
| `DREAM_MODEL` | no | `deepseek/deepseek-v4.1-flash-1214` | Background moderator workflow review |
| `COMPACTION_MODEL` | no | Chat model | Summaries and Discord thread titles |
| `DATABASE_PATH` | no | `./data/sushii-agent.db` | SQLite path |
| `DISCORD_MESSAGE_CONTENT` | no | `false` | Set `true` once the Message Content intent is approved. When off, Discord can still supply mentions and permitted REST history. Message caching, Discord wiki sync, server auto-scan, screening and the auto-mod trigger are off |
| `TEAMS_PATH` | no | `./teams.json` | Team config, the only source of per-space configuration. A missing file means nothing is configured |
| `PRINCIPALS_PATH` | no | `./principals.json` | Cross-platform identity registry. A missing file means none |
| `OWNER_DISCORD_ID` | no | — | Creates a single owner principal when the registry is empty |

Optional integrations (see `src/config.ts`):

- Slack: `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`
- buzz: `BUZZ_PRIVATE_KEY`, `BUZZ_RELAY_URL`, `BUZZ_AUTH_TAG`, `BUZZ_DISPLAY_NAME`, `BUZZ_AVATAR_URL`
- Wiki sync: `WIKI_SYNC_REPO_URL`, `WIKI_SYNC_HTTPS_TOKEN` (or `WIKI_SYNC_SSH_PRIVATE_KEY_B64`, read by
  the Docker entrypoint), other `WIKI_SYNC_*` tuning
- sushii MCP tools: `SUSHII_MCP_URL`, `SUSHII_MCP_TOKEN`
- Ops triage: `GRAFANA_BASE_URL`, `GRAFANA_API_TOKEN`, `LINEAR_API_KEY`, `LINEAR_TEAM_ID`
- MCP server (always listens on `MCP_BRIDGE_PORT`, default `8787`): OAuth needs `DISCORD_OAUTH_CLIENT_ID`,
  `DISCORD_OAUTH_CLIENT_SECRET`, `DISCORD_OAUTH_REDIRECT_URI`
- Local dispatch to the owner's T3 Code: `LOCAL_DISPATCH_TOKEN` (see [`local-dispatch/`](local-dispatch/README.md))
- Web search: `EXA_API_KEY`
- Telemetry: `OTEL_EXPORTER_OTLP_ENDPOINT`

### Optional sandbox subagent

Merge [docker-compose.sandbox.yml](docker-compose.sandbox.yml) into the bot's Compose project
and set `SANDBOX_SOCKET_PATH=/ipc/sandbox.sock` on the bot to enable `sandbox_agent` for
conversations on Discord, Slack, and Buzz. Auto-mod and background scans never receive it.
Leave it unset to disable the tool. The bot needs access to the socket
(default `0660`, root group). Keep bot credentials and all other mounts out of the sidecar.

Pi runs in the bot process and sends selected file content to the configured model.
`SANDBOX_MODEL` must support images and tool calls. It defaults to `WIKI_SYNC_MODEL`.
The default context window is `SANDBOX_CONTEXT_LIMIT=200000` tokens, with up to
`SANDBOX_MAX_OUTPUT_TOKENS=16384` tokens per reply. The bot admits one sandbox session per space.
`SANDBOX_MAX_CONCURRENT=1` matches the single workspace available on each sidecar.
Other spaces queue before downloading attachments. The five-minute session timer
starts once the workspace is ready. Keep the sidecar in its own PID and IPC namespaces
with Bun as PID 1 so cleanup can kill and reap all remaining workers.

Call `sandbox_agent` with a `task` to run scripts, process logs, analyze data, or inspect
documents and images in an isolated Linux workspace without network access. Optionally
include inline text `files` with `name` and `content`. On Discord, `attachments` can also
specify a `channel_id`, `message_id`, and optional list of exact `names`. The sandbox stages
inputs under generated names in `/work/in/`. Across the session, both sources share a
limit of five files, 25 MB each and 50 MB total.

The default action, `run`, starts a session, steers a running task, or follows up using
the same conversation and workspace. Use `check` to wait for results and `stop` to cancel
and release the workspace. Wait until the subagent is idle to add files. Sessions close
automatically when the parent turn ends or a session limit is reached.

### Models and troubleshooting

The chat client now honors `OPENAI_BASE_URL`. Check existing overrides before upgrading. The
default uses OpenRouter and restricts routing to providers that deny data collection. A custom
chat endpoint needs its own matching key, model ID and data policy. Screening and wiki sync
also use this URL and rely on OpenRouter-specific features.

Run `bun scripts/eval-models.ts` to compare Luna with DeepSeek V4.1 Flash 1214. This sends
five synthetic tasks per model to the configured endpoint and incurs token charges. It never
reads production conversations or executes live tools. For seven synthetic Discord tasks per
model, including direct images and image retrieval, run `bun scripts/eval-discord.ts`. This
also makes paid calls and uses mock tools. See [the audit](AGENT_AUDIT.md).

When Discord Message Content is disabled, mention the bot directly and paste or forward the
relevant excerpt if Discord hides the original. With telemetry enabled, inspect `discord.message`
for context availability and `execute_tool` for tool names, durations and exceptions. An
`agent-empty-recovery` generation means the initial completion had no visible answer.

### teams.json

Each entry groups a team's spaces (Discord guild, Slack workspace, buzz relay) with its wiki,
Linear scoping, trusted members and per-space settings. See
[`teams.example.json`](teams.example.json) for a full entry.

- `wiki.wikiId` names the team's wiki. A space feeds it (`wiki: "source"`) or reads it
  (`wiki: "read"`). Only these two fields control wiki participation.
- `discord` is allowed only on a `surface: "discord"` space and takes the `GuildConfig` shape
  (`allowedRoles` required). Set `statusChannelId` on the space itself, not inside `discord`.
- `buzz.avatarUrl` is allowed only on a `surface: "buzz"` space and overrides `BUZZ_AVATAR_URL`.
- `linear.apiKeyEnv` names the env var that holds the team's Linear API key.
- `trustSpaceMembers`: see [Permissions](#permissions).

## Permissions

Two independent layers.

**Entry gate: who can trigger the bot.** Discord guilds are public, so only a member with one of
the guild's `allowedRoles` can trigger the bot, the owner included. Slack workspaces and buzz
relays are invite-only, so membership is the gate. `enabledModules` does not affect this: a guild
with no modules still gets chat.

**Tool access.** The owner and trusted team members get `team_config`. Only the owner
gets ops-triage tools. Local dispatch also requires the owner to approve the exact task in Discord DMs. With `trustSpaceMembers: true`, anyone in one of the
team's Slack or buzz spaces is trusted. It never applies to Discord spaces.

## Architecture

```
src/index.ts
  ├─ src/surfaces/{discord,slack,buzz}   platform gateways: ingest, triggers, delivery
  ├─ src/core/agentCore.ts, loop.ts      agent loop (AI SDK) and tool registry (src/core/tools)
  ├─ src/modules/                        moderation, screening, ops-triage, wiki-sync
  ├─ src/mcp/server/                     HTTP MCP server with Discord OAuth
  └─ src/db/                             SQLite (Drizzle, WAL mode); schema in src/db/schema.ts
```

Migrations live in `drizzle/`.

## Message and transcript retention

Raw Discord messages, conversation transcripts, screening records, feedback and raw wiki-sync
scratch files have a 30-day maximum. Startup and hourly cleanup delete at 29 days for scheduling
headroom. Cache/conversation/screening reads enforce the 30-day boundary independently. Conversations
expire by creation time, even when active; an in-flight turn cannot resurrect an expired transcript.
Curated wiki pages and persistent memory remain separate and do not expire on this schedule.

Feedback no longer duplicates conversations, unflagged screening checks retain no message snapshot,
and screening/wiki logs omit message bodies and model/tool payloads. New wiki sessions run in memory;
raw inboxes are removed after a sweep, including failures. Existing raw scratch files are aged out.

The retention migration enables FTS5 secure deletion (SQLite 3.42+), rebuilds the message index and
adds cleanup indexes. SQLite secure deletion and WAL truncation complement encrypted storage; they
do not erase external backups, existing log exports or content already posted to Discord.

Before deploying, verify encrypted storage and backup expiry. A stopped process cannot erase data:
cleanup runs before requests are served on restart. Backups must expire by the content's deadline,
not simply 30 days after the backup was made. Existing plaintext copies and old exports need a
separate migration cleanup. The database migration rebuilds FTS once, so allow startup time and disk
headroom for a large cache.

## Scripts

- `scripts/generate-buzz-auth-tag.ts`: creates the owner-attestation tag for `BUZZ_AUTH_TAG`.
- `scripts/upload-buzz-avatar.ts`: uploads an avatar to a buzz relay and prints the URL for `BUZZ_AVATAR_URL`.

## Development

```bash
bun dev                            # watch mode with pretty logs
bunx tsc --noEmit                  # type-check
OPENAI_API_KEY=dummy bun test      # tests
```

See [PRIVACY.md](PRIVACY.md) and [TOS.md](TOS.md) for the bot's privacy policy and terms.

## Shared memory

Discord moderators share one Markdown notebook per guild. In a group thread each speaker
gets the same server directory and curated conventions. Current decisions in the thread
take precedence. Consult the live rules, cases, member state and mod logs for current facts.
The bot never automatically builds member profiles or saves a diary of moderator conversations.

- Ask “Remember for the server that translation requests go to the localization team.”
  A clear new workflow can save verbatim with a source link and **Undo** for 24 hours.
  Ambiguous saves, replacements, directory changes and deletions still show a 60-second
  preview for the requester to confirm.
- With Message Content on, every 15 minutes the bot checks eligible moderator discussions
  after 20 minutes of quiet. It only considers threads where the bot was addressed or has
  conversation history. The thread must be accessible to all configured moderator roles.
  At most 30 recent messages are fetched. Flash selects a verbatim procedure and a later
  agreement from a different moderator. The bot rechecks both sources and current roles,
  skips incomplete discussions and existing titles, and posts the linked note with Undo.
  Normal searches do not create memories. Operators can separately run the
  [historical review](scripts/history/README.md) to consolidate past decisions, practices and open questions into searchable notes.
  Historical note bodies stay out of automatic recall. Ask “Search historical notes for appeals
  and show the original discussions.”
- Ask “Find the earlier translation discussions, including older threads. Who agreed and
  what changed? Link the original messages.” The bot can group recent matches by thread,
  search Discord history, load neighboring messages and cite sources. Results depend on
  channel visibility, Discord indexing and pagination. Shared search excludes other
  private threads and restricted channels outside this parent.
- Ask “Which notes did you use?” to inspect the current and previous injection. The previous
  titles are held for up to 30 minutes in a bounded process cache. You can also ask
  “Search server notes for translations.” Ask to update the existing title or forget
  a note. Forgetting removes it from future recall. Earlier chat messages, transcripts,
  legacy archives and backups have their own lifetimes.
- Owner DMs on supported surfaces accept “remember style: concise”, “remember style:
  detailed” or “forget style”. This never influences a guild conversation. Slack and Buzz
  have no shared edit approval interface, so their shared notes are read-only.

The agent sees a virtual Markdown notebook under `/memory/` for the current server.
The harness generates a short `INDEX.md` preview from note paths, prioritizing topic
matches. `OVERVIEW.md` is pinned and `DIRECTORY.md` contains the server directory.
Up to five active notes and the directory travel with the index as quoted user data
outside the system prompt and transcript. Automatic moderation receives none of it.
The paths are logical names. No model-provided string becomes a host filesystem path.

The `memory` tool supports these actions.

- `list` browses folders or the full catalog. `search` ranks matches using temporary
  SQLite FTS5 and returns paths and short excerpts. Use the returned `nextOffset`
  to continue. `read` opens a path, including the complete generated index.
- `write` saves a note by title or by path, for example `/memory/workflows/Intake.md`.
  Other writable folders are `conventions/`, `decisions/` and `terminology/`.
  `edit` replaces one unique exact passage after confirmation. `delete` asks for
  confirmation. Historical files can be read or forgotten. Record corrections in
  active notes to preserve the original evidence.
- `inspect` distinguishes automatic injection from files explicitly opened on
  this turn and the previous one. Seeing a filename in the index does not count
  as opening the note. Listing and search previews are not full reads.

Existing notes need no migration. Titles starting with `Workflow · `, `Decision · `,
`Term · ` and `History · ` map to their corresponding folders. Ordinary titles
appear in `conventions/`. Copy paths from the index for titles containing slashes.

Files live under `memory/` alongside the configured database. Protect the whole directory
including the import marker with the same encrypted storage and backup controls as the DB.
Edit the Markdown body in place, preserving the generated filename and title header.
`_context.md` is the server directory. The first run archives old notes and directories in inactive legacy scopes. Unsupported rows remain in SQLite. Fresh scans build the active directories. Keep the marker on restore so
forgotten notes cannot be imported again. Legacy Mnemosyne records can be exported offline
with `python3 scripts/archive-mnemosyne.py SOURCE_DIRECTORY ARCHIVE_DIRECTORY`. Keep that
archive outside the active notebook tree and restrict access to operators.
