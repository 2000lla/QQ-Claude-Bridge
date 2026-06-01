import Anthropic from "@anthropic-ai/sdk";
import type { ApprovalDecision } from "./tools.js";
import {
  TOOLS,
  classifyTool,
  executeTool,
  formatApprovalRequest,
} from "./tools.js";

// ── Types ───────────────────────────────────────────────────────

export interface AgentConfig {
  model: string;
  maxTokens: number;
  systemPrompt: string;
  baseUrl?: string;
  workspace?: string;
}

export interface AgentCallbacks {
  /** Called when a tool needs user approval. Return a Promise that resolves when the user decides. */
  onApprovalNeeded: (
    toolName: string,
    input: Record<string, unknown>,
    formattedMessage: string,
  ) => Promise<ApprovalDecision>;

  /** Called when a tool is about to be executed (even safe ones). Useful for sending status to QQ. */
  onToolStart?: (toolName: string, input: Record<string, unknown>, isApproved: boolean) => void;

  /** Called after a tool completes. */
  onToolDone?: (
    toolName: string,
    input: Record<string, unknown>,
    result: string,
  ) => void;

  /** Called with each text chunk from Claude (streaming, optional). */
  onTextDelta?: (text: string) => void;
}

export interface AgentTurnResult {
  reply: string;
  toolCalls: { name: string; input: Record<string, unknown>; result: string }[];
}

// ── Agent ───────────────────────────────────────────────────────

export class Agent {
  private messages: Anthropic.MessageParam[] = [];
  private alwaysAllow = new Set<string>();
  private anthropic: Anthropic;

  constructor(private config: AgentConfig) {
    this.anthropic = new Anthropic({
      apiKey: process.env.ANTHROPIC_API_KEY ?? "sk-placeholder",
      ...(this.config.baseUrl ? { baseURL: this.config.baseUrl } : {}),
    });
  }

  /** Load conversation state from serialized data. */
  load(messages: Anthropic.MessageParam[], alwaysAllow: string[]): void {
    this.messages = messages;
    this.alwaysAllow = new Set(alwaysAllow);
  }

  /** Serialize current state for persistence. */
  dump(): {
    messages: Anthropic.MessageParam[];
    alwaysAllow: string[];
  } {
    return {
      messages: this.messages,
      alwaysAllow: [...this.alwaysAllow],
    };
  }

  /** Reset conversation. */
  reset(): void {
    this.messages = [];
  }

  /** Execute one turn: user message → model response → tool loop → final reply. */
  async turn(
    userMessage: string,
    callbacks: AgentCallbacks,
  ): Promise<AgentTurnResult> {
    const toolCalls: AgentTurnResult["toolCalls"] = [];
    this.messages.push({ role: "user", content: userMessage });

    // Loop: keep calling the model as long as it requests tool calls
    for (let iteration = 0; iteration < 10; iteration++) {
      const response = await this.callModel(callbacks);

      // Extract text content
      const textBlocks = response.content.filter(
        (b): b is Anthropic.TextBlock => b.type === "text",
      );
      const text = textBlocks.map((b) => b.text).join("\n");

      // Extract tool use blocks
      const toolBlocks = response.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      );

      // Stop reason
      const stopReason = (response as { stop_reason?: string }).stop_reason;

      if (toolBlocks.length === 0 || stopReason === "end_turn") {
        // No more tool calls — this is the final response
        if (text) {
          this.messages.push({ role: "assistant", content: text });
        }
        return { reply: text || "(no response)", toolCalls };
      }

      // Process tool calls
      const toolResults: Anthropic.ToolResultBlockParam[] = [];

      if (text) {
        // Send thinking text as a separate message so the user sees it
        callbacks.onTextDelta?.(text);
      }

      // Build assistant content for this step
      const assistantContent: Anthropic.ContentBlock[] = [
        ...textBlocks,
        ...toolBlocks,
      ];
      this.messages.push({ role: "assistant", content: assistantContent });

      for (const tb of toolBlocks) {
        const input = tb.input as Record<string, unknown>;
        const isSafe = classifyTool(tb.name, input) === "safe";
        const isAlwaysAllowed = this.alwaysAllow.has(tb.name);

        callbacks.onToolStart?.(tb.name, input, isSafe || isAlwaysAllowed);

        let result: string;
        let approved = true;

        if (isSafe || isAlwaysAllowed) {
          result = await executeTool(tb.name, input);
        } else {
          // Need approval — pause and ask the user
          const formattedMsg = formatApprovalRequest(tb.name, input);
          const decision = await callbacks.onApprovalNeeded(
            tb.name,
            input,
            formattedMsg,
          );

          if (decision.action === "deny") {
            approved = false;
            result = "用户拒绝了此操作";
          } else {
            if (decision.action === "always_allow") {
              this.alwaysAllow.add(tb.name);
            }
            result = await executeTool(tb.name, input);
          }
        }

        if (approved) {
          toolCalls.push({ name: tb.name, input, result });
          callbacks.onToolDone?.(tb.name, input, result);
        }

        toolResults.push({
          type: "tool_result",
          tool_use_id: tb.id,
          content: result,
        });
      }

      // Add tool results to conversation
      this.messages.push({ role: "user", content: toolResults });
    }

    // Exceeded max iterations
    return { reply: "(达到最大工具调用次数)", toolCalls };
  }

  private async callModel(callbacks: AgentCallbacks) {
    return this.anthropic.messages.create({
      model: this.config.model,
      max_tokens: this.config.maxTokens,
      system: this.config.systemPrompt,
      messages: this.messages,
      tools: TOOLS,
    });
  }

  /** Count current messages for status display. */
  get messageCount(): number {
    return this.messages.length;
  }
}
