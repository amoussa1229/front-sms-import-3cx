# front-sms-import-3cx

[![npm version](https://img.shields.io/npm/v/front-sms-import-3cx)](https://www.npmjs.com/package/front-sms-import-3cx)

Migrate SMS message history from a [3CX](https://www.3cx.com/) phone system backup into a [Front](https://front.com) inbox using the [Import Message API](https://dev.frontapp.com/reference/import-inbox-message).

## How it works

3CX stores chat/SMS data across four CSV tables in its scheduled backup archive. This script reads those tables, filters to external SMS conversations, determines message direction (inbound vs outbound), and imports them into Front with correct timestamps, sender info, and threading.

Messages are imported with `external_id` deduplication, so re-running the script (or resuming a partial run) won't create duplicates.

## Quick start

Run directly with `npx` — no install needed:

```bash
npx front-sms-import-3cx \
  --inbox inb_xxxxx \
  --company-number +16315551234 \
  --dry-run
```

Or install globally:

```bash
npm install -g front-sms-import-3cx
front-sms-import-3cx --inbox inb_xxxxx --company-number +16315551234 --dry-run
```

## Prerequisites

- **Node.js 18+**
- A **3CX scheduled backup** extracted — you need the `DbTables/` directory containing:
  - `chat_conversation.csv`
  - `chat_conversation_member.csv`
  - `chat_message.csv`
  - `chat_participant.csv`
- A **Front API token** with permission to import messages into your target inbox

### Extracting 3CX backup data

1. Download your 3CX scheduled backup (`.zip`) from the 3CX management console or your backup storage
2. Extract the archive — the CSV tables are in the `DbTables/` directory
3. Place the `DbTables/` folder in your working directory (or point to it with `--db-dir`)

## Usage

### 1. Dry run first

Always preview before importing:

```bash
npx front-sms-import-3cx \
  --inbox inb_xxxxx \
  --company-number +16315551234 \
  --dry-run
```

This shows the first 10 messages, top conversations by volume, and total count — without calling the Front API.

### 2. Run the migration

```bash
FRONT_API_TOKEN=your_token_here \
  npx front-sms-import-3cx \
  --inbox inb_xxxxx \
  --company-number +16315551234 \
  --company-name "Acme Corp"
```

### 3. Resume a partial run

If the script stops partway through, check the last progress line (e.g. `…imported 3000/15000 (20%)`) and resume:

```bash
FRONT_API_TOKEN=your_token_here \
  npx front-sms-import-3cx \
  --inbox inb_xxxxx \
  --company-number +16315551234 \
  --skip 3000
```

## Options

| Flag | Default | Description |
|------|---------|-------------|
| `--inbox` | *(required)* | Front inbox ID (e.g. `inb_xxxxx`) |
| `--company-number` | *(required)* | Your company's SMS phone number (e.g. `+16315551234`) |
| `--company-name` | `Unknown` | Display name for outbound messages |
| `--front-domain` | `app` | Front API subdomain (custom if you have a branded Front domain) |
| `--queues` | `800,803` | Comma-separated 3CX queue numbers that handle SMS |
| `--dry-run` | `false` | Preview messages without importing |
| `--since` | *(none)* | Only import messages after this date (e.g. `2024-01-01`) |
| `--until` | *(none)* | Only import messages before this date (e.g. `2026-01-01`) |
| `--skip` | `0` | Skip first N messages (for resuming a partial run) |
| `--db-dir` | `./DbTables` | Path to extracted 3CX CSV tables |

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `FRONT_API_TOKEN` | Yes (unless `--dry-run`) | [Front API token](https://dev.frontapp.com/docs/create-and-revoke-api-tokens) |
| `SLACK_WEBHOOK_URL` | No | Slack incoming webhook URL for progress notifications |

## How the data maps

| 3CX concept | Front concept |
|-------------|--------------|
| `chat_conversation` with `is_external=t` | SMS conversation thread |
| `chat_conversation_member` type `0` | Internal agent (outbound sender) |
| `chat_conversation_member` type `3` | External contact (inbound sender) |
| `chat_message.message` | Message body |
| `chat_message.time_sent` | `created_at` timestamp |
| `party` field phone number | Sender/recipient handle |

## Rate limiting

The script sends requests at ~92/minute (650ms delay), staying under Front's 100 requests/minute limit. If a `429` response is received, it respects the `Retry-After` header and pauses automatically.

## Limitations

- Only imports SMS messages (not webchat, internal chat, or other 3CX channel types)
- MMS attachments are not imported (3CX stores them separately)
- System messages (e.g. "Chat was taken by…") are filtered out
- Conversations where the `party` field doesn't contain a valid phone number are skipped

## License

MIT
