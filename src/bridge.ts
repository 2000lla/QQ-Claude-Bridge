import { decideQQAccess, redactQQOpenId, type QQAccessConfig } from "./access.js";
import { Agent, type AgentCallbacks } from "./agent.js";
import { normalizeQQMarkdownReply, splitQQMessage } from "./message.js";
import { type C2CMessage, QQBot } from "./qq-bot.js";
import { deleteSession, loadSession, saveSession } from "./store.js";
import type { ApprovalDecision } from "./tools.js";
import { parseApprovalReply } from "./tools.js";

// ── Config from env ──────────────────────────────────────────────
const config = {
  appid: process.env.QQ_APPID,
  secret: process.env.QQ_SECRET,
  sandbox: process.env.QQ_SANDBOX === "1",
  ownerOpenId: process.env.QQ_OWNER_OPENID,
  allowlist: process.env.QQ_ALLOWLIST?.split(/[,\s]+/).filter(Boolean),
};
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-4-6";
const CLAUDE_MAX_TOKENS = Number(process.env.CLAUDE_MAX_TOKENS) || 4096;
const CLAUDE_BASE_URL = process.env.CLAUDE_BASE_URL;
const SYSTEM_PROMPT =
  process.env.QQ_SYSTEM_PROMPT || "你是通过 QQ 提供服务的助手。请用简洁、清晰的方式回答问题。";

function requireEnv(v: string | undefined, name: string): string {
  if (!v) { console.error(`Missing: ${name}`); process.exit(1); }
  return v;
}
requireEnv(config.appid, "QQ_APPID");
requireEnv(config.secret, "QQ_SECRET");
requireEnv(process.env.ANTHROPIC_API_KEY, "ANTHROPIC_API_KEY");

// ── Per-user state ──────────────────────────────────────────────
interface UserState {
  agent: Agent;
  markdownDisabled: boolean;
  model: string;
  // Pending approval (when agent is waiting for QQ user's decision)
  pendingApproval: {
    resolve: (decision: ApprovalDecision) => void;
    openid: string;
    msgId: string;
  } | null;
}

const users = new Map<string, UserState>();
let runtimeBoundOpenId: string | null = null;

function buildAccessConfig(): QQAccessConfig {
  return { ownerOpenId: config.ownerOpenId, allowlist: config.allowlist, runtimeBoundOpenId };
}

function getUserState(openid: string): UserState {
  let state = users.get(openid);
  if (!state) {
    const agent = new Agent({
      model: CLAUDE_MODEL,
      maxTokens: CLAUDE_MAX_TOKENS,
      systemPrompt: SYSTEM_PROMPT,
      baseUrl: CLAUDE_BASE_URL,
    });

    // Restore session from disk
    const saved = loadSession(openid);
    if (saved) {
      agent.load(saved.messages, saved.alwaysAllow);
      console.error(`[store] 恢复会话 ${redactQQOpenId(openid)}: ${saved.messages.length} 条消息`);
    }

    state = {
      agent,
      markdownDisabled: false,
      model: CLAUDE_MODEL,
      pendingApproval: null,
    };
    users.set(openid, state);
  }
  return state;
}

// ── Message dedup ────────────────────────────────────────────────
const seenMsgIds = new Set<string>();
const seenMsgIdQueue: string[] = [];

function isDuplicate(msgId: string): boolean {
  if (seenMsgIds.has(msgId)) return true;
  seenMsgIds.add(msgId);
  seenMsgIdQueue.push(msgId);
  if (seenMsgIdQueue.length > 200) {
    const oldest = seenMsgIdQueue.shift();
    if (oldest) seenMsgIds.delete(oldest);
  }
  return false;
}

// ── Send response to QQ ─────────────────────────────────────────
async function sendToQQ(
  bot: QQBot,
  openid: string,
  text: string,
  msgId: string,
  markdownDisabled: boolean,
): Promise<boolean> {
  const normalized = normalizeQQMarkdownReply(text);
  const chunks = splitQQMessage(normalized);

  for (const chunk of chunks) {
    if (!chunk) continue;

    if (!markdownDisabled) {
      try {
        await bot.sendPrivateMessage(openid, chunk, msgId, undefined, true);
        continue;
      } catch {
        markdownDisabled = true;
        console.error("QQ markdown 不可用，降级为纯文本");
      }
    }

    try {
      await bot.sendPrivateMessage(openid, chunk, msgId, undefined, false);
    } catch (err) {
      console.error(`发送失败: ${(err as Error).message}`);
      return markdownDisabled;
    }
  }
  return markdownDisabled;
}

// ── Slash commands ───────────────────────────────────────────────
function handleSlashCommand(
  openid: string,
  text: string,
  state: UserState,
): string | null {
  if (text === "/reset" || text === "/clear") {
    state.agent.reset();
    state.pendingApproval = null; // cancel any pending approval
    deleteSession(openid);
    return "对话已重置。";
  }

  if (text === "/status") {
    const n = state.agent.messageCount;
    return `会话: ${n} 条消息 | 模型: ${state.model} | 访问: ${buildAccessConfig().ownerOpenId ? "owner" : buildAccessConfig().allowlist?.length ? "allowlist" : runtimeBoundOpenId ? "runtime" : "open"}`;
  }

  if (text.startsWith("/model ")) {
    const newModel = text.slice(7).trim();
    if (newModel) {
      state.model = newModel;
      return `模型已切换: ${newModel}（仅影响新对话轮次）`;
    }
  }

  return null;
}

// ── Core message handler ─────────────────────────────────────────
async function handleMessage(bot: QQBot, msg: C2CMessage) {
  const text = msg.content?.trim();
  if (!text || isDuplicate(msg.id)) return;

  const openid = msg.author.user_openid;

  // Access control
  const verdict = decideQQAccess(buildAccessConfig(), openid);
  if (!verdict.accept) {
    console.error(`未授权访问: ${redactQQOpenId(openid)}`);
    return;
  }
  if (verdict.bindRuntime) {
    runtimeBoundOpenId = openid;
    console.error(`[访问] 运行时绑定: ${redactQQOpenId(openid)}`);
  }

  const state = getUserState(openid);

  // ── Check if there's a pending approval ────────────────────────
  if (state.pendingApproval) {
    const pending = state.pendingApproval;

    // Non-interactive commands during approval pause
    if (text === "/status") {
      await bot.sendPrivateMessage(openid, `等待审批中... ${state.agent.messageCount} 条消息`, msg.id, undefined, false);
      return;
    }
    if (text === "/reset" || text === "/clear") {
      state.agent.reset();
      state.pendingApproval = null;
      pending.resolve({ action: "deny" });
      deleteSession(openid);
      await bot.sendPrivateMessage(openid, "对话已重置（已取消待审批操作）。", msg.id, undefined, false);
      return;
    }

    const decision = parseApprovalReply(text);
    if (decision) {
      state.pendingApproval = null;
      console.error(`[审批] ${redactQQOpenId(openid)} → ${decision.action}`);
      await bot.sendPrivateMessage(
        openid,
        decision.action === "approve"
          ? "✓ 已批准"
          : decision.action === "always_allow"
            ? "✓ 已批准（始终允许此工具）"
            : "✗ 已拒绝",
        msg.id,
        undefined,
        false,
      );
      pending.resolve(decision);
      return;
    }

    // Unrecognized reply during approval → remind what's being asked
    await bot.sendPrivateMessage(openid, "请回复: 1=批准, 2=始终允许, 3=拒绝", msg.id, undefined, false);
    return;
  }

  // ── Slash commands ──────────────────────────────────────────────
  const cmdResponse = handleSlashCommand(openid, text, state);
  if (cmdResponse !== null) {
    await bot.sendPrivateMessage(openid, cmdResponse, msg.id, undefined, false);
    return;
  }

  // ── Normal conversation turn ────────────────────────────────────
  console.error(`[QQ→Agent] ${redactQQOpenId(openid)}: ${text.slice(0, 80)}`);

  try {
    const result = await state.agent.turn(text, createCallbacks(bot, openid, msg.id, state));

    // Send final reply
    if (result.reply) {
      console.error(`[Agent→QQ] ${redactQQOpenId(openid)}: ${result.reply.slice(0, 80)}`);
      state.markdownDisabled = await sendToQQ(
        bot, openid, result.reply, msg.id, state.markdownDisabled,
      );
    }

    // Persist session
    const dump = state.agent.dump();
    saveSession(openid, dump.messages, dump.alwaysAllow);
  } catch (err) {
    const errorMsg = `错误: ${(err as Error).message}`;
    console.error(`[Agent] ${redactQQOpenId(openid)}: ${errorMsg}`);
    try {
      await bot.sendPrivateMessage(openid, errorMsg, msg.id, undefined, false);
    } catch { /* can't do more */ }
  }
}

// ── Build agent callbacks ────────────────────────────────────────
function createCallbacks(
  bot: QQBot,
  openid: string,
  msgId: string,
  state: UserState,
): AgentCallbacks {
  return {
    onApprovalNeeded: async (toolName, input, formattedMessage) => {
      // Send approval request to QQ
      try {
        await bot.sendPrivateMessage(openid, formattedMessage, msgId, undefined, false);
      } catch { /* continue even if send fails */ }

      // Wait for QQ user's reply
      return new Promise<ApprovalDecision>((resolve) => {
        state.pendingApproval = { resolve, openid, msgId };
      });
    },

    onToolStart: async (toolName, input, isApproved) => {
      const prefix = isApproved ? "⚙️" : "⏳";
      const desc =
        toolName === "execute_shell"
          ? `\`${input.description || input.command}\``
          : toolName === "write_file"
            ? `\`${input.path}\``
            : toolName;
      try {
        await bot.sendPrivateMessage(openid, `${prefix} ${desc}`, msgId, undefined, false);
      } catch { /* ok */ }
    },

    onToolDone: async (toolName, input, result) => {
      const truncated = result.length > 300 ? result.slice(0, 300) + "..." : result;
      try {
        await bot.sendPrivateMessage(openid, truncated, msgId, undefined, false);
      } catch { /* ok */ }
    },

    onTextDelta: async (text) => {
      // Send intermediate thinking text chunks
      try {
        await bot.sendPrivateMessage(openid, `💭 ${text.slice(0, 500)}`, msgId, undefined, false);
      } catch { /* ok */ }
    },
  };
}

// ── Main ─────────────────────────────────────────────────────────
async function main() {
  console.error("QQ-Claude Agent 启动中...");
  console.error(`模型: ${CLAUDE_MODEL}`);
  console.error(`Endpoint: ${CLAUDE_BASE_URL || "api.anthropic.com"}`);
  console.error(`沙箱: ${config.sandbox}`);

  const bot = new QQBot({
    appid: config.appid!,
    secret: config.secret!,
    sandbox: config.sandbox,
  });

  bot.on("online", () => {
    console.error("QQ 机器人已上线！从 QQ 发送消息即可开始对话。");
  });

  bot.on("bot_error", (msg: string) => {
    console.error(`QQ 错误: ${msg}`);
  });

  bot.on("message.private", (msg: C2CMessage) => {
    handleMessage(bot, msg).catch((err) => {
      console.error(`处理消息异常: ${(err as Error).message}`);
    });
  });

  // Graceful shutdown
  const shutdown = async () => {
    console.error("\n正在关闭...");
    await bot.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await bot.start();
}

main().catch((err) => {
  console.error(`致命错误: ${(err as Error).message}`);
  process.exit(1);
});
