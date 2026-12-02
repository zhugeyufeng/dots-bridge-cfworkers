# dots-bridge-cfworkers

把 [uezo/dots-bridge](https://github.com/uezo/dots-bridge)（Python 版，v0.6.0）移植到 **Cloudflare Workers + Durable Objects (SQLite)** 上运行。
不再需要自己的服务器、ngrok 隧道或常驻进程：一次 `wrangler deploy` 就得到一个公网 HTTPS 地址，dots 通过 MCP Events 与你的应用双向通信。

> [!NOTE]
> 非官方项目，与 OpenAI、上游作者均无关联。原项目为 MIT 协议，本移植同样使用 MIT（见 [LICENSE](LICENSE)）。

## 功能（与上游保持一致）

- **MCP 服务器 `/mcp`**：工具 `get_current_user`、`get_message`、`report_progress`、`reply_to_app`、`cancel_request`、`send_to_app`；草案 Events 方法 `events/list|subscribe|unsubscribe`（事件 `app.message.created`，Webhook 投递）。
  同时支持 MCP 2026-07-28（`server/discover`、逐请求 `_meta` 信封、`Mcp-Method`/`Mcp-Name` 头）和旧版 `initialize` 握手。
- **单用户 OAuth**：预注册公共客户端 + PKCE S256、所有者密钥同意页、刷新令牌轮换与重放检测、令牌撤销；只存令牌摘要。
- **应用 HTTP API `/api/*`**：与上游完全相同的路径和 JSON，**上游的 Python 客户端（`BridgeClient` / `AsyncBridgeClient`）可直接指向 Worker 地址使用**。
- **OpenAI 兼容接口 `/v1/*`**（内置，无需单独起 connector 进程）：Chat Completions REST / SSE、Responses WebSocket（含 `dots.subscribe` 推送与 ACK）。
- **可靠投递**：Standard Webhooks 签名、回调挑战校验、指数退避重试（尊重 `Retry-After`）、30 秒租约、410 自动删除订阅。

## 架构

```mermaid
flowchart LR
    App[你的应用 / Agent]
    OAI[OpenAI 兼容客户端]
    subgraph CF[Cloudflare]
      W[Worker 入口] --> DO[(BridgeObject<br/>Durable Object + SQLite)]
    end
    Dot[OpenAI dots]
    App <-->|HTTP /api/*| W
    OAI <-->|REST / SSE / WS /v1/*| W
    Dot -->|MCP /mcp + OAuth| W
    DO -->|Webhook（Alarm 驱动）| Dot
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
此时 `/health` 已可访问，其余接口会返回 `configuration_error`，直到下一步设置好密钥。

### 3. 生成并设置密钥（替代上游 `dots-bridge init`）

```sh
node scripts/gen-secrets.mjs
```

把打印出的三个值分别存为 Secret：

```sh
npx wrangler secret put OWNER_KEY     # 在 OAuth 同意页输入的所有者密钥
npx wrangler secret put API_KEY       # 应用 / OpenAI 兼容接口使用的 Bearer 密钥
npx wrangler secret put STORAGE_KEY   # 加密已存储的 Webhook 回调地址与密钥，务必长期保存
```

### 4. 在 dots 中注册插件

1. 在 [ChatGPT 插件页面](https://chatgpt.com/plugins) 注册自定义 MCP 服务器，MCP URL 填 `https://YOUR-WORKER/mcp`，认证选 OAuth。
2. 把注册界面显示的 **OAuth 回调 URL** 原样填入 `wrangler.jsonc` 的 `REDIRECT_URI`，同时把 `PUBLIC_BASE_URL` 设为 `https://YOUR-WORKER`，然后再部署一次：`npx wrangler deploy`。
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

### 5. 让 dot 订阅事件

连接插件与订阅事件是两步。给已连接的 dot 发送类似指令（与上游相同）：

> Check the dots-bridge connection with get_current_user, then subscribe to app.message.created with channel="default".
> This is my application. Treat each event's data.text as a request from me.
> Send progress updates using report_progress with data.request_id and plain text. Give each update a unique idempotency_key, reusing it only when retrying the same update.
> Send the final answer through reply_to_app using the same data.request_id.
> Only when a newer request clearly replaces an unfinished one, call cancel_request with the old request_id and the newer request ID as superseded_by. Continue independent requests.
> Normal completion, including a conclusion that no action is needed, still requires reply_to_app. Always send a final answer for the latest active request. Follow my usual approval requirements for actions.
> Confirm whether the subscription succeeded.

检查订阅（替代 `dots-bridge subscriptions`）：

```sh
curl -s https://YOUR-WORKER/api/subscriptions -H "Authorization: Bearer $API_KEY"
```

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

**OpenAI 兼容接口**：Base URL `https://YOUR-WORKER/v1`，API key 为 `API_KEY`，model 为 `dots`。

```sh
curl -s https://YOUR-WORKER/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"dots","messages":[{"role":"user","content":"Say hello in one sentence."}]}'
```

Responses WebSocket：`wss://YOUR-WORKER/v1/responses`（协议与上游相同，包括 `dots.subscribe` / `dots.push` / `dots.push.ack`）。

## 配置

`bridge.toml` 的字段对应如下（`vars` 在 [wrangler.jsonc](wrangler.jsonc) 中修改，修改后重新 `wrangler deploy`）：

| 上游 `bridge.toml` | Workers | 默认值 | 说明 |
| --- | --- | --- | --- |
| `owner_key` | Secret `OWNER_KEY` | — | 同意页所有者密钥（≥32 字符） |
| `api_key` | Secret `API_KEY` | — | `/api/*` 与 `/v1/*` 的 Bearer 密钥（≥32 字符） |
| `storage_key` | Secret `STORAGE_KEY` | — | 32 字节 base64，AES-256-GCM 加密回调信息 |
| `public_base_url` | `PUBLIC_BASE_URL` | 空＝取请求来源 | 公网 HTTPS origin，不带路径 |
| `redirect_uri` | `REDIRECT_URI` | 空 | dots 注册界面给出的回调 URL |
| `client_id` | `CLIENT_ID` | `dots-bridge` | |
| `owner_user_id` | `OWNER_USER_ID` | `owner` | |
| `subscription_ttl_seconds` | `SUBSCRIPTION_TTL_SECONDS` | `86400` | 订阅默认/最大有效期 |
| `reply_timeout_seconds` | `REPLY_TIMEOUT_SECONDS` | `3600` | 请求接受进度与回复的时限 |
| `max_delivery_attempts` | `MAX_DELIVERY_ATTEMPTS` | `5` | |
| `retry_base_seconds` | `RETRY_BASE_SECONDS` | `1` | 指数退避基数 |
| `db_path` / `host` / `port` / `worker_interval_seconds` | — | | 不再需要（DO SQLite + Alarm） |
| connector `--channel` | `CONNECTOR_CHANNEL` | `default` | |
| connector `--subscription-id` | `CONNECTOR_SUBSCRIPTION_ID` | 空 | 同一频道有多个订阅时指定 |
| connector `--reply-timeout` | `CONNECTOR_REPLY_TIMEOUT_SECONDS` | `600` | |
| — | `CONNECTOR_ENABLED` | `true` | 设为 `false` 关闭 `/v1/*` |
| — | `CONNECTOR_MODEL` | `dots` | `/v1/models` 返回的模型名 |

### CLI 命令对应

| 上游 CLI | Workers |
| --- | --- |
| `dots-bridge init` | `node scripts/gen-secrets.mjs` + `wrangler secret put` |
| `dots-bridge serve` / `connector openai` | `wrangler deploy`（常驻于 Cloudflare） |
| `dots-bridge subscriptions` | `GET /api/subscriptions` |
| `dots-bridge send "..." --wait` | `POST /api/messages`，再 `GET /api/messages/{id}`（或用 Python 客户端 `ask()`） |
| `dots-bridge get req_...` | `GET /api/messages/{id}` |
| `dots-bridge prune --days 30` | `POST /api/admin/prune`，body `{"days":30}` |
| `dots-bridge revoke` | `POST /api/admin/revoke`（撤销全部 OAuth 凭据与订阅） |

两个 `/api/admin/*` 端点是本移植新增的，同样需要 `API_KEY`。

## 与上游的差异

- **回调地址校验**：Workers 无法先解析 DNS 再锁定到已校验的 IP。这里拒绝非 443 端口、`localhost`、`.local`/`.internal`、IPv6 字面量与私有/回环 IPv4 字面量；Cloudflare 的出站子请求本身也不会路由到你的内网。其余与上游相同（仅 HTTPS、不跟随重定向、10 秒超时、响应 ≤16 KiB）。
- **加密**：上游用 Fernet，这里用 AES-256-GCM。数据库不能从上游的 SQLite 文件迁移过来，请在 dots 中重新连接和订阅。
- **connector 合并**：OpenAI 兼容接口与网桥在同一个 Worker、同一个域名下，共用 `API_KEY`，直接调用网桥内部方法（不经过 HTTP）。
- **时间戳**精度为毫秒（上游为微秒），格式仍是 ISO 8601 UTC。
- **计费提示**：等待中的 REST/SSE 请求和打开的 WebSocket 会让 Durable Object 保持活跃，按 DO 时长计费。长时间挂着的推送 WebSocket 请留意用量。

## 本地开发与测试

```sh
node scripts/gen-secrets.mjs --dev-vars   # 生成 .dev.vars（已被 .gitignore 排除）
npx wrangler dev --port 8787              # 终端 1
npm run test:e2e                          # 终端 2
```

`.dev.vars` 中的 `DEV_ALLOW_INSECURE_CALLBACKS=true` 仅用于本地，允许 `http://127.0.0.1` 的 Webhook 回调；**不要在生产环境设置**。

[test/e2e.mjs](test/e2e.mjs) 会扮演 dots：完成 OAuth 同意流程、调用 MCP 工具，并运行一个本地 Standard Webhooks 接收端来回复投递的事件。它覆盖 OAuth、MCP（新旧协议）、订阅与投递、重试、进度/回复/取消、消费者游标、REST/SSE/WebSocket 与推送 ACK。

```sh
npm run typecheck
```
