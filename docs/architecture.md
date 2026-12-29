# Architecture

One long-lived Node process per Slack bot. No HTTP webhook server — **Socket Mode** only.

```mermaid
sequenceDiagram
  participant User as Slack user
  participant Bolt as Bolt Socket Mode
  participant Router as MessageRouter
  participant Policy as shouldEngage
  participant DB as SQLite sessions
  participant Agent as agent CLI

  User->>Bolt: DM / mention / thread reply
  Bolt->>Router: handleEvent (async)
  Router->>Policy: allowlist, family DMs-only, mention, participation
  alt ping / stop / help
    Router->>User: reply, no Cursor
  else agent turn
    Router->>DB: get or create cursor chat id
    Router->>Agent: create-chat or --resume stream-json
    Agent-->>Router: tool lines + last assistant bubble
    Router->>User: edit draft / post chunks, react
  end
```

## Modules

| File | Role |
|------|------|
| `src/index.ts` | Bolt app, event subscriptions, Slack API wiring |
| `src/config.ts` | Env → `BridgeConfig` (`FAMILY_USER_IDS` = DMs only) |
| `src/policy.ts` | Engage rules + `ping` / `stop` / `help` |
| `src/memory-context.ts` | Team `MEMORY.md` inject; skipped for family speakers |
| `src/router.ts` | Queue, session, agent turn |
| `src/sessions.ts` | SQLite `(channel, thread) → cursor chat` + participation |
| `src/agent-runner.ts` | Spawn `agent`; strip Slack tokens from child env |
| `src/progress.ts` | Reactions, one editable draft, `setStatus` keepalive |
| `src/stream-events.ts` | Parse `stream-json`; last assistant bubble |
| `src/oc-tool-display.ts` | Human tool lines |
| `src/format.ts` | Prompt prefix, chunking |
| `src/transcription.ts` | OpenRouter / Whisper STT (pre-agent) |
| `src/slack-files.ts` | Download attachments; inbox + voice prompt |
| `src/voice-reply.ts` | Parse `VOICE_REPLY:` trailer; path allowlist |
| `src/blocks.ts` | Block Kit helpers for outbound tick scripts (not chat replies) |

## Sessions

- **DMs:** one Cursor chat per Slack thread (`thread_key =` the user's message `ts`). The bot replies *in that thread* so several DM topics can run at once.
- **Channels:** one Cursor chat per Slack thread (`thread_key = thread_ts`).
- **Participation:** after the bot engages a channel thread, allowlisted replies continue without `@mention`. Scheduled outbound posts should call `scripts/mark-participated.mjs` (Socket Mode does not echo your own `chat.postMessage`). Family ids on `FAMILY_USER_IDS` never engage channels, including participated ops threads.
- **Family turns:** skip team `MEMORY.md`. Child env gets `SLACK_TURN_CHANNEL`, `SLACK_TURN_USER`, and `SLACK_FAMILY_TURN=1` (not Slack tokens).

## Concurrency

Same `(channelId:threadKey)` is serialized. A second **distinct** message while a run is active gets ⏳ plus “Still working… send `stop`.” `stop` SIGTERMs the child.

Slack often delivers one `@mention` as both `message` and `app_mention`. The router dedupes by `channel:messageTs` (~120s) so that does not look like a phantom queued follow-up.

## Multi-instance

Not in-process tenancy. systemd template `cursor-slack@.service` loads `~/.config/cursor-slack/%i.env`. See [multi-agent.md](multi-agent.md).

## Trust flags

The CLI is invoked with `--trust --force` because a Slack-driven session cannot click Cursor’s interactive prompts. Treat `WORKSPACE` as the sandbox: the agent can do what the Unix user can do. Use a dedicated service user. `FAMILY_USER_IDS` and hub evals do not change that Unix user.
