# MCP tools reference

The server registers 24 tools (`src/mcp/tools/*.ts`, wired in `src/mcp.ts`). Tool bodies are
thin: the testable use cases live in `src/actions.ts` and the modules they call.

### Connection / Auth
| Tool | Description |
|------|-------------|
| `get_connection_status` | Check WhatsApp connection; if a QR is pending, saves it as a PNG and opens it (skipped on headless hosts — pair from the hub page). On a labelled instance the result also carries `instance` (the label and description of this line) and `phone_number` (the paired number), so an agent can check which line it is about to use. |
| `logout` | Log out from WhatsApp and clear session data |

### Which line am I?

One server is one WhatsApp number. When the operator runs several numbers, each is its own MCP
server with its own tools, chats and message IDs, and each is given a label (`INSTANCE_LABEL`,
set from `INSTANCE` in the deploy files). A labelled server says so in three places:

- its MCP instructions open with `THIS SERVER IS ONE WHATSAPP LINE — "<label>": <description>`;
- `get_connection_status` returns `instance`, and `phone_number` (digits only) once a number
  is paired;
- every `send_message` / `send_file` result ends with `Sent from the "<label>" line.`

Without a label none of the three appears and every output is as before.

### Contacts
| Tool | Description |
|------|-------------|
| `search_contacts` | Search contacts by name or phone number |
| `list_contacts` | List all contacts with optional filter |

### Messages
| Tool | Description |
|------|-------------|
| `list_messages` | Get message history with pagination and date filtering |
| `get_messages_today` | Convenience tool for today's messages |
| `search_messages` | Full-text search with optional date filtering. Also matches the transcripts and image descriptions already made. |
| `get_message_context` | Get messages before/after a target message |

An edited message reads as its newest text, with `edited: true`. `reply_to` names the message a
quoted reply answers (`id`, `sender_jid`, `sender_display`, `excerpt`) and is `null` otherwise.


### Chats
| Tool | Description |
|------|-------------|
| `list_chats` | List chats with filtering/sorting |
| `get_chat` | Get detailed chat information |
| `list_unanswered` | Chats where the other person wrote last: how many messages wait, since when, and the last one. People only (`include_groups: true` adds groups; news channels and status posts never), last message within `days` (default 14). A chat where only short closings wait ("ok", "obrigado", 👍) is left out unless `include_closings: true`; a question followed by "obrigado" still counts as waiting. Reactions are not stored, so a chat answered only with a reaction still shows. |

### Groups
| Tool | Description |
|------|-------------|
| `get_group_info` | Get group metadata (participants, admins, etc.) |

### Sending
| Tool | Description |
|------|-------------|
| `send_message` | Send text message to contact or group. **Guarded** — see [`send-guards.md`](./send-guards.md): the recipient is verified before sending (a number not on WhatsApp is refused outright, a phone JID is upgraded to its canonical `@lid`), and a server-refused send **throws** instead of reporting success. |
| `send_file` | Send image/video/document/audio file. Accepts an http(s) URL on a public address, a base64 data: URL, or the absolute path of a file on the server inside its send directory (`SEND_FILE_LOCAL_DIR`, default `<data dir>/outbox`; any other local path is refused). To send a file from the host disk when the MCP runs remotely, upload it to `/upload` first (see "Sending host-disk files" below) and pass the returned URL. Same send guards as `send_message`. |

The send path is guarded three ways — see [`send-guards.md`](./send-guards.md) and
[`account-restrictions.md`](./account-restrictions.md).

### Message Actions
| Tool | Description |
|------|-------------|
| `react_to_message` | React to a message with emoji |
| `delete_message` | Delete/revoke a message you sent |
| `mark_chat_read` | Mark all messages in chat as read |

### Media
| Tool | Description |
|------|-------------|
| `download_media` | Download media (image/video/audio/document/sticker). For audio messages `transcribe` defaults to `true` and returns an `<transcription>` XML block; pass `transcribe: false` for raw audio. For images, opt-in `describe: true` returns an `<image_description>` XML block via an OpenRouter vision model. See below. Transcripts and descriptions are kept with the message: a second call makes no model call. |

Media of any size is also saved on arrival, without a tool call, while the disk has room (`MEDIA_AUTOSAVE`, see [`configuration.md`](./configuration.md)). Each group and person has a "save media" setting, on by default, switched through the hub's routes on the status port (`GET /internal/media`, `POST /internal/media/chat`). Off skips that chat's new and waiting files; switching it on again saves those of the last 31 days. It never deletes a saved file and never blocks `download_media` or a transcription asked for.

### Reactive monitoring and webhooks

`get_new_messages`, `wait_for_messages`, `follow_chat` → [`reactive-monitoring.md`](./reactive-monitoring.md).
`register_webhook`, `deregister_webhook`, `list_webhooks` → [`webhooks.md`](./webhooks.md).

## Audio transcription & image description

Audios in a chat with a person are transcribed by themselves once saved (`AUDIO_AUTOTRANSCRIBE`, see [`configuration.md`](./configuration.md)); group audios only on request. `download_media` doubles as a transcription / vision endpoint via two optional parameters:

| Param | Default | Behavior |
|---|---|---|
| `transcribe` | `true` for `audio`/`ptt` messages, ignored otherwise | Preprocess bytes with ffmpeg (16 kHz mono FLAC, ~10× smaller), call Whisper `openai/whisper-large-v3` via **OpenRouter**, return an `<transcription>` XML block instead of `audioContent`. Route is chosen by `AUDIO_PROVIDER` (`openrouter` default, `groq`/`openai` rollback lanes) — never by which key is set. |
| `describe` | `false` always, ignored on non-image media | Send the image (base64 data URL) to an OpenRouter chat-completions vision model — `openai/gpt-6-luna` unless `VISION_MODEL` says otherwise — and return an `<image_description>` XML block instead of `imageContent`. |

Output shape (single `text` content block alongside the usual `resource_link` + JSON metadata):

```xml
<transcription message_id="…" chat_jid="…" model="openai/whisper-large-v3" duration_s="138">
Olá, queria saber se vocês fazem entrega no meu bairro…
</transcription>
```

```xml
<image_description message_id="…" chat_jid="…" model="openai/gpt-6-luna">
Captura de um cardápio com 12 sabores de pizza, preços R$ 35–58, promoção de terça em destaque.
</image_description>
```

Required env var: `OPENROUTER_API_KEY` — one key serves both transcription and image description. Optional `AUDIO_PROVIDER` / `WHISPER_MODEL` / `VISION_MODEL` overrides. `ffmpeg` must be present on the host (already installed in the runtime image).

A source file over 100 MiB is saved like any other and gets no transcript or description: both read the whole file into memory. `download_media` answers with the reason, the link and the metadata, and no model is called.

Long-audio note: a 24 MB FLAC ceiling guards the request (OpenRouter's multipart cap is 25 MB); typical WhatsApp voice notes up to ~25 min fit comfortably after preprocessing. Anything past that fails with a clear error (no chunking).

## Sending host-disk files (the `/upload` endpoint)

`send_file`'s `file_path` is resolved **on the server**. When the MCP runs in the canonical remote container, `/tmp/video.mp4` on your machine isn't reachable — the agent has three options, with very different cost:

1. **`http(s)` URL** — works if the file is already hosted on a public address. The server
   fetches only public addresses: a URL whose host is, or resolves to, a private, loopback,
   link-local or other special-purpose address is refused, and so is a redirect to one.
   Redirects are followed up to 5 hops, each checked again; the fetch gives up after 15 s and
   refuses a body over 16 MB. The one exemption is a URL this server's own `/upload` handed out
   (below), while its media store is on: it is fetched whatever its address, and never
   redirected.
2. **`data:` base64 URL** — works for tiny payloads; **blows up the agent's context window** for any real video.
3. **Upload via `POST /upload`** — the right path for arbitrary host-disk files.

Flow from an agent on the user's machine:

```bash
# raw body, MIME sniffed from magic bytes server-side
# (<label> is the number's label; its token is that number's MCP_AUTH_TOKEN)
curl -sS -X POST --data-binary @/tmp/video.mp4 \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
  https://wa.example.com/<label>/upload
# → { "url": "https://wa.example.com/<label>/media/t/<label>/uploads/<uuid>.mp4",
#     "key": "t/<label>/uploads/<uuid>.mp4",
#     "mimetype": "video/mp4", "size": 4321567 }
```

Then call `send_file({ recipient, file_path: "<url from above>", type: "video", caption })`.

When `UPLOAD_PUBLIC_URL` is set (the deploy files set it), `send_file`'s `file_path`
description names that exact URL, so an agent does not have to guess the upload address of the
line it is using.

Guarantees:
- Bearer-authenticated with the same `MCP_AUTH_TOKEN` as that number's MCP endpoint. Another
  number's token is refused.
- 16 MB hard cap (same as Baileys / WABA limit).
- MIME sniffed from bytes — bodies that match no known format are rejected with HTTP 415 (junk / executables won't land in the bucket).
- Object key: `t/{tenantId}/uploads/{uuid}.{ext}`. The public-read bucket policy makes the returned URL fetchable by the MCP container without any extra credential exchange.

The endpoint is exposed by `src/upload-server.ts` on `UPLOAD_SERVER_PORT` (default `39003`), only started when `S3_ENABLED=true`. Traefik route required (see `deploy/docker-compose.instance.yaml`): `wa.example.com/<label>/upload` → `whatsapp-mcp-<label>:39003`, with the `/<label>` prefix stripped.
