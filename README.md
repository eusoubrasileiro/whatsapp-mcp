# WhatsApp MCP Server

[![CI](https://github.com/eusoubrasileiro/whatsapp-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/eusoubrasileiro/whatsapp-mcp/actions/workflows/ci.yml)

WhatsApp as an MCP server. Runs as a long-lived Docker daemon, accessed over HTTPS with Bearer auth, and pushes [ntfy](https://ntfy.sh) notifications when your session needs attention (QR expired, connection dropped). Built on [Baileys](https://github.com/WhiskeySockets/Baileys) via the [`@amiticia/baileys-client`](https://github.com/eusoubrasileiro/baileys-client) wrapper.

## Who this is for

You want your WhatsApp account — or several: a personal number and a company line — reachable as a set of tools from **Claude Code, Claude Desktop, Cursor, or any custom MCP/HTTP client** — from any machine — with the WhatsApp connection surviving client restarts, multiple clients sharing one socket, and a push telling you on your phone when you need to re-scan a QR.

## Features

- **HTTP MCP endpoint** (`httpStream` transport) — connect from anywhere, share the session across multiple clients without Baileys fighting for the socket
- **Bearer-token auth** on the MCP endpoint, one token per number
- **Several numbers on one host** — each number is its own container, pairing, database and MCP endpoint (`/<label>/mcp`); every server tells the agent which line it is, so a message does not leave from the wrong number
- **Hub page behind a PIN** — one card per number with its connection state, the QR code to pair it, what it saves and transcribes, and a "save media" switch per chat; tap the ntfy push and scan from your phone browser
- **ntfy push** on: first QR after disconnect, every 2min while still waiting, connection drop, reconnect after drop, and unexpected pairings
- **Bad-pairing protection** — if the wrong phone scans a QR code, the app auto-logs out and purges credentials (`EXPECTED_WA_NUMBER`)
- **24 MCP tools** — search contacts/messages, list chats, send text/media, react, delete, mark read, download media, plus reactive monitoring (cursor delta, long-poll, a `follow_chat` WebSocket stream) and webhook subscriptions for real-time inbound push (see table below)
- **Persistent SQLite** (chats/messages/contacts) and Baileys multi-file auth stored in a Docker volume

## Architecture

```mermaid
flowchart LR
  subgraph clients[MCP clients]
    CC[Claude Code / Desktop / Cursor / custom agents]
  end
  PB[Phone browser]
  CC -- "https + Bearer" --> T[Traefik]
  PB -- "https + PIN" --> T
  T -- "/" --> HUB[Hub page]
  T -- "/&lt;label&gt;/mcp :39001" --> MCP[FastMCP httpStream]
  subgraph container[whatsapp-mcp-&lt;label&gt; container, one per number]
    MCP
    ST[":39002 status + QR"]
    BA[Baileys]
  end
  HUB -. "reads, inside Docker" .-> ST
  MCP --> BA
  ST --> BA
  BA -- "WA Web API" --> WA[(WhatsApp servers)]
  container -- "outbound POST" --> NT[ntfy.sh] -- push --> PH[Your phone]
```


One hostname. Traefik terminates TLS (Let's Encrypt) and routes by path: each number's container answers under `/<label>/`, and a small hub container answers everything else behind a PIN. A number's status port is never routed publicly — the hub reads it inside the Docker network.

## Quick start for MCP clients

A deployment exposes one hostname of your choosing (`wa.example.com` below — substitute your own). With a number labelled `personal`:

- `https://wa.example.com/personal/mcp` — MCP endpoint of that number, requires `Authorization: Bearer <that number's MCP_AUTH_TOKEN>`
- `https://wa.example.com/` — the hub page (PIN): connection state and QR code of every number, and a ready client entry for each

Add one client entry **per number**, named after it — the name is what the agent sees when it picks a tool.

### Claude Code

Edit `~/.claude.json`, in the top-level `mcpServers` object:

```json
"whatsapp-personal": {
  "type": "http",
  "url": "https://wa.example.com/personal/mcp",
  "headers": {
    "Authorization": "Bearer ${WHATSAPP_PERSONAL_TOKEN}"
  }
}
```

Export `WHATSAPP_PERSONAL_TOKEN` in your shell (or put the token literally — `~/.claude.json` is `0600`). Restart Claude Code, run `/mcp` — should show `whatsapp-personal: ✓ Connected`. A second number is a second entry (`whatsapp-work` → `/work/mcp`) with its own token.

### Claude Desktop

`~/.config/Claude/claude_desktop_config.json` (Linux) / `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS):

```json
{
  "mcpServers": {
    "whatsapp-personal": {
      "type": "http",
      "url": "https://wa.example.com/personal/mcp",
      "headers": { "Authorization": "Bearer your-token-here" }
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json` — same shape as Claude Desktop above.

### Other clients / custom code

See [`examples/`](./examples/) for a raw HTTPS JSON-RPC transcript (curl), a Python client, and a custom TypeScript agent using `StreamableHTTPClientTransport`.

## MCP tools

The server exposes 24 tools. Full reference: [`docs/tools.md`](./docs/tools.md).

| Category | Tools |
|----------|-------|
| Connection / Auth | `get_connection_status`, `logout` |
| Contacts | `search_contacts`, `list_contacts` |
| Messages | `list_messages`, `get_messages_today`, `search_messages`, `get_message_context` |
| Reactive monitoring | `get_new_messages` (cursor delta), `wait_for_messages` (bounded long-poll for a reply expected within minutes), `follow_chat` (WebSocket presence stream — woken per inbound message while doing other work; see [`docs/agent-presence-stream-recipe.md`](./docs/agent-presence-stream-recipe.md)) |
| Chats | `list_chats`, `get_chat`, `list_unanswered` (who is waiting for a reply) |
| Groups | `get_group_info` |
| Sending | `send_message`, `send_file` |
| Actions | `react_to_message`, `delete_message`, `mark_chat_read` |
| Media | `download_media` (audio → transcription by default; image → opt-in description) |
| Webhooks | `register_webhook`, `deregister_webhook`, `list_webhooks` (real-time inbound push to a reactive agent; allow-listed chats; HMAC-signed) |

## Deployment

Full deploy / add a number / update / rotate-secrets / troubleshoot runbook: [`deploy/README.md`](./deploy/README.md). Two compose files: [`deploy/docker-compose.yaml`](./deploy/docker-compose.yaml) runs the shared stack (the hub; env template [`deploy/.env.example`](./deploy/.env.example)), and [`deploy/docker-compose.instance.yaml`](./deploy/docker-compose.instance.yaml) runs one WhatsApp number and its own media store, once per number, each with its own env file — token, expected number, send policy and store credentials (template: [`deploy/instance.env.example`](./deploy/instance.env.example)).

This repo depends on its sibling [`baileys-client`](https://github.com/eusoubrasileiro/baileys-client) (`link:../baileys-client`), so clone both side by side. Build recipe (BuildKit):

```bash
git clone https://github.com/eusoubrasileiro/baileys-client.git
git clone https://github.com/eusoubrasileiro/whatsapp-mcp.git
cd whatsapp-mcp
DOCKER_BUILDKIT=1 docker build \
  --build-context baileys=../baileys-client \
  -t whatsapp-mcp:latest .
```

## Local development

For development without Docker, keep the default stdio transport. Build the sibling `baileys-client` checkout first (see [Deployment](#deployment)):

```bash
(cd ../baileys-client && pnpm install && pnpm build)
pnpm install
pnpm test       # vitest — git hooks enforce it on every commit
pnpm typecheck
pnpm start      # node --experimental-strip-types src/main.ts
```

Requires Node.js 24 (`.nvmrc`; `engines` asks for `>= 24`) for `--experimental-strip-types` and native `better-sqlite3`.

For local HTTP mode (same as production minus Traefik):

```bash
MCP_TRANSPORT=httpstream MCP_AUTH_TOKEN=dev pnpm start
# then: curl -H 'Authorization: Bearer dev' http://127.0.0.1:39001/mcp ...
```

See [`scripts/smoke-test.sh`](./scripts/smoke-test.sh) for the auth matrix, and [`docs/development.md`](./docs/development.md) for tests, hooks and conventions.

## Environment variables

Full table: [`docs/configuration.md`](./docs/configuration.md). Highlights:

| Variable | Purpose |
|----------|---------|
| `MCP_AUTH_TOKEN` | Bearer token required by the HTTP MCP endpoint (mandatory in production; one per number) |
| `INSTANCE_LABEL` / `INSTANCE_DESCRIPTION` | Name this WhatsApp line. The server then tells agents which line it is, in its instructions, in `get_connection_status` and at the end of every send result |
| `NTFY_TOPIC_URL` | Unset = no push notifications; set to enable |
| `EXPECTED_WA_NUMBER` | Number allowed to pair; wrong scan → auto-logout + purge (set it for every number, in the form WhatsApp itself uses for it) |
| `HUB_PIN` | Opens the hub page (hub only; the other `HUB_*` variables are in the full table) |
| `WHATSAPP_MCP_DATA_DIR` | Base dir for `auth_info/`, `data/`, and logs (defaults to `.`, Docker uses `/data`) |
| `OPENROUTER_API_KEY` | Powers audio transcription (Whisper) and `download_media`'s image description (vision model) |
| `AUDIO_PROVIDER` | Transcription route: `openrouter` (default) \| `groq` \| `openai`. Rollback lanes only — the route is chosen by this var, never by which key happens to be set |
| `VISION_MODEL` | OpenRouter model for image description (default `openai/gpt-6-luna`) |

## Data storage & privacy

- **Credentials**: `WHATSAPP_MCP_DATA_DIR/auth_info/` (Baileys multi-file auth state)
- **Messages / chats / contacts**: `WHATSAPP_MCP_DATA_DIR/data/whatsapp.db` (SQLite via Drizzle + `better-sqlite3`)
- **Media**: each number has its own RustFS container, with its own credentials, served behind Traefik at `https://wa.example.com/<label>/media/<key>`; a link works only under the label of the number that produced it. The `download_media` tool returns an MCP `resource_link` pointing at that URL (publicly fetchable, no Bearer needed) plus inline `imageContent`/`audioContent` on the first call. Cache hits return the URL only.
- **Audio → text**: every audio in a chat with a person is transcribed once it is saved, so search finds it (needs the media store; up to `AUDIO_AUTOTRANSCRIBE_MAX_HOURS` a month, `AUDIO_AUTOTRANSCRIBE=off` turns it off; groups stay on request). By default, `download_media` on an audio/ptt message transcribes via OpenRouter Whisper (`openai/whisper-large-v3`) after preprocessing to 16 kHz mono FLAC. The response is wrapped in an `<transcription>` XML block. Pass `transcribe: false` to get raw audio bytes instead. Requires `OPENROUTER_API_KEY`. Groq and OpenAI remain as rollback routes via `AUDIO_PROVIDER` (each needs its own key).
- **Image → text**: opt-in via `download_media({ ..., describe: true })`. Sends the image to an OpenRouter vision model (`VISION_MODEL`, default `openai/gpt-6-luna`); response wrapped in an `<image_description>` XML block. Requires `OPENROUTER_API_KEY`.
- **Logs**: `WHATSAPP_MCP_DATA_DIR/{wa,mcp}-logs.txt` (pino JSON lines)

Everything stays on the VPS (Docker bind mount in production, filesystem in dev). Data leaves the VPS only when an MCP client explicitly invokes a tool.

All data directories are `.gitignore`d. Treat them as sensitive — anyone with `auth_info/` can impersonate your WhatsApp session.

## Credits

- Conceptual origin: [lharries/whatsapp-mcp](https://github.com/lharries/whatsapp-mcp) (Go + Python).
- Fork history: started from `jlucaso1/whatsapp-mcp-ts`, since heavily rewritten (HTTP transport, send guards, media plane, reactive monitoring).
- Maintained by [eusoubrasileiro](https://github.com/eusoubrasileiro).

## License

MIT — see [`LICENSE`](./LICENSE), which also carries the ISC notice for the portions derived from `jlucaso1/whatsapp-mcp-ts`.

Not affiliated with WhatsApp or Meta. Baileys is an unofficial WhatsApp Web client; automating a WhatsApp account can get it restricted — read [`docs/account-restrictions.md`](./docs/account-restrictions.md) before sending from a number you care about.
