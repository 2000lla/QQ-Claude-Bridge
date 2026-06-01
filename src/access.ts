export interface QQAccessConfig {
  ownerOpenId?: string;
  allowlist?: readonly string[];
  runtimeBoundOpenId?: string | null;
}

export type QQAccessMode = "owner" | "allowlist" | "runtime" | "open";

export type QQAccessDecision =
  | { accept: true; mode: QQAccessMode; bindRuntime: boolean }
  | { accept: false; reason: "unauthorized" };

function normalizeQQOpenId(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function redactQQOpenId(openid: string | null | undefined): string {
  const normalized = normalizeQQOpenId(openid);
  if (!normalized) return "none";
  if (normalized.length <= 10) return normalized;
  return `${normalized.slice(0, 6)}...${normalized.slice(-4)}`;
}

export function decideQQAccess(config: QQAccessConfig, openid: string): QQAccessDecision {
  const candidate = normalizeQQOpenId(openid);
  if (!candidate) return { accept: false, reason: "unauthorized" };

  const ownerOpenId = normalizeQQOpenId(config.ownerOpenId);
  const allowlist = (() => {
    const list = Array.isArray(config.allowlist) ? [...config.allowlist] : [];
    return list.map((s: string) => normalizeQQOpenId(s)).filter((s): s is string => Boolean(s));
  })();
  const runtimeBoundOpenId = normalizeQQOpenId(config.runtimeBoundOpenId);

  if (ownerOpenId && candidate === ownerOpenId) {
    return { accept: true, mode: "owner", bindRuntime: false };
  }
  if (allowlist.includes(candidate)) {
    return { accept: true, mode: "allowlist", bindRuntime: false };
  }
  if (ownerOpenId || allowlist.length > 0) {
    return { accept: false, reason: "unauthorized" };
  }
  if (runtimeBoundOpenId) {
    return candidate === runtimeBoundOpenId
      ? { accept: true, mode: "runtime", bindRuntime: false }
      : { accept: false, reason: "unauthorized" };
  }
  return { accept: true, mode: "open", bindRuntime: true };
}
