# QQ-Claude Bridge

通过 QQ 控制和对话 Claude 的独立 Agent 服务。从 [Reasonix](https://github.com/anthropics/reasonix) 的 QQ 通道架构移植而来，支持工具调用、审批暂停、对话持久化。

## 架构

```
QQ 消息 → QQBot (WebSocket) → Bridge (消息路由) → Agent (对话 + 工具循环) → Claude API
                                   ↑                        │
                             审批暂停队列              工具调用结果
                                   │                        ↓
                                   └── QQ 审批回复 ←── 审批请求 (QQ 消息)
```

### 核心模块

| 文件 | 来源 | 职责 |
|---|---|---|
| `src/qq-bot.ts` | Reasonix 直接复用 | QQ 开放平台 WebSocket SDK，处理鉴权、心跳、消息收发 |
| `src/access.ts` | Reasonix 直接复用 | 访问控制：owner / allowlist / runtime / open 四种模式 |
| `src/message.ts` | Reasonix 提取 | 消息分片（1500 字节/片）、markdown 规范化 |
| `src/agent.ts` | 新建 | Agent 核心循环：对话管理 → API 调用 → 工具执行 → 审批流 |
| `src/tools.ts` | 新建 | 工具定义、安全分级、审批消息格式化、回复解析 |
| `src/store.ts` | 新建 | JSON 文件持久化，每个 QQ 用户独立会话 |
| `src/bridge.ts` | 新建 | 主入口：QQ 消息路由、审批暂停恢复、Agent 生命周期 |

## 快速开始

### 1. 前提条件

- Node.js >= 18
- QQ 开放平台机器人 App ID 和 App Secret（[获取地址](https://q.qq.com/qqbot)）
- Anthropic API Key（或兼容端点，如 DeepSeek）

### 2. 安装

```bash
cd qq-claude-bridge
npm install
```

### 3. 配置

```bash
cp .env.example .env
```

编辑 `.env`：

```bash
# 必填
QQ_APPID=你的AppID
QQ_SECRET=你的AppSecret
ANTHROPIC_API_KEY=sk-ant-xxx

# 可选
QQ_SANDBOX=1                      # 1=沙箱测试, 0=正式环境
CLAUDE_MODEL=claude-sonnet-4-6    # 模型
CLAUDE_BASE_URL=                  # 自定义 API 端点（如 DeepSeek: https://api.deepseek.com/anthropic）
QQ_OWNER_OPENID=                  # 限制为单用户
QQ_ALLOWLIST=                     # 白名单（逗号分隔）
```

### 4. 启动

```bash
npm start
```

看到 `QQ 机器人已上线！` 后，在 QQ 里给机器人发消息即可开始对话。

## 功能

### 对话

每个 QQ 用户的对话**独立隔离**，支持多轮上下文。对话自动持久化到 `~/.reasonix/qq-claude-sessions/`，重启后恢复。

### 工具调用

Agent 支持 5 种工具，Claude 可以主动调用：

| 工具 | 安全级别 | 说明 |
|---|---|---|
| `read_file` | 安全 | 读取文件 |
| `list_directory` | 安全 | 列出目录 |
| `search_code` | 安全 | grep 搜索代码 |
| `execute_shell` | 需审批* | 执行 shell 命令 |
| `write_file` | 需审批 | 创建/覆写文件 |

*只读命令（`ls`, `cat`, `grep`, `git status` 等）自动判定为安全，无需审批。

### 审批流程

当 Claude 请求执行危险操作时，会通过 QQ 发送审批消息：

```
━━━━━━━━━━━━━━━━━━━━
⚠️  Shell 命令确认
安装依赖
`npm install express`

1. 批准执行
2. 始终允许
3. 拒绝
━━━━━━━━━━━━━━━━━━━━
```

回复数字或关键词即可：
- `1` / `run` / `approve` / `批准` → 执行一次
- `2` / `always` / `始终允许` → 执行且后续同类工具自动批准
- `3` / `deny` / `拒绝` → 拒绝

审批等待期间，Agent 暂停，不会处理新对话。`/reset` 可取消待审批操作。

### QQ 命令

在 QQ 中发送以下命令：

| 命令 | 作用 |
|---|---|
| `/reset` | 重置当前对话（也会取消待审批操作） |
| `/status` | 查看会话状态（消息数、模型、访问模式） |
| `/model <name>` | 切换模型（下次对话生效） |

### 访问控制

四种模式，优先级从高到低：

1. **Owner** — 设置 `QQ_OWNER_OPENID`，仅该用户可访问
2. **Allowlist** — 设置 `QQ_ALLOWLIST`，白名单用户可访问
3. **Runtime** — 不设限制时，第一个发消息的用户自动绑定（默认）
4. **Open** — 已在 runtime 模式后不再接受新用户

### 自定义端点

支持任何 Anthropic 兼容 API：

```bash
# DeepSeek
CLAUDE_BASE_URL=https://api.deepseek.com/anthropic
CLAUDE_MODEL=deepseek-v4-pro

# OpenAI (via 兼容代理)
CLAUDE_BASE_URL=https://your-proxy.com/v1
```

## 项目结构

```
qq-claude-bridge/
├── .env.example        # 配置模板
├── package.json
├── tsconfig.json
├── README.md
└── src/
    ├── qq-bot.ts       # QQ SDK
    ├── access.ts       # 访问控制
    ├── message.ts      # 消息工具
    ├── agent.ts        # Agent 核心
    ├── tools.ts        # 工具系统
    ├── store.ts        # 持久化
    └── bridge.ts       # 主入口
```

## 与 Reasonix 的关系

本项目从 [Reasonix](https://github.com/anthropics/reasonix) 的 QQ 通道功能移植而来：

- `qq-bot.ts`、`access.ts`、`message.ts` 直接复用，仅移除 Reasonix 特定的依赖
- Agent 循环和审批暂停机制复刻了 Reasonix 的 channel → TUI 交互模型
- 不同之处：Reasonix 的 QQ 通道附着到已有 TUI 会话；本项目是独立 Agent，通过 Claude API 运行
