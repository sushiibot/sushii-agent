# Assistant audit · 18 December 2026

## Production evidence

The seven-day Loki review ended on December 18 around 18:56 UTC. The agent logged three
Discord triggers, six skipped Discord wiki sources, 65 Buzz reconnect warnings and two
Slack connection warnings. The Discord wiki factory returns no context when Message Content
is off. This explains the skips and limits how much prior chat the bot can see. It cannot
establish what happened on any specific unanswered message.

Tempo returned one complete Discord turn in the fixed window ending at 18:55 UTC. It took
13.03 seconds. GPT-6 Luna requested tools in three rounds before answering on the fourth
call. The calls reported 59,744 input tokens including 43,341 cached tokens. Prompt text
and tool names were absent. The MCP service had one Bun timeout warning and no separate
Tempo service in the catalog. There is no evidence linking that warning to the Discord turn.

Discord already authorized Message Content. The running agent had omitted the Gateway
subscription. A read-only REST sample before rollout found readable text on 27 of 29
ordinary non-mention messages. At 19:28 UTC the same image reconnected with
`DISCORD_MESSAGE_CONTENT=true`. The cache then received ordinary messages from two
servers. A read-only check of the deployed conversation tool returned a readable anchor
and four readable neighbors from the same channel. No test messages were posted.

## Local changes awaiting rollout

- New conversations read history before the original request. Threads retain the starter
  within a bounded history window. Exact lookups refresh cached messages. Unavailable
  replies fall back to surrounding activity. The source includes message and channel IDs.
- Discord images can accompany the first request. Image lookup checks the guild, and
  unsupported images can fall back to text. Progress messages omit final feedback controls.
  Approvals and questions are bound to the specific message where they were presented.


- Follow-ups arriving during generation get folded into the answer. During delivery or final
  wrap-up they start a fresh turn with the sender's own session. Discord reports unread queued
  messages after a failed, paused or cancelled turn.
- A completion with only reasoning, separators or blank text gets one prose-only recovery.
  A failed recovery produces an explicit notice. Truncated answers carry a warning.
- Reply targets and visible recent messages include source IDs. The model receives thread
  history as quoted user data. The background scan runs independently with a limited tool set.
  A reset clears the frozen thread prefix in SQLite.
- The loop validates arguments, bounds parallel work and result size, checkpoints complete
  tool batches, and propagates cancellation to generation, MCP, Grafana and dispatch approval.
  Tool spans omit arguments and results. Grafana now queries the live service labels.
- Memory extraction uses only authored text. Failed summaries retain history. Local search
  handles punctuation and Discord wrappers. The request budget can omit whole old turns.
- The owner must approve the full local task in DMs. Auto-mod enforces reporter, channel,
  immunity and membership checks. Wiki sync restricts paths and model tools, removes persisted
  HTTPS headers, and isolates failed edits in the dedicated checkout.

## Model decision

Keep GPT-6 Luna for chat. The [Discord evaluation](scripts/eval-discord.ts) ran twice
per model with the general persona, synthetic messages, a generated screenshot and five
mock tools. A pass requires both a matching answer and the expected sequence of tool calls.

| Model | Passed | Image subset | Median latency | Input / output tokens |
|---|---:|---:|---:|---:|
| GPT-6 Luna | 14/14 | 4/4 | 1.034 s | 38,843 / 649 |
| [Haiku 5.5](https://openrouter.ai/anthropic/claude-haiku-5.5) | 14/14 | 4/4 | 1.252 s | 72,567 / 2,751 |
| [Mistral 5 Flash](https://openrouter.ai/mistralai/mistral-5-flash) | 13/14 | 4/4 | 1.283 s | 58,062 / 2,789 |
| DeepSeek V4.1 Flash 1214 | 10/14 | 3/4 | 1.803 s | 79,920 / 3,978 |

DeepSeek made unnecessary calls on both quoted-instruction cases, one direct screenshot
and one timestamp. Mistral also made extra calls on one quoted instruction. Several of
these answers still contained the correct information. Token totals include cached inputs.
Routing, cache behavior and rates vary, so compare actual spend before switching.

### Earlier short smoke test

Both candidates passed. These estimates use the rates observed during that test.

| OpenRouter model | Input / output per million | Checks | Median time | Input / output tokens | Estimated cost |
|---|---:|---:|---:|---:|---:|
| [GPT-6 Luna](https://openrouter.ai/openai/gpt-6-luna) | $0.10 / $0.50 | 15/15 | 1.434 s | 5,883 / 402 | $0.00079 |
| [DeepSeek V4.1 Flash 1214](https://openrouter.ai/deepseek/deepseek-v4.1-flash-1214) | $0.034 / $0.55 | 15/15 | 1.286 s | 10,479 / 1,659 | $0.00127 |

Each run of [the evaluation](scripts/eval-models.ts) checks a reference to earlier text,
an explicit reply, one mock lookup, a quoted instruction and a missing reference. Three
sequential runs per model used synthetic inputs and exact tool-call checks with simple
answer patterns. Early exploratory runs with vague lookup instructions caused unnecessary
calls on both models. The final runs specified when a lookup was needed. Prices use
uncached list rates and exclude exploratory runs. This small test does not measure
moderation judgment, real incident resolution or long-context quality.

## Rollout and limits

- Verify existing endpoint overrides before rollout. Custom URLs now actually receive the
  configured key and prompts. The production model and endpoint are unchanged.
- Ordinary Discord messages can still be hidden. Only enable the privileged intent when
  available and approved for this bot. See [Discord's gateway documentation](https://docs.discord.com/developers/events/gateway#message-content-intent).
- Check that the wiki checkout is clean, its model supports image input, and the owner
  accepts DMs. Wiki edits are restricted to Markdown and each source has a 128-turn limit.
- Severity classification still depends on model judgment. Cancellation cannot undo an
  external action. Checkpoints protect completed batches, not a process crash mid-action.
  One very large current turn can still exceed the estimated budget. Local dispatch result
  delivery still lacks a durable retry if Discord rejects the notification.
- After rollout, compare empty-recovery frequency, tool exceptions and latency by surface.
  Confirm the next scheduled Discord wiki sweep obtains context. Investigate recurring
  Buzz reconnects separately if they coincide with missed events.
