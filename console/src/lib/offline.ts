// 失联分级：后端已经算好了档位，控制台只负责把它显示出来。
//
// 两张数据源回答两个不同的问题，别混用：
//
//   * `GET /api/v1/assets/{id}` 里的 `offline_events` 是**当前这段沉默的账本**。
//     机器恢复心跳的那一刻，服务端会把这些行删掉（"恢复后重新计档"的实现方式），
//     所以它为空并不等于"从未失联"，只等于"此刻没有正在进行的失联"。
//   * 审计流 `asset.offline_*` 只增不删，是历史。恢复不会抹掉它。
//
// 阈值（90 / 300 秒）一律不在前端判断：档位只认接口给的 `tier` / `stage`，
// 这里只做时长格式化与文案。服务端改了阈值，控制台不需要跟着改。

import { api } from "./api";

export type OfflineTier = "reminder" | "event";

/** 档位的说法。table 里逐字出现，测试也按它断言。 */
export const tierLabels: Record<OfflineTier, string> = {
  reminder: "提醒",
  event: "失联事件",
};

/** 简短状态词，用在列表页「离线」原来的位置。 */
export const tierHeadlines: Record<OfflineTier, string> = {
  reminder: "提醒中",
  event: "已失联",
};

/** 这一档在回答什么问题——推送文案里的原话，不是我们编的。 */
export const tierNotes: Record<OfflineTier, string> = {
  reminder: "可能只是重启或网络抖动，值得看一眼",
  event: "确认失联，该处理了",
};

/** 颜色之外的第二、第三种区分手段：形状。圆环 = 提醒，实心方块 = 已确认。 */
export function tierGlyph(tier: OfflineTier | null): string {
  if (tier === "event") return "■";
  if (tier === "reminder") return "○";
  return "◌";
}

export function tierOf(value: unknown): OfflineTier | null {
  if (value === "reminder" || value === "event") return value;
  return null;
}

// ---------------------------------------------------------------- 时长

/**
 * 「1 分 36 秒」。向下取整：96.4 秒显示 1 分 36 秒，而不是 1 分 37 秒——
 * 静默时长是"至少这么久"，四舍五入会显示一个还没到过的数字。
 */
export function formatSilence(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const restSeconds = total % 60;
  if (minutes < 60) return restSeconds ? `${minutes} 分 ${restSeconds} 秒` : `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `${days} 天 ${hours % 24} 小时`;
}

/** 悬停用的绝对时间，带秒：失联时长是按秒数的，时间戳也按秒读。 */
export function absoluteTime(value: number | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 一句话说清「静默多久、在哪一档」。
 *
 * 没有档位时不编档位：30~90 秒之间服务端还没有发出任何事件，那就照实说
 * 没到提醒档，而不是把它塞进「提醒」里。
 */
export function silenceLine(silentFor: number | null | undefined, stage: unknown): string {
  const duration = formatSilence(silentFor);
  const tier = tierOf(stage);
  if (tier === "event") return `已失联 · 静默 ${duration}`;
  if (tier === "reminder") return `提醒中 · 静默 ${duration}`;
  if (stage) return `静默中 · 已静默 ${duration}`;
  return `静默中 · 尚未达到提醒阈值（已静默 ${duration}）`;
}

/**
 * 「离线」升级成两档的说法：提醒（可能只是重启）与已确认失联。
 * 档位只用接口给的 `stage`，前端不比较 90/300——阈值是服务端的事。
 * 放在这里而不是页面里：纯函数、可单测，也不让路由文件多导出一个非组件。
 */
export function silenceLabel(silence: { stage: unknown; silent_for: number }): {
  text: string;
  dot: string;
  cls: string;
  tier: OfflineTier | null;
} {
  const tier = tierOf(silence.stage);
  const duration = formatSilence(silence.silent_for);
  if (tier === "event")
    return {
      text: `已失联 · 静默 ${duration}`,
      dot: "text-destructive",
      cls: "text-destructive",
      tier,
    };
  if (tier === "reminder")
    return { text: `提醒中 · 静默 ${duration}`, dot: "text-warning", cls: "text-warning", tier };
  // 静默但还没到提醒档：不编一个档位，只说现在的事实。
  return {
    text: "静默中 · 尚未达到提醒阈值",
    dot: "text-warning",
    cls: "text-warning",
    tier: null,
  };
}

// ---------------------------------------------------------------- 当前静默（实时视图）

/**
 * `GET /api/v1/assets/offline` 的一行。`stage` 与 `tier` 同义，取值
 * `reminder` / `event`。
 */
export type OfflineAsset = {
  asset_id: string;
  name: string | null;
  silent_for: number;
  stage: string;
  last_seen: number;
};

export const readOfflineAssets = () => api.get<OfflineAsset[]>("/api/v1/assets/offline");

// ---------------------------------------------------------------- 当前这段沉默的账本

/**
 * `GET /api/v1/assets/{id}` 的 `offline_events[]`。`delivered=1` 只表示
 * "已经排进推送队列"，真正送没送到由外部 Webhook 决定，界面不能说"已送达"。
 */
export type OfflineEvent = {
  seq: number;
  id: string;
  asset_id: string;
  silent_for: number;
  last_seen: number | null;
  emitted_at: number;
  delivered: number | boolean;
  tier: string;
};

export function wasQueued(delivered: number | boolean | null | undefined): boolean {
  return Number(delivered) === 1;
}

/** 队列里排上了 ≠ 对方收到了。文案必须停在这一步。 */
export const queuedLabel = "已排入推送队列";
export const notQueuedLabel = "未排入推送队列";

export const queuedHint =
  "排入队列即算成功排队；是否真的送达由外部 Webhook 决定，控制台看不到回执。";

// ---------------------------------------------------------------- 历史（审计流）

/** 审计流的一行，只取这里用得到的字段，不依赖 service.ts 的全局类型。 */
export type OfflineAuditRow = {
  seq: number;
  event: string;
  entity_id: string;
  actor: string;
  created_at: number;
  details: Record<string, unknown> | null;
};

/**
 * 审计流只有在带 `before` 的时候才倒序（`ORDER BY seq DESC`），所以这里传一个
 * 大于任何真实 seq 的整数，等价于"从最新一条往前取 50 条"。没有 `before` 时
 * 接口给的是最旧的 50 条，画出来会是这台机器最早的那几次失联。
 */
const NEWEST_FIRST = Number.MAX_SAFE_INTEGER;

export const readOfflineAudit = (assetId: string) =>
  api.get<OfflineAuditRow[]>("/api/v1/audit", {
    entity_id: assetId,
    event_prefix: "asset.offline",
    before: NEWEST_FIRST,
    limit: 50,
  });

/** 事件名 → 档位。老记录可能没有 `details.tier`，按事件名推断。 */
const tierByEvent: Record<string, OfflineTier> = {
  "asset.offline_reminder": "reminder",
  "asset.offline_detected": "event",
};

/** 排进推送队列时另记的一条审计，用来还原历史记录里"是否入队"。 */
const QUEUED_EVENT = "asset.offline_queued";

export type OfflineHistoryEntry = {
  key: number;
  tier: OfflineTier;
  silentFor: number | null;
  at: number;
  queued: boolean;
};

/**
 * 把审计行整理成时间线。`asset.offline_queued` 不单独成行——它是上一条档位
 * 记录的附注，单独列出来会出现一条没有静默时长的"事件"。
 */
export function historyFromAudit(rows: OfflineAuditRow[]): OfflineHistoryEntry[] {
  const queuedIds = new Set<string>();
  for (const row of rows) {
    if (row.event !== QUEUED_EVENT) continue;
    const id = row.details?.["event_id"];
    if (typeof id === "string") queuedIds.add(id);
  }

  const entries: OfflineHistoryEntry[] = [];
  for (const row of rows) {
    if (row.event === QUEUED_EVENT) continue;
    const tier = tierOf(row.details?.["tier"]) ?? tierByEvent[row.event];
    if (!tier) continue; // 不认识的 asset.offline_* 不猜档位，也不占一行
    const silentFor = row.details?.["silent_for"];
    const eventId = row.details?.["event_id"];
    entries.push({
      key: row.seq,
      tier,
      silentFor: typeof silentFor === "number" ? silentFor : null,
      at: row.created_at,
      queued: typeof eventId === "string" && queuedIds.has(eventId),
    });
  }
  return entries;
}
