# wecom-assistant-bridge

企业微信 **智能机器人长连接** 桥接程序：挂在企微 `aibot` WebSocket 上，把入站消息交给另一个助手（webhook 唤醒），再把助手写回的回复发到同一条长连接；也支持主动推送（outbox）。

底层使用官方 [`@wecom/aibot-node-sdk`](https://www.npmjs.com/package/@wecom/aibot-node-sdk)。协议依据：[智能机器人长连接](https://developer.work.weixin.qq.com/document/path/101463)。

> **给其他 AI / Agent 的阅读顺序：** 先读「能力一览」→「给助手的对接契约」→「配置」→「启动」。不要猜字段名；下文 JSON 形状以代码为准。

---

## 能力一览

| 能力 | 入口 | 说明 |
| --- | --- | --- |
| 被动流式回复 | webhook → `replies/<request_id>.json` | 先发占位 `finish=false`，再同 `stream.id` 发终态 `finish=true` |
| 被动模板卡片 | 回复文件 `msgtype: template_card` | 先结束占位流，再 `replyTemplateCard` |
| 被动媒体 | 回复文件 `image` / `file` / `voice` / `video` + `media_id` | 先结束占位流，再 `replyMedia` |
| 进入会话欢迎语 | `WELCOME_TEXT` 或 `WELCOME_CARD_JSON` | 监听 `enter_chat`，调用 `replyWelcome` |
| 模板卡片点击 | `template_card_event` → webhook | 助手可在约 5s 内写回卡片更新文件 |
| 主动推送 | `outbox/*.json` | `aibot_send_msg`：markdown / 卡片 / 媒体 |
| 会话记忆 | `conversations/` | 记录最近入站，供 outbox `to: "last"` 解析 |
| 媒体元信息透传 | webhook 载荷 `media` | 含 url / aeskey；下载用 client `downloadFile` |
| 媒体上传 | `WeComClient.uploadMedia` | 上传后得 `media_id`，再写入回复文件或 outbox |
| 自动重连 | 默认开启 | close / 卡死 / **`disconnected_event`（被踢后夺回连接）** |
| 本地联调 | `npm run dry-run` | 不连真企微；`scripts/local-auto-reply-webhook.js` 可当假助手 |

### 明确不支持 / 限制

- **同一 Bot 同时只能有一条长连接**；本进程连上会踢掉 WorkBuddy 等其它占用方；被踢后本桥会尝试夺回。
- **主动推送**要求该会话在约 **24 小时内**用户曾给机器人发过消息（企微限制）。
- 智能机器人侧 **没有真正的 @ 人**（`<@userid>` 不会变成企微提及）。
- 主动发到某人，需该人在授权范围内且近期有会话；否则企微返回业务错误（如 `853008`）。
- HTTP 回调加解密（`WxBizMsgCrypt`）不走本桥主路径（本桥是长连接模式）。

---

## 架构与消息流

```text
企微用户
   │ 发消息
   ▼
企业微信智能机器人 ──wss──▶ bridge
                               │ 1) aibot_respond_msg 占位流 finish=false
                               │ 2) POST webhook 叫醒助手
                               │ 3) 等 replies/<request_id>.json
                               ▼
企微用户 ◀── 终态回复（stream / card / media）── bridge

主动推送：助手写 outbox/<任意>.json → bridge → aibot_send_msg
```

关联键：企微回调 `headers.req_id` ≡ webhook `request_id` ≡ 回复文件 `request_id`。同一 `req_id` 同时只处理一次。

---

## 给助手的对接契约（AI 必读）

### 1. Webhook（入站）

Bridge `POST` 到 `WEBHOOK_URL`，JSON body。鉴权头（若配置了 `WEBHOOK_SENDER_KEY`）：

- `X-Webhook-Key: <key>`
- `Authorization: Bearer <key>`

**普通消息载荷：**

```json
{
  "request_id": "<企微 req_id>",
  "msgid": "...",
  "chatid": "...",
  "chattype": "single|group",
  "from_userid": "...",
  "msgtype": "text|image|file|voice|video|mixed|...",
  "content": "提取出的文本或占位标签如 [image]",
  "media": {
    "media_type": "image|file|video|mixed|null",
    "url": "...",
    "aeskey": "..."
  },
  "reply_file": "<绝对或相对路径>/replies/<request_id>.json",
  "placeholder": "收到，稍等",
  "stream_id": "stream_..."
}
```

**模板卡片点击事件载荷（额外字段）：**

```json
{
  "request_id": "...",
  "eventtype": "template_card_event",
  "task_id": "...",
  "event_key": "...",
  "reply_file": "...",
  "msgid": "...",
  "chatid": "...",
  "chattype": "...",
  "from_userid": "..."
}
```

助手应尽快返回 HTTP 2xx；真正回复靠写文件，不靠 HTTP body。

### 2. 回复文件（被动回复）

路径：**必须**写到 webhook 给出的 `reply_file`，或等价地：

```text
<REPLY_DIR>/<request_id>.json
```

`request_id` 必须与 webhook 一致。支持的形状：

**流式文本（默认）：**

```json
{
  "request_id": "<同上>",
  "content": "最终回复正文"
}
```

也可用 `"msgtype": "stream"` / `"markdown"` / `"text"`（文本类最终都会走 stream finish）。可选：`msg_item`、`feedback`。

**模板卡片：**

```json
{
  "request_id": "<同上>",
  "msgtype": "template_card",
  "template_card": { },
  "content": "可选，结束占位流时显示的文字",
  "feedback": null
}
```

**媒体（需事先 `uploadMedia` 得到 `media_id`）：**

```json
{
  "request_id": "<同上>",
  "msgtype": "image",
  "media_id": "...",
  "content": "可选占位结束文案"
}
```

`msgtype` 可为 `image` | `file` | `voice` | `video`。视频可带 `video_title` / `video_description`（或 `title` / `description`）。

卡片点击事件的更新：同样写 `msgtype: template_card`；等待窗口约 **5 秒**（比普通回复更短）。

超时：默认等 `REPLY_TIMEOUT_MS`（20 分钟）；超时会在同一流里发 `处理失败：…`。

### 3. Outbox（主动推送）

向目录 `OUTBOX_DIR`（默认 `./outbox`）写入任意名的 `.json`（不要以 `.` 开头，不要以 `.tmp` 结尾）。处理完移到 `outbox/sent/` 或 `outbox/failed/`，并写入 `result` 块。

**收件人解析（三选一）：**

| 字段 | 含义 |
| --- | --- |
| `"to": "last"` | 最近一次入站会话（默认） |
| `"to": "<request_id>"` | 指定历史入站的会话 |
| `"chatid"` + `"chat_type"` | 显式会话；`chat_type`：`1` 单聊，`2` 群聊 |

**markdown / 文本：**

```json
{
  "to": "last",
  "content": "主动推送的内容"
}
```

**模板卡片：**

```json
{
  "to": "last",
  "msgtype": "template_card",
  "template_card": { }
}
```

**媒体：**

```json
{
  "to": "last",
  "msgtype": "file",
  "media_id": "..."
}
```

超过约 24h 未收到对方消息 → 移入 `failed/`，错误信息说明企微限制。

---

## 配置

优先级（高 → 低）：CLI / `process.env` → `.env` → `config.local.json` / `config.json`。

真实密钥只放 `.env` 或 `config.local.json`（已 gitignore）。模板见 `.env.example`、`config.example.json`。

| 名称 | 默认 | 说明 |
| --- | --- | --- |
| `WECOM_MODE` | `mock` | `mock` 本地假企微；`live` 真企微 |
| `WECOM_BOT_ID` / `WECOM_BOT_SECRET` | — | live 必填 |
| `WECOM_WS_URL` | `wss://openws.work.weixin.qq.com` | 长连接地址 |
| `WECOM_ALLOW_LIVE` | — | 必须为 `1` 才允许真连（安全闸） |
| `WEBHOOK_URL` | — | live 必填；mock 未配时自动起假 webhook |
| `WEBHOOK_SENDER_KEY` | — | 请求头鉴权 |
| `REPLY_DIR` | `./replies` | 被动回复文件目录 |
| `OUTBOX_DIR` | `./outbox` | 主动推送目录 |
| `CONVERSATIONS_DIR` | `./conversations` | 会话索引 |
| `PLACEHOLDER_TEXT` | `收到，稍等` | 占位流文案 |
| `WELCOME_TEXT` | — | `enter_chat` 文本欢迎语 |
| `WELCOME_CARD_JSON` | — | 欢迎模板卡片 JSON 字符串（优先于文本） |
| `HEARTBEAT_INTERVAL_MS` | `30000` | 心跳 |
| `REPLY_TIMEOUT_MS` | `1200000` | 等回复文件超时 |
| `WECOM_AUTO_RECONNECT` | `true` | 自动重连（含被踢夺回） |
| `WECOM_STALL_TIMEOUT_MS` | `90000` | 无入站流量判死连接 |
| `WECOM_RECONNECT_BASE_MS` | `1000` | 退避起始 |
| `WECOM_RECONNECT_MAX_MS` | `30000` | 退避上限 |

日志会脱敏，**不会打印** Bot ID、Secret、webhook key。

---

## 安装与启动

需要 Node.js 18+。

```bash
npm install
cp .env.example .env   # Windows: Copy-Item .env.example .env
```

### 本地 dry-run（不连企微）

```bash
npm run dry-run
# 或
node src/index.js --mode mock
```

### 本地假 webhook（联调真 bridge + 假助手）

```bash
node scripts/local-auto-reply-webhook.js
# 默认监听 127.0.0.1:18765，收到 POST 后写 echo 到 reply_file
```

`.env` 中设 `WEBHOOK_URL=http://127.0.0.1:18765/`。

### Live（真企微）

1. 企微后台开启智能机器人 API「长连接」，拿到 Bot ID / Secret。
2. 填好 `.env`：`WECOM_BOT_ID`、`WECOM_BOT_SECRET`、`WEBHOOK_URL`、`WEBHOOK_SENDER_KEY`。
3. **关掉**占用同一机器人的其它长连接（如 WorkBuddy）。
4. 启动：

```powershell
$env:WECOM_MODE="live"
$env:WECOM_ALLOW_LIVE="1"
node src/index.js --mode live
```

```bash
WECOM_MODE=live WECOM_ALLOW_LIVE=1 node src/index.js --mode live
```

### 测试

```bash
npm test
```

只打本地 mock WebSocket / HTTP，不触网企微。

---

## 目录结构

```text
src/
  index.js          # CLI：mock dry-run / live
  bridge.js         # 占位 → webhook → 回复文件 → 终态
  wecom-client.js   # @wecom/aibot-node-sdk 适配层
  outbox.js         # 主动推送监视器
  conversations.js  # 最近会话索引
  reply-watcher.js  # 回复文件解析与等待
  webhook.js        # POST 叫醒助手
  protocol.js       # 帧 / 文本 / 媒体元信息
  mock-server.js    # 本地假企微 + 假 webhook
  config.js
  logger.js
scripts/
  local-auto-reply-webhook.js   # 本地 echo 助手
docs/
  部署与交接.md                 # 运维交接（进程/环境）
test/
  handoff.test.js
  outbox.test.js
  reconnect.test.js
  reconnect-process.test.js
```

---

## `WeComClient` API（程序内扩展用）

适配层暴露（与官方 SDK 对齐的常用方法）：

| 方法 | 用途 |
| --- | --- |
| `connect()` / `disconnect()` | 长连接生命周期 |
| `replyStreamAndWait({ reqId, streamId, content, finish, ... })` | 流式回复并等 ACK |
| `replyWelcome(frame, body)` | 欢迎语 |
| `replyTemplateCard(frame, card, feedback)` | 被动卡片 |
| `updateTemplateCard(frame, card, userids?)` | 更新卡片 |
| `replyMedia(frame, type, mediaId, videoOpts?)` | 被动媒体 |
| `replyStreamWithCard(...)` | 流式 + 卡片 |
| `sendMessage(chatid\|opts, body?)` | 主动文本/markdown/卡片 |
| `sendMediaMessage(chatid, type, mediaId, …)` | 主动媒体 |
| `uploadMedia(buffer, options)` | 上传得 `media_id` |
| `downloadFile(url, aesKey)` | 下载并解密入站媒体 |

事件：`message`、`authenticated`、`ack`、`reconnecting`、`event.enter_chat`、`event.template_card_event`、`event.disconnected_event` 等。

---

## 助手最小实现伪代码

```text
on HTTP POST /webhook:
  assert auth header
  body = JSON
  request_id = body.request_id
  reply_path = body.reply_file

  # 可选：若 body.media.url，可 downloadFile 再理解图片/文件

  text = your_llm(body.content)
  atomic_write(reply_path, {
    "request_id": request_id,
    "content": text
  })
  return 200
```

主动通知某人/某群（需 24h 内有过入站）：

```text
atomic_write("outbox/notify-1.json", {
  "to": "last",          # 或 chatid + chat_type
  "content": "..."
})
```

---

## 运维交接

进程部署、现网注意点见 [docs/部署与交接.md](docs/部署与交接.md)。**能力与字段契约以本 README 为准。**
