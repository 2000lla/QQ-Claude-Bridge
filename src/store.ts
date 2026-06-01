import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";

const STORE_DIR =
  process.env.QQ_SESSION_DIR ?? join(homedir(), ".reasonix", "qq-claude-sessions");

interface StoredSession {
  openid: string;
  messages: Anthropic.MessageParam[];
  alwaysAllow: string[];
  updatedAt: string;
}

function ensureDir(): void {
  try { mkdirSync(STORE_DIR, { recursive: true }); } catch { /* ignore */ }
}

function sessionPath(openid: string): string {
  const safe = Buffer.from(openid).toString("hex");
  return join(STORE_DIR, `${safe}.json`);
}

export function saveSession(
  openid: string,
  messages: Anthropic.MessageParam[],
  alwaysAllow: string[],
): void {
  ensureDir();
  writeFileSync(
    sessionPath(openid),
    JSON.stringify({ openid, messages, alwaysAllow, updatedAt: new Date().toISOString() }, null, 2),
    "utf8",
  );
}

export function loadSession(openid: string): StoredSession | null {
  try {
    const raw = readFileSync(sessionPath(openid), "utf8");
    return JSON.parse(raw) as StoredSession;
  } catch {
    return null;
  }
}

export function deleteSession(openid: string): void {
  try { unlinkSync(sessionPath(openid)); } catch { /* ignore */ }
}

export function listSessions(): string[] {
  ensureDir();
  return readdirSync(STORE_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => Buffer.from(f.replace(".json", ""), "hex").toString());
}
