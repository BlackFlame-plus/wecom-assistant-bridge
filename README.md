# wecom-assistant-bridge

> **状态更正（2026-12-09）：** 下文「当前状态：尚未连接真实企业微信」已过时。live 转接程序今天已连上真实企业微信并完成端到端验证。部署与交接说明见 [docs/部署与交接.md](docs/部署与交接.md)。

企业微信智能机器人长连接桥接程序：挂在企微 `aibot` WebSocket 长连接上，把入站聊天消息交给另一个助手（通过 webhook 唤醒），再把助手写回的回复发到同一条长连接。

**当前状态：尚未连接真实企业微信。** 默认是本地 mock / dry-run，不会访问 `wss://openws.work.weixin.qq.com`，也不会使用真实 Bot ID / Secret。每个机器人同一时间只允许一条长连接；连上会踢掉已有连接（例如 WorkBuddy）。

## 做什么

1. 使用 Bot ID + Secret 订阅长连接（命令 `aibot_subscribe`），并按约 30 秒发送心跳 `ping`。
2. 收到用户消息回调 `aibot_msg_callback` 后，立刻用 `aibot_respond_msg` 发流式占位「收到，稍等」（`finish=false`）。
3. 把入站内容 POST 到你配置的 webhook，唤醒另一个助手。
4. 监视回复目录中的 `<request_id>.json`；读到内容后，用同一个 `stream.id` 发送 `finish=true`，原位替换占位气泡。
5. 用回调里的 `req_id`（以及回复文件中的 `request_id`）做关联，避免串会话。

协议依据：[企业微信开发者中心 · 智能机器人长连接](https://developer.work.weixin.qq.com/document/path/101463)。

## 配置项名称（不要填进仓库）

通过环境变量或本地配置文件提供（见 `.env.example`、`config.example.json`）。真实值放入 `.env` 或 `config.local.json`（已 gitignore）。

| 名称 | 说明 |
| --- | --- |
| `WECOM_MODE` | `mock`（默认）或 `live` |
| `WECOM_BOT_ID` | 智能机器人 Bot ID |
| `WECOM_BOT_SECRET` | 长连接 Secret |
| `WECOM_WS_URL` | 默认 `wss://openws.work.weixin.qq.com` |
| `WEBHOOK_URL` | 唤醒助手的 webhook URL |
| `WEBHOOK_SENDER_KEY` | webhook 发送方密钥（请求头 `X-Webhook-Key` / `Authorization: Bearer …`） |
| `REPLY_DIR` | 助手回复文件目录，默认 `./replies` |
| `PLACEHOLDER_TEXT` | 占位文案，默认 `收到，稍等` |
| `HEARTBEAT_INTERVAL_MS` | 心跳间隔，默认 `30000` |
| `REPLY_TIMEOUT_MS` | 等待回复文件超时，默认 `1200000`（20 分钟） |
| `WECOM_AUTO_RECONNECT` | 断线/卡死后是否自动重连，默认 `true`（dry-run mock 关闭） |
| `WECOM_STALL_TIMEOUT_MS` | 无入站流量判定死连接的阈值，默认 `90000` |
| `WECOM_RECONNECT_BASE_MS` | 重连指数退避起始延迟，默认 `1000` |
| `WECOM_RECONNECT_MAX_MS` | 重连退避上限，默认 `30000`（减轻 subscribe 限频） |
| `WECOM_ALLOW_LIVE` | 仅当值为 `1` 时才允许真正连接企微 |

日志会脱敏，**不会打印** Bot ID、Secret、webhook key。

### 自动重连

Live 模式下客户端会在下列情况自行 `terminate`/关闭后，按指数退避重新建立 WebSocket 并再次 `aibot_subscribe`：

- 收到 WebSocket `close`
- 收到 `aibot_event_callback` 且 `eventtype=disconnected_event`（例如同机器人被其它长连接顶替）
- 静默卡死：连接看似仍在，但超过 `WECOM_STALL_TIMEOUT_MS` 没有任何入站帧（含 ping 的 pong/ack）

## 回复文件约定

助手写到：

```text
<REPLY_DIR>/<request_id>.json
```

内容示例：

```json
{
  "request_id": "回调中的 req_id",
  "content": "要发回企业微信的最终回复"
}
```

`request_id` 必须与 webhook 载荷中的 `request_id` 一致。

Webhook POST JSON 主要字段：`request_id`、`msgid`、`chatid`、`chattype`、`from_userid`、`msgtype`、`content`、`reply_file`、`placeholder`、`stream_id`。

## 安装

需要 Node.js 18+。

```bash
npm install
```

## 启动（Windows PowerShell）

```powershell
cd <本仓库目录>
npm install
Copy-Item .env.example .env
# 编辑 .env：先保持 WECOM_MODE=mock；真实凭证以后再填

# 本地演练（不连企微）
npm run dry-run

# 或
node src/index.js --mode mock
```

## 启动（Linux / macOS）

```bash
cd <本仓库目录>
npm install
cp .env.example .env
# 编辑 .env：先保持 WECOM_MODE=mock

npm run dry-run
# 或
node src/index.js --mode mock
```

## 测试

```bash
npm test
```

测试只打本地 mock WebSocket / HTTP，不触网企微。

## 将来切到 live（请小心）

1. 在企微后台为智能机器人开启 API「长连接」，拿到 Bot ID / Secret。
2. 填好 `.env` 中的 `WECOM_BOT_ID`、`WECOM_BOT_SECRET`、`WEBHOOK_URL`、`WEBHOOK_SENDER_KEY`。
3. 确认没有其他程序（如 WorkBuddy）占用同一机器人长连接。
4. 显式设置：

```powershell
$env:WECOM_MODE="live"
$env:WECOM_ALLOW_LIVE="1"
node src/index.js --mode live
```

```bash
WECOM_MODE=live WECOM_ALLOW_LIVE=1 node src/index.js --mode live
```

## 协议备忘（已核对 / 未完全核对）

已对照官方文档核对：

- 地址 `wss://openws.work.weixin.qq.com`
- `aibot_subscribe` / `aibot_msg_callback` / `aibot_respond_msg`（stream + `finish`）/ `aibot_send_msg` / 心跳 `ping`
- 同一 `stream.id` 全量刷新气泡；`finish=true` 结束
- 同一机器人仅一条有效长连接；新订阅踢旧连接
- 被动回复窗口：文档写明收到回调后 24 小时内可继续往该会话回复；主动 `aibot_send_msg` 需用户先发过消息

未在本项目中实测（因而不能保证行为细节）：

- 真实网关对 `aibot_msg_callback` 是否硬性 5 秒超时（官方欢迎语/卡片更新强调 5 秒；流式占位做法与腾讯云 CodeBuddy 等接入文档一致，但本仓库未连真机验证）
- 心跳应答是独立 `pong` cmd 还是仅 `errcode` ack（实现两者都容忍）
- `aibot_send_msg` 作为流式上下文过期后的异步回退路径（代码预留，默认走 stream 替换）

## 目录结构

```text
src/
  index.js          # CLI：mock dry-run / live
  bridge.js         # 占位 → webhook → 回复文件 → 终态流式回复
  wecom-client.js   # WebSocket 客户端
  mock-server.js    # 本地假企微 + 假 webhook
  protocol.js       # 帧构造 / 解析
  webhook.js
  reply-watcher.js
  config.js
  logger.js
test/
  handoff.test.js
```
