import type Anthropic from "@anthropic-ai/sdk";

// ── Tool definitions (Anthropic format) ──────────────────────────

export const TOOLS: Anthropic.Tool[] = [
  {
    name: "execute_shell",
    description: "执行 shell 命令。会请求你的确认后再执行。",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的 shell 命令" },
        description: { type: "string", description: "简述这个命令的目的" },
      },
      required: ["command"],
    },
  },
  {
    name: "read_file",
    description: "读取文件内容",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "文件路径" },
        start_line: { type: "number", description: "起始行号 (可选)" },
        end_line: { type: "number", description: "结束行号 (可选)" },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "创建或覆写文件。会请求你的确认。",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "目标文件路径" },
        content: { type: "string", description: "要写入的内容" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_directory",
    description: "列出目录中的文件和子目录",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "目录路径" },
      },
      required: ["path"],
    },
  },
  {
    name: "search_code",
    description: "在文件中搜索文本模式 (grep)",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "搜索的正则表达式" },
        path: { type: "string", description: "搜索的目录路径" },
        include: { type: "string", description: "文件匹配模式，如 *.ts" },
      },
      required: ["pattern", "path"],
    },
  },
];

// ── Safety classification ───────────────────────────────────────

type ApprovalLevel = "safe" | "needs_approval";

export function classifyTool(toolName: string, input: Record<string, unknown>): ApprovalLevel {
  switch (toolName) {
    case "read_file":
    case "list_directory":
    case "search_code":
      return "safe";

    case "execute_shell": {
      const cmd = String(input.command ?? "");
      // Safe read-only commands
      if (
        /^(ls|cat|head|tail|wc|file|stat|pwd|which|echo|date|whoami|uname|node --version|npm --version|git status|git log|git diff|git branch|git show|git stash list|grep|find|du|df|ps|top)\b/.test(
          cmd.trim(),
        )
      ) {
        return "safe";
      }
      return "needs_approval";
    }

    case "write_file":
      return "needs_approval";

    default:
      return "needs_approval";
  }
}

// ── Tool execution ──────────────────────────────────────────────

export async function executeTool(
  toolName: string,
  input: Record<string, unknown>,
): Promise<string> {
  switch (toolName) {
    case "execute_shell": {
      const { command } = input as { command: string };
      const { execSync } = await import("node:child_process");
      try {
        const result = execSync(command, {
          encoding: "utf8",
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          cwd: process.env.QQ_WORKSPACE || process.cwd(),
        });
        return result || "(command completed with no output)";
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        return `命令失败: ${e.message}\n${e.stderr || e.stdout || ""}`;
      }
    }

    case "read_file": {
      const { path, start_line, end_line } = input as {
        path: string;
        start_line?: number;
        end_line?: number;
      };
      const { readFileSync } = await import("node:fs");
      const content = readFileSync(path, "utf8");
      const lines = content.split("\n");
      const start = (start_line ?? 1) - 1;
      const end = end_line ?? lines.length;
      return lines.slice(start, end).join("\n");
    }

    case "write_file": {
      const { path, content } = input as { path: string; content: string };
      const { writeFileSync, mkdirSync } = await import("node:fs");
      const { dirname } = await import("node:path");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, "utf8");
      return `文件已写入: ${path} (${Buffer.byteLength(content, "utf8")} bytes)`;
    }

    case "list_directory": {
      const { path } = input as { path: string };
      const { readdirSync } = await import("node:fs");
      const entries = readdirSync(path, { withFileTypes: true });
      return entries
        .map((e) => `${e.isDirectory() ? "📁" : "📄"} ${e.name}`)
        .join("\n");
    }

    case "search_code": {
      const { pattern, path: dir, include } = input as {
        pattern: string;
        path: string;
        include?: string;
      };
      const { execSync } = await import("node:child_process");
      const includeFlag = include ? `--include="${include}"` : "";
      try {
        return (
          execSync(
            `grep -rn --color=never ${includeFlag} "${pattern}" "${dir}"`,
            { encoding: "utf8", maxBuffer: 1024 * 1024 },
          ) || "未找到匹配项"
        );
      } catch (err: unknown) {
        const e = err as { status?: number; stdout?: string };
        if (e.status === 1) return "未找到匹配项";
        throw err;
      }
    }

    default:
      return `未知工具: ${toolName}`;
  }
}

// ── Format tool call for QQ display ─────────────────────────────

export function formatToolCallForQQ(
  toolName: string,
  input: Record<string, unknown>,
  result: string,
): string {
  const truncated =
    result.length > 200 ? result.slice(0, 200) + "..." : result;
  switch (toolName) {
    case "execute_shell":
      return `🔧 执行: \`${input.description || input.command}\`\n结果: ${truncated}`;
    case "read_file":
      return `📖 读取: \`${input.path}\`\n${truncated}`;
    case "write_file":
      return `✏️ 写入: \`${input.path}\``;
    case "list_directory":
      return `📁 列出: \`${input.path}\`\n${truncated}`;
    case "search_code":
      return `🔍 搜索: \`${input.pattern}\`\n${truncated}`;
    default:
      return `⚙️ ${toolName}: ${truncated}`;
  }
}

// ── Format approval request for QQ ──────────────────────────────

export function formatApprovalRequest(
  toolName: string,
  input: Record<string, unknown>,
): string {
  const divider = "━━━━━━━━━━━━━━━━━━━━";
  switch (toolName) {
    case "execute_shell": {
      const desc = input.description
        ? `${input.description}\n`
        : "";
      return [
        divider,
        `⚠️  Shell 命令确认`,
        `${desc}\`${input.command}\``,
        "",
        "1. 批准执行",
        "2. 始终允许",
        "3. 拒绝",
        divider,
      ].join("\n");
    }
    case "write_file": {
      const content = String(input.content ?? "");
      const preview =
        content.length > 300 ? content.slice(0, 300) + "..." : content;
      return [
        divider,
        `⚠️  文件写入确认`,
        `路径: \`${input.path}\``,
        `大小: ${Buffer.byteLength(content, "utf8")} bytes`,
        "",
        "```",
        preview,
        "```",
        "",
        "1. 批准写入",
        "2. 始终允许",
        "3. 拒绝",
        divider,
      ].join("\n");
    }
    default:
      return [
        divider,
        `⚠️  确认执行: ${toolName}`,
        "```json",
        JSON.stringify(input, null, 2),
        "```",
        "",
        "1. 批准",
        "2. 始终允许",
        "3. 拒绝",
        divider,
      ].join("\n");
  }
}

// ── Parse approval reply ────────────────────────────────────────

export type ApprovalDecision =
  | { action: "approve" }
  | { action: "always_allow" }
  | { action: "deny" };

export function parseApprovalReply(text: string): ApprovalDecision | null {
  const t = text.trim().toLowerCase();

  // Numeric
  if (t === "1" || t === "批准" || t === "批准执行" || t === "批准写入")
    return { action: "approve" };
  if (t === "2" || t === "始终允许" || t === "always")
    return { action: "always_allow" };
  if (t === "3" || t === "拒绝" || t === "deny" || t === "cancel")
    return { action: "deny" };

  // Keywords (Reasonix compatibility)
  if (
    t === "run" ||
    t === "run once" ||
    t === "approve" ||
    t === "yes" ||
    t === "y" ||
    t === "ok" ||
    t === "好" ||
    t === "行" ||
    t === "可以"
  )
    return { action: "approve" };
  if (t === "always" || t === "always allow") return { action: "always_allow" };
  if (t === "deny" || t === "no" || t === "n" || t === "不" || t === "别")
    return { action: "deny" };

  return null; // not an approval reply
}
