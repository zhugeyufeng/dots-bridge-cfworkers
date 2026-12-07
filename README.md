# Personal Dots MCP Bridge（PDMB）

**中文** | [English](README.en.md)

**Personal Dots MCP Bridge**（个人 Dots 消息桥接工具，简称 **PDMB**）：把你自己的应用、模型 API 客户端和 Towery 接到 **OpenAI Dots**（ChatGPT 里常驻的 AI agent，下文简称 Dots）上的单用户 MCP 服务。下文提到的“网桥”“MCP 服务”都指 PDMB。代码仓库仍叫 `dots-bridge-cfworkers`，MCP 服务信息里的 `name` 仍是 `dots-bridge`（兼容上游客户端），`title` 是 `Personal Dots MCP Bridge (PDMB)`。

- **代码仓库**：<https://github.com/zhugeyufeng/dots-bridge-cfworkers>
- **语言**：本文档另有[英文版](README.en.md)；管理后台支持中文 / English，右上角切换（会记住选择；第一次访问按浏览器语言）。

它把 [uezo/dots-bridge](https://github.com/uezo/dots-bridge)（Python 版，v0.6.0）移植到 **Cloudflare Workers + Durable Objects (SQLite)** 上运行。
不再需要自己的服务器、ngrok 隧道或常驻进程：一次 `wrangler deploy` 就得到一个公网 HTTPS 地址，Dots 通过 MCP Events 与你的应用双向通信。

> [!NOTE]
> 非官方项目，与 OpenAI、上游作者均无关联。原项目为 MIT 协议，本移植同样使用 MIT（见 [LICENSE](LICENSE)）。

## 功能（与上游保持一致）

- **MCP 服务器 `/mcp`**：工具 `get_current_user`、`get_message`、`report_progress`、`reply_to_app`、`cancel_request`、`send_to_app`；草案 Events 方法 `events/list|subscribe|unsubscribe`（事件 `app.message.created`，Webhook 投递）。
  同时支持 MCP 2026-07-28（`server/discover`、逐请求 `_meta` 信封、`Mcp-Method`/`Mcp-Name` 头）和旧版 `initialize` 握手。
- **单用户 OAuth**：预注册公共客户端 + PKCE S256、所有者密钥同意页、刷新令牌轮换与重放检测、令牌撤销；只存令牌摘要。
- **应用 HTTP API `/api/*`**：与上游完全相同的路径和 JSON，**上游的 Python 客户端（`BridgeClient` / `AsyncBridgeClient`）可直接指向 Worker 地址使用**。
- **模型 API 兼容接口**（内置，无需单独起 connector 进程），把 Dots 当成一个"模型"接入各类客户端：
  - OpenAI Chat Completions：`/v1/chat/completions`（REST / SSE）
  - OpenAI Responses：`/v1/responses`（HTTP / SSE，以及 WebSocket，含 `dots.subscribe` 推送与 ACK）
  - Anthropic Messages：`/v1/messages`（REST / SSE）、`/v1/messages/count_tokens`
  - Gemini API：`/v1beta/models/{model}:generateContent`、`:streamGenerateContent`（`?alt=sse` 或 JSON 数组）、`:countTokens`
- **可靠投递**：Standard Webhooks 签名、回调挑战校验、指数退避重试（尊重 `Retry-After`）、30 秒租约、410 自动删除订阅。
- **附件**（本移植新增，双向）：应用、模型 API 客户端和 Towery 都可以把文件交给 Dots；Dots 也可以在回复里附带文件（通过 ChatGPT Apps SDK 的 `openai/fileParams`）。文件存放在 Durable Object 的 SQLite 里，内容和文件名都经过**应用层加密**（AES-256-GCM，密钥为 `STORAGE_KEY`），**保留 10 分钟**，用带签名的临时链接访问。详见[附件](#附件)。

## 架构

```mermaid
flowchart LR
    App[你的应用 / Agent]
    OAI[OpenAI / Anthropic / Gemini 客户端]
    subgraph CF[Cloudflare]
      W[Worker 入口] --> DO[(BridgeObject<br/>Durable Object + SQLite)]
    end
    Dots[OpenAI Dots]
    App <-->|HTTP /api/*| W
    OAI <-->|REST / SSE / WS /v1/* /v1beta/*| W
    Dots -->|MCP /mcp + OAuth| W
    DO -->|Webhook（Alarm 驱动）| Dots
```

- 所有请求都转发到**同一个**命名 Durable Object（对应上游“单 worker + SQLite”的单用户设计）。它持有 SQLite 数据库、串行化写入，并用 **DO Alarm** 代替上游的后台投递循环。
- 回复/进度写入后会在同一对象内立即唤醒正在等待的 REST、SSE、WebSocket 请求（无需轮询数据库）。

| 上游 Python 模块 | 本仓库 |
| --- | --- |
| `app.py`（Starlette 路由 + HTTP API） | [src/bridge-do.ts](src/bridge-do.ts) |
| `bridge.py`（业务逻辑 + 投递 worker） | [src/bridge.ts](src/bridge.ts) |
| `store.py`（SQLite） | [src/store.ts](src/store.ts) |
| `auth.py` + MCP SDK OAuth 端点 | [src/oauth.ts](src/oauth.ts) |
| `mcp.py` + FastMCP | [src/mcp.ts](src/mcp.ts) |
| `webhooks.py` | [src/webhooks.ts](src/webhooks.ts) |
| `connectors/openai.py`、`_openai_protocol.py`、`_websocket_push.py` | [src/openai/](src/openai/) |
| `bridge.toml` | `wrangler.jsonc` 的 `vars` + Worker Secrets |

## 部署

需要 Node.js 22.12+ 和一个 Cloudflare 账号（Durable Objects 的 SQLite 后端在 Workers 免费计划中可用）。

### 1. 安装并登录

```sh
git clone <本仓库> && cd dots-bridge-cfworkers
npm install
npx wrangler login
```

### 2. 首次部署，拿到公网地址

```sh
npx wrangler deploy
```

输出里会有类似 `https://dots-bridge.<你的子域>.workers.dev` 的地址（下文记为 `https://YOUR-WORKER`）。
也可以在 Cloudflare 后台连接 GitHub 仓库，由 Workers Builds 自动部署（部署命令 `npx wrangler deploy`）。

### 3. 打开管理页面，一键生成密钥

部署后**立即**打开 `https://YOUR-WORKER/admin`：

1. 首次访问显示“初始化”页面，点击 **生成密钥并完成初始化**。Worker 会随机生成 `OWNER_KEY`、`API_KEY`、`STORAGE_KEY` 并保存在 Durable Object 中。
2. 页面会显示一次 `OWNER_KEY` 和 `API_KEY`，请保存好。`OWNER_KEY` 是登录管理页面和 OAuth 同意页的密码；`API_KEY` 之后也能在管理页面查看。
3. 之后访问 `/admin` 需用 `OWNER_KEY` 登录。管理页面右上角可以切换中文 / English，并有指向 GitHub 仓库的链接；顶部的菜单分为四页：

   | 页面 | 地址 | 内容 |
   | --- | --- | --- |
   | 概览 | `/admin` | MCP 服务状态：正常运行时间（从本次部署起算，部署时间来自 `version_metadata` 绑定）、部署以来处理的任务数（已回复 / 失败或超时 / 进行中）和平均耗时，以及待办事项；**最近运行**：最近一次任务是否正常（已回复 / 处理中 / 投递失败 / 超时等），最近 5 次任务的来源、状态、耗时、请求摘要和回复摘要，点“展开完整内容”可看完整的请求和 Dots 的回复；以及平均耗时、最长耗时、平均首次进度时间。这一块**每 5 秒自动刷新**（已展开的行保持展开），等待中的任务耗时每秒更新，切回标签页时会立即刷新 |
   | 连接 Dots | `/admin/connect` | 填写 Dots 插件所需的全部地址（MCP URL、Authorization URL、Token URL 等）；**模型 API 兼容接口**：OpenAI Chat / Responses、Anthropic、Gemini 各自的 Base URL（可一键复制）、完整路径和密钥传法；**频道使用说明**（订阅指令、发送和接收示例，输入频道名自动替换）；查看订阅的剩余时间，**通知 Dots 续期**（单个或全部，由 Dots 用官方刷新机制续订）或删除订阅，开关**自动提醒续期**，OAuth 授权数 |
   | 地址与密钥 | `/admin/config` | 设置 `PUBLIC_BASE_URL` 和 `REDIRECT_URI`（保存后立即生效，无需重新部署）；查看 / 重新生成 `API_KEY`，重新生成 `OWNER_KEY` |
   | 维护 | `/admin/maintenance` | 清理旧请求，撤销全部 OAuth 凭据和订阅 |

> [!WARNING]
> 第一个完成初始化的人会成为这个网桥的所有者，所以部署后请马上完成这一步。初始化只能进行一次。

**可选：改用 Worker Secret。** 如果更希望把密钥放在 Cloudflare 的 Secret 中，运行 `node scripts/gen-secrets.mjs`，再用 `npx wrangler secret put OWNER_KEY`（以及 `API_KEY`、`STORAGE_KEY`）设置。
Secret 和 `wrangler.jsonc` 中非空的 `vars` 总是**优先**于管理页面保存的值，并在管理页面中显示为只读。已经用管理页面初始化后，不要再另设一个不同的 `STORAGE_KEY` Secret，否则已保存的订阅和附件将无法解密。

### 4. 在 Dots 中注册插件

1. 在 [ChatGPT 插件页面](https://chatgpt.com/plugins) 注册自定义 MCP 服务器，MCP URL 填 `https://YOUR-WORKER/mcp`，认证选 OAuth。管理页面的“在 Dots 中注册插件”一栏列出了要填写的全部内容。
2. 把注册界面显示的 **OAuth 回调 URL** 填到管理页面的 `REDIRECT_URI` 并保存；`PUBLIC_BASE_URL` 建议设为 `https://YOUR-WORKER`。
3. 按下表完成注册并连接；在同意页输入 `OWNER_KEY`。

| 字段 | 值 |
| --- | --- |
| OAuth client | Predefined / manually registered |
| Client ID | `dots-bridge`（与 `CLIENT_ID` 一致） |
| Client secret | 留空 |
| Token endpoint authentication method | `none` |
| Scopes | `events:read messages:reply` |
| Authorization URL | `https://YOUR-WORKER/authorize` |
| Token URL | `https://YOUR-WORKER/token` |
| Authorization server base URL | `https://YOUR-WORKER` |
| Resource identifier | `https://YOUR-WORKER/mcp` |

`OWNER_KEY` 只在同意页使用，不要填到 Client secret。

### 5. 让 Dots 订阅事件

连接插件与订阅事件是两步。给已连接的 Dots 发送类似指令（与上游相同）：

> Check the dots-bridge connection with get_current_user, then subscribe to app.message.created with channel="default".
> This is my application. Treat each event's data.text as a request from me.
> Send progress updates using report_progress with data.request_id and plain text. Give each update a unique idempotency_key, reusing it only when retrying the same update.
> Send the final answer through reply_to_app using the same data.request_id.
> Only when a newer request clearly replaces an unfinished one, call cancel_request with the old request_id and the newer request ID as superseded_by. Continue independent requests.
> Normal completion, including a conclusion that no action is needed, still requires reply_to_app. Always send a final answer for the latest active request. Follow my usual approval requirements for actions.
> Keep this subscription active: before its refreshBefore time, subscribe to app.message.created with channel="default" again to renew it (set yourself a reminder if you can).
> Confirm whether the subscription succeeded.

检查订阅（替代 `dots-bridge subscriptions`）：

```sh
curl -s https://YOUR-WORKER/api/subscriptions -H "Authorization: Bearer $API_KEY"
```

管理页面“连接 Dots”页的“频道使用说明”卡片里，这段订阅指令和下面的发送、接收示例都可以直接复制；输入频道名后会自动替换。

#### 频道（channel）怎么用

频道是应用和 Dots 之间的“收件地址”。Dots 订阅了哪个频道，应用发到这个频道的消息才会投递给它。

| 场景 | 做法 |
| --- | --- |
| 只有一个订阅 | 全部用默认的 `default`，不用特别设置 |
| 按来源分开任务（工作 / 个人、不同应用） | 每个来源用一个频道，例如 `work`、`personal`。让 Dots 分别订阅（把上面的指令里 `channel="default"` 改成对应名字，发给 Dots），应用发消息时带上 `"channel"` |
| 多个 Dots 智能体各管一摊 | 每个都订阅自己的频道。同一频道有多个订阅时，发消息需要带 `subscription_id` |
| 模型 API 兼容接口 / Towery 成员 | 走 `CONNECTOR_CHANNEL`（默认 `default`），Dots 必须订阅这个频道，否则请求会返回 409 |

- **频道名**：1–128 个字母、数字、下划线、点或连字符。
- **发送**：`POST /api/messages` 的 body 里带 `"channel":"work"`；不写就是 `default`。没有 Dots 订阅的频道会返回 409 `no_subscription`。
- **有效期与续订**：订阅最长 `SUBSCRIPTION_TTL_SECONDS`（`wrangler.jsonc` 里设为 7 天，这也是上限）。续订**只走官方的订阅刷新机制**：由 Dots 在到期前用同一个频道再调用一次 `events/subscribe`，订阅 ID 不变，排队的任务照常投递。PDMB 不会单方面延长订阅。
  - 上面的订阅指令已经要求 Dots 在 `refreshBefore` 之前自己续订；
  - 管理页面“连接 Dots”→“订阅”里的“通知 Dots 续期” / “全部通知 Dots 续期”会给对应的 Dots 发一条 `[PDMB] Subscription renewal needed` 提醒，请它马上续订。提醒是一条普通任务（在“最近运行”里显示为“续订提醒”），Dots 续订后到期时间会更新；
  - 在同一处**开启自动提醒续期**（默认关闭）：订阅剩余不到 1 天时，PDMB 自动给 Dots 发上面的提醒，每次到期只发一次。每次有请求时检查一次；没有请求时，Durable Object 的定时器会在“最早到期时间减 1 天”时唤醒。日志里记为 `renewal_reminder_sent`；
  - 剩余不到 1 天时，概览页会提醒，订阅列表里也会标黄，并注明是否已提醒 Dots。

  **已经过期的订阅不能续期**，过期后应用发消息会返回 409。这时把订阅指令再发给 Dots 一次即可，过期前未完成的请求会被取消。
- **接收 Dots 主动发来的消息**：Dots 用 `send_to_app` 发消息（需要你授权它这样做），应用按频道拉取：

```sh
curl -s "https://YOUR-WORKER/api/received?channel=work&after=0" -H "Authorization: Bearer $API_KEY"
```

`after` 填上次拿到的最大 `sequence`。也可以用 `GET /api/consumers/<名字>?channel=work` 和 `POST /api/consumers/<名字>/ack` 让 bridge 记录读取位置，或者连 Responses WebSocket 发 `dots.subscribe` 接收实时推送（频道为 `CONNECTOR_CHANNEL`）。

### 6. 使用

**HTTP API**（与上游一致，详见上游 [HTTP API 参考](https://github.com/uezo/dots-bridge/blob/main/docs/reference.md#http-api)）：

```sh
curl -s https://YOUR-WORKER/api/messages \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"text":"Connection test. Please send a short reply."}'
curl -s https://YOUR-WORKER/api/messages/req_... -H "Authorization: Bearer $API_KEY"
```

**上游 Python 客户端**（`pip install` 上游仓库后）：

```python
from dots_bridge import BridgeClient

with BridgeClient("https://YOUR-WORKER", api_key="YOUR_API_KEY") as bridge:
    print(bridge.ask("Help me organize today's schedule.", timeout=600))
```

上游 `examples/` 里的脚本默认从 `bridge.toml` 读取地址，改成上面的 Worker 地址和 `API_KEY` 即可。

**模型 API 兼容接口**：在客户端里选对应的 API 格式，按下表填写，API key 统一填 `API_KEY`。

| 客户端里的 API 格式 | Base URL | 密钥的传法 | 模型名 |
| --- | --- | --- | --- |
| OpenAI Chat Completions | `https://YOUR-WORKER/v1` | `Authorization: Bearer` | 任意（如 `dots`） |
| OpenAI Responses | `https://YOUR-WORKER/v1` | `Authorization: Bearer` | 任意 |
| Anthropic Messages | `https://YOUR-WORKER`（SDK 会自己拼 `/v1/messages`） | `x-api-key` | 任意（如 `claude-sonnet-4-5`） |
| Gemini API | `https://YOUR-WORKER`（SDK 会自己拼 `/v1beta/models/...`） | `x-goog-api-key` 或 `?key=` | 任意（取自 URL） |

四种格式都接受上表中任一种密钥传法。模型名只会原样回显，不影响结果，所以客户端要求填 `claude-*` / `gemini-*` 也没关系。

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

对所有格式都适用：

- 只转发**最后一条用户消息**中的文本，或者上一轮之后返回的工具结果，历史消息会被忽略。最后一条用户消息里的图片和文件会作为附件交给 Dots（见[附件](#附件)）；只有图片、没有文字也可以。音频输入仍然不支持。
- system / developer / `instructions` 等常驻指令会转给 Dots：内容变化时转发全文（最多 8000 字），没变时只附一行说明。bridge 按频道记录上次发送的摘要。
- 结构化输出（JSON schema）会返回 400。
- 流式响应不是逐 token 生成：Dots 的进度消息（后接空行）和最终回复各算一块。返回的 token 用量是按"4 个字符 ≈ 1 token"估算的。
- Dots 回复可能要几分钟，客户端的请求超时要设得比 `CONNECTOR_REPLY_TIMEOUT_SECONDS`（默认 600 秒）长。

**工具调用透传**（`CONNECTOR_TOOLS=passthrough`，Chat Completions、Responses HTTP 和 Anthropic Messages 支持；Gemini 与 Responses WebSocket 仍只回复文本）

用 Dots 驱动在本机运行的 agent（dsh、Codex、Claude Code、zcode 等，例如作为 Towery 成员）时，Dots 本身碰不到你的电脑，命令要由这些 agent 执行：

1. 客户端带着工具（如 shell / Bash）发来请求。bridge 把精简后的工具列表和回复约定附在消息后面，一并转给 Dots。
2. Dots 需要执行命令时，只回复一个 JSON 对象：`{"tool_calls":[{"name":"<工具名>","arguments":{...}}]}`。bridge 把它转换成该格式原生的 tool call：Chat 的 `tool_calls`、Responses 的 `function_call` / `custom_tool_call`、Anthropic 的 `tool_use`。
3. 客户端在本机执行工具，再把结果发回。bridge 把结果整理成下一条消息交给 Dots，如此循环，直到 Dots 回复普通文本。

以 Towery 为例：Dots 收到"Run: towery read"，由 bridge 让 agent 执行 `towery read` 读出任务后再交给 Dots 处理，最后请求执行 `towery send ...` 把结果发回频道。注意，Dots 每走一步都是一次完整的往返，通常要几十秒到几分钟。单条消息最多 16000 字，过长的工具输出会被截断，必要时请让 Dots 使用 `--max-bytes` 之类的参数控制输出长度。具体配置见下文[配合 Towery 使用](#配合-towery-使用)。

Responses WebSocket：`wss://YOUR-WORKER/v1/responses`（协议与上游相同，包括 `dots.subscribe` / `dots.push` / `dots.push.ack`）。

用官方 SDK 自测（需要 `pip install openai anthropic google-genai`）：设置 `E2E_EXTRA_CMD="python test/sdk_check.py"` 后运行 `node test/e2e.mjs`。

## 配合 Towery 使用

[Towery](https://towery.ai/) 的成员是跑在你自己电脑上的 agent（dsh、Codex、Claude Code、zcode 等）。Towery 通过 `towery` 命令行给成员派活、收结果。

把 Dots 接成 Towery 成员后，**Towery 的通知和指令都不会推给 Dots**。由 bridge 驱动本机 agent 去执行 `towery` 命令，Dots 只收到真正的任务内容：

```mermaid
sequenceDiagram
    participant T as Towery
    participant A as 本机 agent（dsh / Codex / Claude Code …）
    participant B as PDMB（Cloudflare）
    participant D as Dots
    T->>A: 唤醒："N unread … Run: towery read"
    A->>B: 通知 + Agent Guide + 工具（shell / Bash）
    Note over B: 识别出 Towery 通知，不转给 Dots
    B-->>A: tool call：towery read --max-bytes 12000
    A->>A: 在本机执行 towery read
    A->>B: 命令输出（任务内容）
    B->>D: 只转发任务内容
    D-->>B: 纯文本结果（可选首行 reply-to: <消息号>）
    B-->>A: tool call：towery send [--reply-to N] -（结果经 stdin 传入）
    A->>T: 结果回到频道
    A->>B: towery send 的输出
    Note over B: 直接结束本轮，不再找 Dots
```

细节：

- **识别方式**：最新一条用户消息里有 `[towery] … Run: towery read` 这样的行，并且 agent 带了 shell 类工具（如 `shell`、`exec_command`、`Bash`）。缺任一条件时，按普通的工具调用透传处理。
- **Agent Guide**（`<towery-context>` 块）始终不转给 Dots。在 Towery 任务里，其余 system / instructions 也不转发。
- **读消息**：如果 `towery read` 返回的是指南更新（需要 `--guide-seen` 确认）或分段输出（`--part N`），bridge 会让 agent 继续执行对应命令，也都不经过 Dots。
- **发结果**：bridge 根据工具描述判断 shell 类型。PowerShell 用 `@'…'@ | towery send -`，其他用 `towery send - <<'EOF'`，所以正文里的引号和换行都不需要转义。
- **读取全部未读消息**：唤醒后执行普通的 `towery read`，不加 `--mine`。`--mine` 只完整显示 Towery 标记为“与你有关”的消息，其余每条压成一行摘要，读取位置还会越过它们。这样一来，别人发给 Dots 但没被标记的消息（例如回复 Dots 的消息、话题里的跟进）就读不到正文了。内容过长时按 `--max-bytes 12000` 分段读取（`--part N`）。
- **Dots 自己的工具调用**：Towery 任务里只给 Dots 提供 agent 的 shell 工具，不附带读文件、打补丁等其他工具，工具说明从最多 6000 字缩到几百字。Dots 仍然可以通过 shell 在本机执行任何需要的命令。等它最后回复纯文本，bridge 再发回 Towery。

Dots 和 bridge 都在云端，碰不到你的电脑。本机的 `towery` 命令始终由 agent 执行，所以**运行 agent 的每台机器上，`towery` 都必须能在 PATH 里找到**。

### 1. 安装 towery 命令行

| 系统 | 安装命令 |
| --- | --- |
| macOS / Linux | `curl -fsSL https://app.towery.ai/install.sh \| sh` |
| Windows（PowerShell） | `irm https://app.towery.ai/install.ps1 \| iex` |

默认安装到用户目录下的 `.towery/bin`（Windows 是 `%USERPROFILE%\.towery\bin`），里面有 `towery` 和简写 `twr`。

### 2. 把 towery 加进 PATH

安装程序**不一定**会把这个目录加进 PATH。这时 agent 执行 `towery read` 会报"找不到命令"，Dots 就读不到任务。先检查一下：

```sh
towery --help
```

如果找不到命令，按下面的方法添加。

**Windows**（当前用户，永久生效，不需要管理员权限）：

```powershell
[Environment]::SetEnvironmentVariable("Path", [Environment]::GetEnvironmentVariable("Path","User") + ";$env:USERPROFILE\.towery\bin", "User")
```

**macOS**（默认 zsh）：

```sh
echo 'export PATH="$HOME/.towery/bin:$PATH"' >> ~/.zshrc
```

**Linux**（bash；用 zsh 的话改成 `~/.zshrc`）：

```sh
echo 'export PATH="$HOME/.towery/bin:$PATH"' >> ~/.bashrc
```

改完以后，**新开一个终端**运行 `towery --help` 确认能用。然后**重启 Towery 的本机程序和相关成员**，例如 `towery member restart <成员名>`，否则已经在运行的进程拿不到新的 PATH。

### 3. 让成员使用 Dots

在成员所用的 agent（runtime）里把模型接口指向 bridge，API key 填 `API_KEY`：

| runtime 使用的 API 格式 | Base URL |
| --- | --- |
| OpenAI Chat Completions / Responses（dsh、Codex、zcode 等） | `https://YOUR-WORKER/v1` |
| Anthropic Messages（Claude Code 等） | `https://YOUR-WORKER` |

注意事项：

- 保持 `CONNECTOR_TOOLS=passthrough`（默认值）。设成 `ignore` 时，Dots 只能回复文本，没法让 agent 执行 `towery` 命令。
- Codex 如果走 Responses **WebSocket**，工具透传不会生效。请让它改用 HTTP。
- 把 agent 的请求超时设得比 `CONNECTOR_REPLY_TIMEOUT_SECONDS`（默认 600 秒）更长。一次"读取 → 处理 → 发送"至少要和 Dots 往返三次。

### 4. 排查

| 现象 | 查看方法 |
| --- | --- |
| Dots 收到了什么 | `GET /api/messages/<request_id>`：应以"New message(s) for you from Towery"开头，内容是 `towery read` 的输出，不含通知和 Agent Guide |
| 本轮是否经过 Dots | bridge 自己处理的步骤（读消息、发送完成）响应头带 `X-Dots-Bridge-Local: towery`，bridge 日志里是 `towery_relay` |
| agent 是否执行了命令 | `towery member terminal show <成员名>` |
| 报 `towery: command not found` / 无法识别 `towery` | PATH 没配好，回到第 2 步 |
| Dots 只回复文字，不执行命令 | 确认 `CONNECTOR_TOOLS` 是 `passthrough`，并检查 agent 请求里是否带了工具 |
| Towery 附件没传到 Dots | 看 agent 终端里上传命令（`curl … /files/upload?…`）的输出；agent 机器上需要有 `curl`（Windows 用 `curl.exe`，Windows 10 起自带） |

## 附件

附件双向可用：

| 方向 | 怎么用 |
| --- | --- |
| 应用 → Dots | 先 `POST /api/files` 上传，再在 `POST /api/messages` 的 `attachments` 里填文件 ID |
| 模型 API 客户端 → Dots | 直接在最后一条用户消息里放图片或文件：Chat 的 `image_url` / `file`、Responses 的 `input_image` / `input_file`、Anthropic 的 `image` / `document`、Gemini 的 `inlineData` / `fileData` |
| Towery → Dots | 自动处理：`towery read` 会把附件存到 agent 本机，bridge 让 agent 用签名上传链接传上来 |
| Dots → 应用 | Dots 调用 `reply_to_app` / `send_to_app` 时带 `attachments`。这两个工具通过 `openai/fileParams` 声明了文件参数，ChatGPT 会把文件的 `download_url` 交给 bridge，bridge 立即下载保存 |
| Dots → 模型 API 客户端 | 回复文本末尾附上 "Attachments" 下载链接。这些格式没有标准的模型输出文件字段 |
| Dots → Towery | 自动处理：bridge 让 agent 把文件下载到 `$TOWERY_MEMBER_HOME/dots-bridge-files/`，再执行 `towery send --attach …` |

Dots 一侧：事件 `app.message.created` 和 `get_message` 的 `attachments` 列表里，每个文件都有临时 `download_url`，Dots 在自己的云端电脑上下载即可。

**HTTP API**

```sh
# 上传（原始字节；也支持 multipart/form-data，一次最多 10 个文件）
curl -s "https://YOUR-WORKER/api/files?name=report.pdf" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/pdf" --data-binary @report.pdf
# → {"file_id":"file_…","name":"report.pdf","mime_type":"application/pdf","size":…,"download_url":"https://…","expires_at":"…","files":[…]}

# 发送带附件的消息
curl -s https://YOUR-WORKER/api/messages \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"text":"请看附件里的报告","attachments":["file_…"]}'

# 查询：attachments 是请求的附件，reply_attachments 是 Dots 回复的附件
curl -s https://YOUR-WORKER/api/messages/req_… -H "Authorization: Bearer $API_KEY"
```

`GET /api/messages/{id}/responses` 和 `GET /api/received` 里的每条消息也带 `attachments`。`GET /api/files/{file_id}` 可以直接用 API key 下载。

**限制**

| 项目 | 限制 |
| --- | --- |
| 保留时间 | **10 分钟**（从存入起计），到期自动删除；所有下载链接也在此之前失效 |
| 加密 | 应用层 AES-256-GCM，密钥为 `STORAGE_KEY`。每个 1 MiB 分块单独加密，IV 随机，并以“文件 ID + 分块序号”作为附加认证数据，分块无法被调换或挪到别的文件。文件名也加密；大小、类型和明文 SHA-256 不加密（用于配额和完整性校验）。更换 `STORAGE_KEY` 后，旧附件无法解密 |
| 单个文件 | 20 MiB |
| 每条消息 | 10 个附件 |
| 总容量 | 1 GiB（超过时返回 507，等旧文件过期即可） |
| 下载链接 | 持有链接即可下载，不需要 API key，请勿公开分享 |
| 远程 URL | 客户端给的图片 / 文件 URL 必须是公网 HTTPS，由 bridge 下载保存 |

因为文件只保留 10 分钟，Dots 要在收到任务后尽快下载附件。Dots 处理太久时，附件链接可能已经失效，需要应用重新上传。

## 配置

`bridge.toml` 的字段对应如下。密钥和两个地址可以在管理页面设置；其余 `vars` 在 [wrangler.jsonc](wrangler.jsonc) 中修改，修改后重新 `wrangler deploy`：

| 上游 `bridge.toml` | Workers | 默认值 | 说明 |
| --- | --- | --- | --- |
| `owner_key` | 管理页面生成，或 Secret `OWNER_KEY` | — | 同意页所有者密钥（≥32 字符） |
| `api_key` | 管理页面生成，或 Secret `API_KEY` | — | `/api/*` 与 `/v1/*` 的 Bearer 密钥（≥32 字符） |
| `storage_key` | 管理页面生成，或 Secret `STORAGE_KEY` | — | 32 字节 base64，AES-256-GCM 加密回调信息和附件 |
| `public_base_url` | 管理页面，或 `PUBLIC_BASE_URL` | 空＝取请求来源 | 公网 HTTPS origin，不带路径 |
| `redirect_uri` | 管理页面，或 `REDIRECT_URI` | 空 | Dots 注册界面给出的回调 URL |
| `client_id` | `CLIENT_ID` | `dots-bridge` | |
| `owner_user_id` | `OWNER_USER_ID` | `owner` | |
| `subscription_ttl_seconds` | `SUBSCRIPTION_TTL_SECONDS` | `604800`（7 天，上限；未设置时为 `86400`） | 订阅默认/最大有效期；Dots 续订一次最多延长这么久 |
| `reply_timeout_seconds` | `REPLY_TIMEOUT_SECONDS` | `3600` | 请求接受进度与回复的时限 |
| `max_delivery_attempts` | `MAX_DELIVERY_ATTEMPTS` | `5` | |
| `retry_base_seconds` | `RETRY_BASE_SECONDS` | `1` | 指数退避基数 |
| `db_path` / `host` / `port` / `worker_interval_seconds` | — | | 不再需要（DO SQLite + Alarm） |
| connector `--channel` | `CONNECTOR_CHANNEL` | `default` | |
| connector `--subscription-id` | `CONNECTOR_SUBSCRIPTION_ID` | 空 | 同一频道有多个订阅时指定 |
| connector `--reply-timeout` | `CONNECTOR_REPLY_TIMEOUT_SECONDS` | `600` | |
| — | `CONNECTOR_ENABLED` | `true` | 设为 `false` 关闭 `/v1/*` |
| — | `CONNECTOR_MODEL` | `dots` | `/v1/models` 返回的模型名 |
| — | `CONNECTOR_TOOLS` | `passthrough` | 客户端工具定义的处理方式：`passthrough` 把工具交给 Dots 调用（由客户端在本机执行，见下文）；`ignore` 丢弃工具，只回复文本；`reject` 与上游一致，返回 400。旧变量 `CONNECTOR_IGNORE_TOOLS=false` 等同于 `reject` |

### CLI 命令对应

| 上游 CLI | Workers |
| --- | --- |
| `dots-bridge init` | 打开 `/admin` 点击生成密钥（或 `node scripts/gen-secrets.mjs` + `wrangler secret put`） |
| `dots-bridge serve` / `connector openai` | `wrangler deploy`（常驻于 Cloudflare） |
| `dots-bridge subscriptions` | `GET /api/subscriptions` |
| `dots-bridge send "..." --wait` | `POST /api/messages`，再 `GET /api/messages/{id}`（或用 Python 客户端 `ask()`） |
| `dots-bridge get req_...` | `GET /api/messages/{id}` |
| `dots-bridge prune --days 30` | 管理页面“维护”，或 `POST /api/admin/prune`，body `{"days":30}` |
| `dots-bridge revoke` | 管理页面“维护”，或 `POST /api/admin/revoke`（撤销全部 OAuth 凭据与订阅） |

两个 `/api/admin/*` 端点是本移植新增的，同样需要 `API_KEY`。

## 与上游的差异

- **回调地址校验**：Workers 无法先解析 DNS 再锁定到已校验的 IP。这里拒绝非 443 端口、`localhost`、`.local`/`.internal`、IPv6 字面量与私有/回环 IPv4 字面量；Cloudflare 的出站子请求本身也不会路由到你的内网。其余与上游相同（仅 HTTPS、不跟随重定向、10 秒超时、响应 ≤16 KiB）。
- **加密**：上游用 Fernet，这里用 AES-256-GCM。数据库不能从上游的 SQLite 文件迁移过来，请在 Dots 中重新连接和订阅。
- **connector 合并**：OpenAI 兼容接口与网桥在同一个 Worker、同一个域名下，共用 `API_KEY`，直接调用网桥内部方法（不经过 HTTP）。
- **时间戳**精度为毫秒（上游为微秒），格式仍是 ISO 8601 UTC。
- **密钥存放位置**：用管理页面生成时，三个密钥保存在 Durable Object 的 SQLite 中（与数据放在一起）。若希望加密密钥与数据分离，请改用 Worker Secret。
- **计费提示**：等待中的 REST/SSE 请求和打开的 WebSocket 会让 Durable Object 保持活跃，按 DO 时长计费。长时间挂着的推送 WebSocket 请留意用量。
- **附件**：上游只支持文本。这里新增了 `/api/files`、`/files/*` 签名链接，事件和 `get_message` 里的 `attachments` 字段，以及 `reply_to_app` / `send_to_app` 的 `attachments` 参数。附件保存在 SQLite 里，内容和文件名做应用层加密（AES-256-GCM），10 分钟后删除。

## 本地开发与测试

```sh
node scripts/gen-secrets.mjs --dev-vars   # 生成 .dev.vars（已被 .gitignore 排除）
npx wrangler dev --port 8787              # 终端 1
npm run test:e2e                          # 终端 2
```

测试管理页面的首次初始化流程（需要一个**没有** `.dev.vars` 密钥、状态为空的实例）：

```sh
npx wrangler dev --port 8788 --env-file fresh.env --persist-to <空目录>
# fresh.env 只包含 REDIRECT_URI=http://127.0.0.1:9999/callback 和 DEV_ALLOW_INSECURE_CALLBACKS=true
BRIDGE_URL=http://127.0.0.1:8788 node test/admin-e2e.mjs
```

它会完成初始化、登录、修改地址、重新生成 API_KEY、检查中英两种语言，然后用生成的密钥跑一遍完整的 e2e 测试。

`.dev.vars` 中的 `DEV_ALLOW_INSECURE_CALLBACKS=true` 仅用于本地，允许 `http://127.0.0.1` 的 Webhook 回调；**不要在生产环境设置**。

[test/e2e.mjs](test/e2e.mjs) 会扮演 Dots：完成 OAuth 同意流程、调用 MCP 工具，并运行一个本地 Standard Webhooks 接收端来回复投递的事件。它覆盖 OAuth、MCP（新旧协议）、订阅与投递、重试、进度/回复/取消、消费者游标、REST/SSE/WebSocket 与推送 ACK、工具调用透传、Towery 转发、附件和订阅续期。

```sh
npm run typecheck
```
