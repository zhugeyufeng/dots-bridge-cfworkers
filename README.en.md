# Personal Dots MCP Bridge (PDMB)

[中文](README.md) | **English**

**Personal Dots MCP Bridge** (**PDMB**) is a single-user MCP service that connects your own applications, model API clients and Towery to **OpenAI Dots** — the always-on AI agents in ChatGPT (called Dots below). "The bridge" and "the MCP service" below both mean PDMB. The repository is still named `dots-bridge-cfworkers`; the MCP server info keeps `name` as `dots-bridge` (for compatibility with upstream clients) and uses `Personal Dots MCP Bridge (PDMB)` as its `title`.

- **Repository**: <https://github.com/zhugeyufeng/dots-bridge-cfworkers>
- **Languages**: the admin pages come in Chinese and English; switch at the top right (the choice is remembered; the first visit follows the browser's language).

PDMB ports [uezo/dots-bridge](https://github.com/uezo/dots-bridge) (Python, v0.6.0) to **Cloudflare Workers + Durable Objects (SQLite)**.
No server, ngrok tunnel or long-running process of your own: one `wrangler deploy` gives you a public HTTPS address, and Dots talk to your application both ways through MCP Events.

> [!NOTE]
> Unofficial project, not affiliated with OpenAI or the upstream author. The original is MIT-licensed, and so is this port (see [LICENSE](LICENSE)).

## Features (same as upstream)

- **MCP server `/mcp`**: tools `get_current_user`, `get_message`, `report_progress`, `reply_to_app`, `cancel_request`, `send_to_app`; draft Events methods `events/list|subscribe|unsubscribe` (event `app.message.created`, delivered by webhook).
  Supports both MCP 2026-07-28 (`server/discover`, the per-request `_meta` envelope, `Mcp-Method`/`Mcp-Name` headers) and the older `initialize` handshake.
- **Single-user OAuth**: a pre-registered public client with PKCE S256, an owner-key consent page, refresh token rotation with reuse detection, and token revocation; only token digests are stored.
- **Application HTTP API `/api/*`**: the same paths and JSON as upstream, so **the upstream Python clients (`BridgeClient` / `AsyncBridgeClient`) work against the Worker's address unchanged**.
- **Model API endpoints** (built in, no separate connector process), so any client can use Dots as a "model":
  - OpenAI Chat Completions: `/v1/chat/completions` (REST / SSE)
  - OpenAI Responses: `/v1/responses` (HTTP / SSE, plus WebSocket with `dots.subscribe` pushes and ACKs)
  - Anthropic Messages: `/v1/messages` (REST / SSE), `/v1/messages/count_tokens`
  - Gemini API: `/v1beta/models/{model}:generateContent`, `:streamGenerateContent` (`?alt=sse` or a JSON array), `:countTokens`
- **Reliable delivery**: Standard Webhooks signatures, callback challenge verification, exponential backoff retries (honoring `Retry-After`), 30-second leases, and automatic removal of subscriptions that return 410.
- **Attachments** (new in this port, both directions): applications, model API clients and Towery can hand files to Dots, and Dots can attach files to their replies (through the ChatGPT Apps SDK's `openai/fileParams`). Files live in the Durable Object's SQLite with their contents and names **encrypted at the application layer** (AES-256-GCM under `STORAGE_KEY`), are **kept for 10 minutes**, and are reached through signed temporary links. See [Attachments](#attachments).

## Architecture

```mermaid
flowchart LR
    App[Your app / agent]
    OAI[OpenAI / Anthropic / Gemini clients]
    subgraph CF[Cloudflare]
      W[Worker entry] --> DO[(BridgeObject<br/>Durable Object + SQLite)]
    end
    Dots[OpenAI Dots]
    App <-->|HTTP /api/*| W
    OAI <-->|REST / SSE / WS /v1/* /v1beta/*| W
    Dots -->|MCP /mcp + OAuth| W
    DO -->|Webhook (alarm-driven)| Dots
```

- Every request goes to **one** named Durable Object (matching upstream's single-user "one worker + SQLite" design). It owns the SQLite database, serializes writes, and uses **Durable Object alarms** in place of upstream's background delivery loop.
- When a reply or progress update is written, waiting REST, SSE and WebSocket requests in the same object wake up immediately (no database polling).

| Upstream Python module | This repository |
| --- | --- |
| `app.py` (Starlette routes + HTTP API) | [src/bridge-do.ts](src/bridge-do.ts) |
| `bridge.py` (logic + delivery worker) | [src/bridge.ts](src/bridge.ts) |
| `store.py` (SQLite) | [src/store.ts](src/store.ts) |
| `auth.py` + MCP SDK OAuth endpoints | [src/oauth.ts](src/oauth.ts) |
| `mcp.py` + FastMCP | [src/mcp.ts](src/mcp.ts) |
| `webhooks.py` | [src/webhooks.ts](src/webhooks.ts) |
| `connectors/openai.py`, `_openai_protocol.py`, `_websocket_push.py` | [src/openai/](src/openai/) |
| `bridge.toml` | `vars` in `wrangler.jsonc` + Worker secrets |

## Deployment

You need Node.js 22.12+ and a Cloudflare account (the SQLite backend for Durable Objects is available on the Workers free plan).

### 1. Install and sign in

```sh
git clone <this repository> && cd dots-bridge-cfworkers
npm install
npx wrangler login
```

### 2. Deploy once to get a public address

```sh
npx wrangler deploy
```

The output includes an address like `https://dots-bridge.<your-subdomain>.workers.dev` (written `https://YOUR-WORKER` below).
You can also connect the GitHub repository in the Cloudflare dashboard and let Workers Builds deploy it (deploy command `npx wrangler deploy`).

### 3. Open the admin page and generate the keys

Open `https://YOUR-WORKER/admin` **right after** deploying:

1. The first visit shows the setup page; click **Generate keys and finish setup**. The Worker generates random `OWNER_KEY`, `API_KEY` and `STORAGE_KEY` values and stores them in the Durable Object.
2. The page shows `OWNER_KEY` and `API_KEY` once; save them. `OWNER_KEY` is the password for the admin page and the OAuth consent page; `API_KEY` stays visible on the admin page later.
3. From then on `/admin` asks for `OWNER_KEY`. The top right of the admin page switches between 中文 / English and links to the GitHub repository; the menu has five pages:

   | Page | Address | Contents |
   | --- | --- | --- |
   | Overview | `/admin` | MCP service status: healthy uptime (since the current deployment; the deploy time comes from the `version_metadata` binding), tasks handled since deploy (replied / failed or timed out / in progress) and their average time, plus to-dos. **Recent runs**: whether the latest task is fine (replied / in progress / delivery failed / timed out, …), the last 5 tasks with source, status, time taken, request and reply summaries, and "Show full content" for the complete request and Dots' reply; also average, longest and average first-progress times. This card **refreshes every 5 seconds** (expanded rows stay open), waiting times tick every second, and switching back to the tab refreshes it at once |
   | Connect Dots | `/admin/connect` | Everything the Dots plugin registration asks for (MCP URL, Authorization URL, Token URL, …); **Model API endpoints**: the Base URL (with a copy button), full paths and key header for OpenAI Chat / Responses, Anthropic and Gemini; **Channels: how to listen** (the subscribe instruction plus send and receive examples, filled in with the channel name you type) |
   | Subscriptions | `/admin/subscriptions` | Each subscription's channel, expiry and remaining time, **Ask Dots to renew** (one or all; Dots renew through the official refresh) or delete; the **automatic renewal reminders** switch; the number of OAuth grants |
   | URLs & keys | `/admin/config` | Set `PUBLIC_BASE_URL` and `REDIRECT_URI` (effective immediately, no redeploy); view / regenerate `API_KEY`, regenerate `OWNER_KEY` |
   | Maintenance | `/admin/maintenance` | Prune old requests; revoke all OAuth credentials and subscriptions |

> [!WARNING]
> Whoever finishes setup first becomes the owner of this bridge, so do it right after deploying. Setup can run only once.

**Optional: use Worker secrets instead.** To keep the keys in Cloudflare secrets, run `node scripts/gen-secrets.mjs` and set them with `npx wrangler secret put OWNER_KEY` (and `API_KEY`, `STORAGE_KEY`).
Secrets and non-empty `vars` in `wrangler.jsonc` always **take precedence** over values saved on the admin page and show as read-only there. After setting up through the admin page, do not add a different `STORAGE_KEY` secret, or stored subscriptions and attachments can no longer be decrypted.

### 4. Register the plugin in Dots

1. Register a custom MCP server on the [ChatGPT plugins page](https://chatgpt.com/plugins) with MCP URL `https://YOUR-WORKER/mcp` and OAuth authentication. The "Register the plugin in Dots" card on the admin page lists every value to enter.
2. Put the **OAuth callback URL** shown during registration into `REDIRECT_URI` on the admin page and save; setting `PUBLIC_BASE_URL` to `https://YOUR-WORKER` is recommended.
3. Finish registering with the values below and connect; enter `OWNER_KEY` on the consent page.

| Field | Value |
| --- | --- |
| OAuth client | Predefined / manually registered |
| Client ID | `dots-bridge` (same as `CLIENT_ID`) |
| Client secret | leave empty |
| Token endpoint authentication method | `none` |
| Scopes | `events:read messages:reply` |
| Authorization URL | `https://YOUR-WORKER/authorize` |
| Token URL | `https://YOUR-WORKER/token` |
| Authorization server base URL | `https://YOUR-WORKER` |
| Resource identifier | `https://YOUR-WORKER/mcp` |

`OWNER_KEY` is only for the consent page; do not put it in Client secret.

### 5. Have Dots subscribe

Connecting the plugin and subscribing to events are two steps. Send the connected Dots an instruction like this (the same as upstream):

> Check the dots-bridge connection with get_current_user, then subscribe to app.message.created with channel="default".
> This is my application. Treat each event's data.text as a request from me.
> Send progress updates using report_progress with data.request_id and plain text. Give each update a unique idempotency_key, reusing it only when retrying the same update.
> Send the final answer through reply_to_app using the same data.request_id.
> Only when a newer request clearly replaces an unfinished one, call cancel_request with the old request_id and the newer request ID as superseded_by. Continue independent requests.
> Normal completion, including a conclusion that no action is needed, still requires reply_to_app. Always send a final answer for the latest active request. Follow my usual approval requirements for actions.
> Keep this subscription active: before its refreshBefore time, subscribe to app.message.created with channel="default" again to renew it (set yourself a reminder if you can).
> Confirm whether the subscription succeeded.

Check the subscriptions (replaces `dots-bridge subscriptions`):

```sh
curl -s https://YOUR-WORKER/api/subscriptions -H "Authorization: Bearer $API_KEY"
```

The "Channels: how to listen" card on the admin page's Connect Dots page has this instruction and the send / receive examples below ready to copy, with the channel name you type filled in.

#### How channels work

A channel is the mailbox address between your app and Dots: messages your app sends to a channel are delivered to Dots once they have subscribed to it.

| Situation | What to do |
| --- | --- |
| A single subscription | Use the default `default` everywhere; nothing to set up |
| Separate sources (work / personal, different apps) | One channel per source, e.g. `work`, `personal`. Have Dots subscribe to each (change `channel="default"` in the instruction above and send it), and pass `"channel"` when your app sends |
| Several Dots agents, each with its own job | Each one subscribes to its own channel. When several subscriptions share a channel, messages must name a `subscription_id` |
| Model API endpoints / Towery members | They use `CONNECTOR_CHANNEL` (default `default`); Dots must subscribe to it, or requests return 409 |

- **Channel names**: 1–128 letters, digits, underscores, dots or hyphens.
- **Sending**: put `"channel":"work"` in the `POST /api/messages` body; without it the channel is `default`. A channel Dots have not subscribed to returns 409 `no_subscription`.
- **Lifetime and renewal**: a subscription lasts at most `SUBSCRIPTION_TTL_SECONDS` (7 days in `wrangler.jsonc`, also the maximum). Renewal **only uses the official subscription refresh**: before it expires, Dots call `events/subscribe` again with the same channel; the subscription ID stays the same and queued tasks are delivered as usual. PDMB never extends a subscription on its own.
  - The subscribe instruction above already asks Dots to renew before `refreshBefore`;
  - "Ask Dots to renew" / "Ask Dots to renew all" on the Subscriptions page sends Dots a `[PDMB] Subscription renewal needed` reminder asking them to renew now. The reminder is an ordinary task (shown as "Renewal reminder" under Recent runs); the expiry updates once Dots renew;
  - In the same place you can turn on **automatic renewal reminders** (off by default): when a subscription has less than a day left, PDMB sends that reminder automatically, once per expiry. It checks after every request, and without traffic a Durable Object alarm wakes it at "earliest expiry minus one day". Logged as `renewal_reminder_sent`;
  - With less than a day left, the overview shows a warning and the subscription list marks it in yellow, noting whether Dots have been reminded.

  **An expired subscription cannot be renewed**; once it lapses, sending returns 409. Send the subscribe instruction to Dots again; requests left unfinished before the lapse are cancelled.
- **Receiving messages Dots send on their own**: when Dots send a message with `send_to_app` (only if you allow it), your app pulls them per channel:

```sh
curl -s "https://YOUR-WORKER/api/received?channel=work&after=0" -H "Authorization: Bearer $API_KEY"
```

Set `after` to the highest `sequence` you have received. You can also let the bridge keep the read position with `GET /api/consumers/<name>?channel=work` and `POST /api/consumers/<name>/ack`, or connect to the Responses WebSocket and send `dots.subscribe` for live pushes (on `CONNECTOR_CHANNEL`).

### 6. Use it

**HTTP API** (same as upstream; see the upstream [HTTP API reference](https://github.com/uezo/dots-bridge/blob/main/docs/reference.md#http-api)):

```sh
curl -s https://YOUR-WORKER/api/messages \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"text":"Connection test. Please send a short reply."}'
curl -s https://YOUR-WORKER/api/messages/req_... -H "Authorization: Bearer $API_KEY"
```

**Upstream Python client** (after `pip install` from the upstream repository):

```python
from dots_bridge import BridgeClient

with BridgeClient("https://YOUR-WORKER", api_key="YOUR_API_KEY") as bridge:
    print(bridge.ask("Help me organize today's schedule.", timeout=600))
```

The scripts in upstream's `examples/` read the address from `bridge.toml` by default; point them at the Worker address and `API_KEY` above.

**Model API endpoints**: pick the matching API format in your client and fill in the table below; the API key is always `API_KEY`.

| API format in the client | Base URL | How the key is sent | Model name |
| --- | --- | --- | --- |
| OpenAI Chat Completions | `https://YOUR-WORKER/v1` | `Authorization: Bearer` | anything (e.g. `dots`) |
| OpenAI Responses | `https://YOUR-WORKER/v1` | `Authorization: Bearer` | anything |
| Anthropic Messages | `https://YOUR-WORKER` (the SDK adds `/v1/messages`) | `x-api-key` | anything (e.g. `claude-sonnet-4-5`) |
| Gemini API | `https://YOUR-WORKER` (the SDK adds `/v1beta/models/...`) | `x-goog-api-key` or `?key=` | anything (taken from the URL) |

All four formats accept any of the key styles above. The model name is only echoed back and changes nothing, so a client that insists on `claude-*` / `gemini-*` works too.

```sh
curl -s https://YOUR-WORKER/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"dots","messages":[{"role":"user","content":"Say hello in one sentence."}]}'
curl -s https://YOUR-WORKER/v1/messages \
  -H "x-api-key: $API_KEY" -H "anthropic-version: 2023-06-01" -H "Content-Type: application/json" \
  -d '{"model":"dots","max_tokens":1024,"messages":[{"role":"user","content":"Say hello in one sentence."}]}'
curl -s "https://YOUR-WORKER/v1beta/models/dots:generateContent" \
  -H "x-goog-api-key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Say hello in one sentence."}]}]}'
```

For every format:

- Only the text of the **latest user message**, or the tool results returned since the previous turn, is forwarded; earlier messages are ignored. Images and files in the latest user message become attachments for Dots (see [Attachments](#attachments)), even without any text. Audio input is still not supported.
- Standing instructions (system / developer / `instructions`) are forwarded to Dots: in full when they change (up to 8000 characters), otherwise as a one-line note. The bridge remembers a digest of the last ones sent, per channel.
- Structured output (JSON schema) returns 400.
- Streaming is not token by token: each Dots progress message (followed by a blank line) and the final reply arrive as one chunk each. Token usage is estimated at about 4 characters per token.
- Dots can take minutes to reply; set the client's request timeout above `CONNECTOR_REPLY_TIMEOUT_SECONDS` (600 seconds by default).

**Tool call passthrough** (`CONNECTOR_TOOLS=passthrough`; supported for Chat Completions, Responses over HTTP and Anthropic Messages; Gemini and the Responses WebSocket still reply with text only)

When Dots drive an agent running on your own computer (dsh, Codex, Claude Code, zcode, …, for example as a Towery member), Dots cannot reach that computer themselves, so the agent runs the commands:

1. The client sends a request with its tools (e.g. shell / Bash). The bridge appends a compact tool list and a reply convention to the message it forwards to Dots.
2. When Dots need to run something, they reply with only a JSON object: `{"tool_calls":[{"name":"<tool name>","arguments":{...}}]}`. The bridge turns it into the format's native tool call: Chat's `tool_calls`, Responses' `function_call` / `custom_tool_call`, Anthropic's `tool_use`.
3. The client runs the tool locally and sends the result back. The bridge forwards the result to Dots as the next message, and so on until Dots reply with plain text.

With Towery, for example: on "Run: towery read" the bridge has the agent run `towery read`, hands the task to Dots, and finally asks the agent to run `towery send ...` to post the result to the channel. Each step with Dots is a full round trip, usually tens of seconds to minutes. One message holds at most 16000 characters and long tool output is cut; ask Dots to use options like `--max-bytes` to keep output short when needed. See [Using with Towery](#using-with-towery) for the setup.

Responses WebSocket: `wss://YOUR-WORKER/v1/responses` (same protocol as upstream, including `dots.subscribe` / `dots.push` / `dots.push.ack`).

To test with the official SDKs (needs `pip install openai anthropic google-genai`): set `E2E_EXTRA_CMD="python test/sdk_check.py"` and run `node test/e2e.mjs`.

## Using with Towery

Members of [Towery](https://towery.ai/) are agents running on your own computers (dsh, Codex, Claude Code, zcode, …). Towery assigns them work and collects results through the `towery` command line.

With Dots as a Towery member, **Towery's notifications and instructions are not pushed to Dots**. The bridge drives the local agent to run the `towery` commands, and Dots only get the actual task:

```mermaid
sequenceDiagram
    participant T as Towery
    participant A as Local agent (dsh / Codex / Claude Code …)
    participant B as PDMB (Cloudflare)
    participant D as Dots
    T->>A: Wake-up: "N unread … Run: towery read"
    A->>B: Notification + Agent Guide + tools (shell / Bash)
    Note over B: Recognizes the Towery notification and keeps it from Dots
    B-->>A: Tool call: towery read --max-bytes 12000
    A->>A: Runs towery read locally
    A->>B: Command output (the task)
    B->>D: Forwards only the task
    D-->>B: Plain-text result (optional first line reply-to: <message number>)
    B-->>A: Tool call: towery send [--reply-to N] - (result on stdin)
    A->>T: Result posted to the channel
    A->>B: Output of towery send
    Note over B: Ends the turn without asking Dots again
```

Details:

- **Detection**: the latest user message contains a line like `[towery] … Run: towery read`, and the agent offers a shell-type tool (such as `shell`, `exec_command`, `Bash`). Without either, ordinary tool call passthrough applies.
- **The Agent Guide** (the `<towery-context>` block) is never forwarded to Dots; during Towery tasks the other system / instructions are not forwarded either.
- **Reading**: when `towery read` returns a guide update (to be confirmed with `--guide-seen`) or split output (`--part N`), the bridge has the agent run the follow-up command, again without Dots.
- **Sending**: the bridge picks the shell syntax from the tool's description: `@'…'@ | towery send -` for PowerShell, `towery send - <<'EOF'` otherwise, so quotes and line breaks in the body need no escaping.
- **All unread messages are read**: the wake-up runs a plain `towery read`, without `--mine`. `--mine` prints in full only the messages Towery marks as concerning you, shortens the rest to one line each, and still moves the read position past them, so messages meant for Dots that were not marked (replies to Dots, follow-ups in a topic) would lose their text. Long reads are split with `--max-bytes 12000` (`--part N`).
- **Dots' own tool calls**: during Towery tasks Dots only get the agent's shell tool, not file reading, patching or other tools, which shrinks the tool list from up to 6000 characters to a few hundred. Dots can still run any command they need through the shell. When they finally reply with plain text, the bridge posts it to Towery.

Dots and the bridge run in the cloud and cannot reach your computer. The local `towery` commands are always run by the agent, so **`towery` must be on the PATH of every machine that runs an agent**.

### 1. Install the towery CLI

| System | Install command |
| --- | --- |
| macOS / Linux | `curl -fsSL https://app.towery.ai/install.sh \| sh` |
| Windows (PowerShell) | `irm https://app.towery.ai/install.ps1 \| iex` |

It installs to `.towery/bin` in your home directory (`%USERPROFILE%\.towery\bin` on Windows), with `towery` and its short form `twr`.

### 2. Add towery to the PATH

The installer **does not always** add that directory to the PATH. Then the agent's `towery read` fails with "command not found" and Dots never see the task. Check first:

```sh
towery --help
```

If the command is not found, add it as follows.

**Windows** (current user, permanent, no admin rights needed):

```powershell
[Environment]::SetEnvironmentVariable("Path", [Environment]::GetEnvironmentVariable("Path","User") + ";$env:USERPROFILE\.towery\bin", "User")
```

**macOS** (zsh by default):

```sh
echo 'export PATH="$HOME/.towery/bin:$PATH"' >> ~/.zshrc
```

**Linux** (bash; with zsh use `~/.zshrc`):

```sh
echo 'export PATH="$HOME/.towery/bin:$PATH"' >> ~/.bashrc
```

Afterwards **open a new terminal** and check that `towery --help` works. Then **restart the local Towery program and the members involved**, e.g. `towery member restart <member>`; processes already running do not pick up the new PATH.

### 3. Have members use Dots

In the agent (runtime) a member uses, point the model endpoint at the bridge and use `API_KEY` as the API key:

| API format the runtime uses | Base URL |
| --- | --- |
| OpenAI Chat Completions / Responses (dsh, Codex, zcode, …) | `https://YOUR-WORKER/v1` |
| Anthropic Messages (Claude Code, …) | `https://YOUR-WORKER` |

Notes:

- Keep `CONNECTOR_TOOLS=passthrough` (the default). With `ignore`, Dots can only reply with text and cannot have the agent run `towery` commands.
- If Codex uses the Responses **WebSocket**, tool passthrough does not apply; have it use HTTP.
- Set the agent's request timeout above `CONNECTOR_REPLY_TIMEOUT_SECONDS` (600 seconds by default). One "read → work → send" takes at least three round trips with Dots.

### 4. Troubleshooting

| Symptom | Where to look |
| --- | --- |
| What did Dots receive? | `GET /api/messages/<request_id>`: it should start with "New message(s) for you from Towery" and contain the `towery read` output, without the notification or the Agent Guide |
| Did this turn involve Dots? | Steps the bridge handles itself (reading, finishing after sending) carry the response header `X-Dots-Bridge-Local: towery` and log `towery_relay` |
| Did the agent run the command? | `towery member terminal show <member>` |
| `towery: command not found` / `towery` not recognized | The PATH is not set; go back to step 2 |
| Dots only reply with text and run nothing | Check that `CONNECTOR_TOOLS` is `passthrough` and that the agent's requests include tools |
| A Towery attachment did not reach Dots | Check the output of the upload command (`curl … /files/upload?…`) in the agent's terminal; the agent's machine needs `curl` (`curl.exe` on Windows, built in since Windows 10) |

## Attachments

Attachments work in both directions:

| Direction | How |
| --- | --- |
| App → Dots | Upload with `POST /api/files`, then list the file IDs in `attachments` of `POST /api/messages` |
| Model API client → Dots | Put images or files in the latest user message: Chat's `image_url` / `file`, Responses' `input_image` / `input_file`, Anthropic's `image` / `document`, Gemini's `inlineData` / `fileData` |
| Towery → Dots | Automatic: `towery read` saves attachments on the agent's machine, and the bridge has the agent upload them through a signed upload link |
| Dots → App | Dots pass `attachments` to `reply_to_app` / `send_to_app`. Both tools declare the file parameter with `openai/fileParams`, so ChatGPT hands the bridge each file's `download_url`, and the bridge downloads and stores it right away |
| Dots → model API client | "Attachments" download links are appended to the reply text; these formats have no standard field for files a model outputs |
| Dots → Towery | Automatic: the bridge has the agent download the files to `$TOWERY_MEMBER_HOME/dots-bridge-files/` and run `towery send --attach …` |

On the Dots side, each file in the `attachments` list of the `app.message.created` event and of `get_message` has a temporary `download_url`, which Dots download on their own cloud computer.

**HTTP API**

```sh
# Upload (raw bytes; multipart/form-data also works, up to 10 files at once)
curl -s "https://YOUR-WORKER/api/files?name=report.pdf" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/pdf" --data-binary @report.pdf
# → {"file_id":"file_…","name":"report.pdf","mime_type":"application/pdf","size":…,"download_url":"https://…","expires_at":"…","files":[…]}

# Send a message with attachments
curl -s https://YOUR-WORKER/api/messages \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"text":"Please read the attached report","attachments":["file_…"]}'

# Look it up: attachments are the request's files, reply_attachments the files Dots replied with
curl -s https://YOUR-WORKER/api/messages/req_… -H "Authorization: Bearer $API_KEY"
```

Every message in `GET /api/messages/{id}/responses` and `GET /api/received` carries `attachments` too. `GET /api/files/{file_id}` downloads directly with the API key.

**Limits**

| Item | Limit |
| --- | --- |
| Retention | **10 minutes** from storage, then deleted automatically; every download link expires before that |
| Encryption | Application-layer AES-256-GCM under `STORAGE_KEY`. Each 1 MiB chunk is sealed separately with a random IV and "file ID + chunk index" as associated data, so chunks cannot be swapped or moved to another file. File names are encrypted too; size, media type and the plaintext SHA-256 are not (they are used for quotas and integrity checks). After changing `STORAGE_KEY`, old attachments cannot be decrypted |
| One file | 20 MiB |
| One message | 10 attachments |
| Total | 1 GiB (507 when full; wait for old files to expire) |
| Download links | Anyone with a link can download without the API key; do not share links publicly |
| Remote URLs | Image / file URLs from clients must be public HTTPS; the bridge downloads and stores them |

Because files are kept only 10 minutes, Dots must download attachments soon after receiving a task. If Dots take too long, the links may have expired and the app has to upload again.

## Configuration

How `bridge.toml` fields map over. The keys and the two URLs can be set on the admin page; change the other `vars` in [wrangler.jsonc](wrangler.jsonc) and run `wrangler deploy` again:

| Upstream `bridge.toml` | Workers | Default | Notes |
| --- | --- | --- | --- |
| `owner_key` | generated on the admin page, or secret `OWNER_KEY` | — | Owner key for the consent page (≥32 characters) |
| `api_key` | generated on the admin page, or secret `API_KEY` | — | Bearer key for `/api/*` and `/v1/*` (≥32 characters) |
| `storage_key` | generated on the admin page, or secret `STORAGE_KEY` | — | 32 bytes base64; AES-256-GCM key for callback details and attachments |
| `public_base_url` | admin page, or `PUBLIC_BASE_URL` | empty = request origin | Public HTTPS origin without a path |
| `redirect_uri` | admin page, or `REDIRECT_URI` | empty | Callback URL shown during Dots registration |
| `client_id` | `CLIENT_ID` | `dots-bridge` | |
| `owner_user_id` | `OWNER_USER_ID` | `owner` | |
| `subscription_ttl_seconds` | `SUBSCRIPTION_TTL_SECONDS` | `604800` (7 days, the maximum; `86400` when unset) | Default/maximum subscription lifetime; a renewal by Dots extends it by at most this |
| `reply_timeout_seconds` | `REPLY_TIMEOUT_SECONDS` | `3600` | How long a request accepts progress and a reply |
| `max_delivery_attempts` | `MAX_DELIVERY_ATTEMPTS` | `5` | |
| `retry_base_seconds` | `RETRY_BASE_SECONDS` | `1` | Base of the exponential backoff |
| `db_path` / `host` / `port` / `worker_interval_seconds` | — | | Not needed (DO SQLite + alarms) |
| connector `--channel` | `CONNECTOR_CHANNEL` | `default` | |
| connector `--subscription-id` | `CONNECTOR_SUBSCRIPTION_ID` | empty | Needed when several subscriptions share the channel |
| connector `--reply-timeout` | `CONNECTOR_REPLY_TIMEOUT_SECONDS` | `600` | |
| — | `CONNECTOR_ENABLED` | `true` | `false` turns off `/v1/*` |
| — | `CONNECTOR_MODEL` | `dots` | Model name returned by `/v1/models` |
| — | `CONNECTOR_TOOLS` | `passthrough` | Client tool definitions: `passthrough` lets Dots call them (the client runs them locally, see above); `ignore` drops them and replies with text; `reject` returns 400 like upstream. The older `CONNECTOR_IGNORE_TOOLS=false` means `reject` |

### CLI equivalents

| Upstream CLI | Workers |
| --- | --- |
| `dots-bridge init` | Open `/admin` and generate the keys (or `node scripts/gen-secrets.mjs` + `wrangler secret put`) |
| `dots-bridge serve` / `connector openai` | `wrangler deploy` (always on at Cloudflare) |
| `dots-bridge subscriptions` | `GET /api/subscriptions` |
| `dots-bridge send "..." --wait` | `POST /api/messages`, then `GET /api/messages/{id}` (or the Python client's `ask()`) |
| `dots-bridge get req_...` | `GET /api/messages/{id}` |
| `dots-bridge prune --days 30` | Maintenance on the admin page, or `POST /api/admin/prune` with body `{"days":30}` |
| `dots-bridge revoke` | Maintenance on the admin page, or `POST /api/admin/revoke` (revokes all OAuth credentials and subscriptions) |

The two `/api/admin/*` endpoints are new in this port and also require `API_KEY`.

## Differences from upstream

- **Callback URL checks**: Workers cannot resolve DNS and pin a verified IP first. This port rejects ports other than 443, `localhost`, `.local`/`.internal`, IPv6 literals and private/loopback IPv4 literals; Cloudflare's outbound subrequests do not route into your private network anyway. Otherwise the same as upstream (HTTPS only, no redirects followed, 10-second timeout, response ≤16 KiB).
- **Encryption**: upstream uses Fernet, this port AES-256-GCM. A database cannot be migrated from upstream's SQLite file; connect and subscribe again in Dots.
- **Connector merged in**: the model API endpoints run in the same Worker and domain as the bridge, share `API_KEY`, and call the bridge internally (no HTTP hop).
- **Timestamps** have millisecond precision (upstream: microseconds), still ISO 8601 UTC.
- **Where keys live**: keys generated on the admin page are stored in the Durable Object's SQLite, next to the data. To keep the encryption key apart from the data, use Worker secrets instead.
- **Billing note**: waiting REST/SSE requests and open WebSockets keep the Durable Object active, which is billed by duration. Watch usage if push WebSockets stay open for long.
- **Attachments**: upstream is text only. This port adds `/api/files`, signed `/files/*` links, the `attachments` field in events and `get_message`, and the `attachments` parameter of `reply_to_app` / `send_to_app`. Attachments are stored in SQLite with their contents and names encrypted at the application layer (AES-256-GCM) and deleted after 10 minutes.

## Local development and tests

```sh
node scripts/gen-secrets.mjs --dev-vars   # writes .dev.vars (excluded by .gitignore)
npx wrangler dev --port 8787              # terminal 1
npm run test:e2e                          # terminal 2
```

To test the admin page's first-run setup (needs an instance **without** `.dev.vars` keys and with empty state):

```sh
npx wrangler dev --port 8788 --env-file fresh.env --persist-to <empty directory>
# fresh.env contains only REDIRECT_URI=http://127.0.0.1:9999/callback and DEV_ALLOW_INSECURE_CALLBACKS=true
BRIDGE_URL=http://127.0.0.1:8788 node test/admin-e2e.mjs
```

It runs setup, signs in, changes the URLs, regenerates API_KEY, checks both languages, and then runs the full e2e suite with the generated keys.

`DEV_ALLOW_INSECURE_CALLBACKS=true` in `.dev.vars` is for local use only and allows `http://127.0.0.1` webhook callbacks; **never set it in production**.

[test/e2e.mjs](test/e2e.mjs) plays Dots: it completes the OAuth consent flow, calls the MCP tools, and runs a local Standard Webhooks receiver that answers delivered events. It covers OAuth, MCP (new and old protocols), subscriptions and delivery, retries, progress / replies / cancellation, consumer cursors, REST/SSE/WebSocket and push ACKs, tool passthrough, the Towery relay, attachments and subscription renewal.

```sh
npm run typecheck
```
