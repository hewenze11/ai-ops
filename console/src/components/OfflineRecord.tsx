import { BellRing, Siren, Timer } from "lucide-react";

import {
  absoluteTime,
  formatSilence,
  historyFromAudit,
  notQueuedLabel,
  queuedHint,
  queuedLabel,
  readOfflineAudit,
  tierHeadlines,
  tierLabels,
  tierNotes,
  tierOf,
  wasQueued,
  type OfflineEvent,
  type OfflineHistoryEntry,
  type OfflineTier,
} from "@/lib/offline";
import { neverReportedHeartbeat, relativeTime, type Health } from "@/lib/service";
import { useService, useNow } from "@/lib/use-service";

/**
 * 档位标签。颜色之外还有字：只靠颜色的话，色觉不同的运维读不出两档的区别。
 */
export function TierTag({ tier }: { tier: OfflineTier }) {
  const tone =
    tier === "event"
      ? "border-destructive/50 bg-destructive/10 text-destructive"
      : "border-warning/50 bg-warning/10 text-warning";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium ${tone}`}
    >
      {tierLabels[tier]}
    </span>
  );
}

/** 时间线的节点：提醒是空心圆环，失联是实心方块。形状不同，不只是换色。 */
function Node({ tier }: { tier: OfflineTier }) {
  if (tier === "event") {
    return (
      <span
        className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-[3px] bg-destructive text-destructive-foreground"
        aria-hidden
      >
        <Siren className="size-3.5" />
      </span>
    );
  }
  return (
    <span
      className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border-2 border-warning/70 bg-card text-warning"
      aria-hidden
    >
      <BellRing className="size-3" />
    </span>
  );
}

function HistoryEntry({ entry: item, last }: { entry: OfflineHistoryEntry; last: boolean }) {
  const duration =
    item.silentFor === null ? "静默时长服务未提供" : `静默 ${formatSilence(item.silentFor)}`;
  return (
    <li className="flex gap-3">
      <div className="flex flex-col items-center">
        <Node tier={item.tier} />
        {last ? null : <span className="mt-1 w-px flex-1 bg-border" aria-hidden />}
      </div>
      <div className={last ? "min-w-0 flex-1" : "min-w-0 flex-1 pb-4"}>
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <TierTag tier={item.tier} />
          <span
            className={item.tier === "event" ? "text-sm text-destructive" : "text-sm text-warning"}
          >
            {duration}
          </span>
          <span className="text-xs text-muted-foreground" title={absoluteTime(item.at)}>
            {relativeTime(item.at)}
          </span>
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {tierNotes[item.tier]} ·{" "}
          <span title={queuedHint}>{item.queued ? queuedLabel : notQueuedLabel}</span>
        </p>
      </div>
    </li>
  );
}

/**
 * 空状态顺带解释阈值：为什么"抖了一下"什么推送都没有。
 *
 * 数字取自 `health`，不在前端写死。服务端调了窗口而页面还在说旧数字，是那种
 * 没人会发现的谎；接口没给（老版本服务端）就只说档位、不编秒数。
 */
export function EmptyHistory({ health }: { health: Health | null }) {
  const ttl = health?.offline_ttl_seconds;
  const reminder = health?.offline_tiers_seconds?.reminder;
  const event = health?.offline_tiers_seconds?.event;
  const known = [ttl, reminder, event].every((value) => typeof value === "number");
  const seconds = (value: number) => (
    <span className="font-mono text-foreground/80">{value} 秒</span>
  );
  return (
    <div className="mt-3 rounded-md border border-dashed bg-background/40 px-4 py-5">
      <p className="text-sm font-medium">这台机器没有失联历史</p>
      <p className="mt-1 text-sm text-muted-foreground">
        {known ? (
          <>
            心跳中断 {seconds(ttl as number)} 才算静默；静默到 {seconds(reminder as number)}{" "}
            发一次「提醒」，到 {seconds(event as number)} 升为「失联事件」。{" "}
          </>
        ) : (
          <>心跳中断一段时间才算静默；服务端先发一次「提醒」，更久之后升为「失联事件」。 </>
        )}
        每档、每段沉默只发一次，机器恢复后重新计 —— 所以网络抖一下通常什么记录都不会留下。
      </p>
    </div>
  );
}

/**
 * 详情页正文。导出出来给测试直接渲染：真实组件要带 Route 上下文。
 */
export function OfflineRecordBody({
  health,
  current,
  audit,
}: {
  health: Health | null;
  current: OfflineEvent[];
  audit:
    | { status: "idle" | "loading" }
    | { status: "ready"; data: OfflineHistoryEntry[] }
    | { status: "error"; message: string };
}) {
  const silentFor = typeof health?.silent_for === "number" ? health.silent_for : null;
  const currentlySilent = health?.online === false && silentFor !== null;
  const latest = current[0] ?? null; // 服务端按 seq 倒序给，第一条就是最新一档
  const currentTier = currentlySilent ? tierOf(latest?.tier) : null;
  const entries = audit.status === "ready" ? audit.data : [];

  return (
    <>
      {currentlySilent ? (
        <div
          role="status"
          className={`rounded-md border px-3 py-2.5 ${
            currentTier === "event"
              ? "border-destructive/40 bg-destructive/5"
              : currentTier === "reminder"
                ? "border-warning/40 bg-warning/5"
                : "border-border bg-background/40"
          }`}
        >
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <Timer
              className={
                currentTier === "event" ? "size-3.5 text-destructive" : "size-3.5 text-warning"
              }
              aria-hidden
            />
            <span className="font-medium">当前已静默 {formatSilence(silentFor)}</span>
            {currentTier ? (
              <TierTag tier={currentTier} />
            ) : (
              <span className="text-xs text-muted-foreground">尚未达到提醒阈值</span>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {currentTier
              ? `${tierHeadlines[currentTier]}：${tierNotes[currentTier]}。`
              : "心跳已中断，但还没到提醒阈值，平台此刻不会推送。"}
            {latest ? (
              <span title={queuedHint}>
                {" "}
                这一段沉默的推送状态：{wasQueued(latest.delivered) ? queuedLabel : notQueuedLabel}。
              </span>
            ) : (
              <span> 还没有为这段沉默生成档位记录：未到提醒阈值，或服务端未开启失联检测。</span>
            )}
          </p>
        </div>
      ) : null}

      {audit.status === "error" ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          失联历史读取失败：{audit.message}
        </p>
      ) : audit.status === "idle" ? (
        <p className="mt-3 text-sm text-muted-foreground">需要管理令牌后读取失联历史。</p>
      ) : audit.status === "loading" ? (
        <p className="mt-3 text-sm text-muted-foreground">读取失联历史…</p>
      ) : entries.length === 0 ? (
        currentlySilent ? (
          <p className="mt-3 text-sm text-muted-foreground">这段沉默还没有产生任何档位记录。</p>
        ) : neverReportedHeartbeat(health) ? (
          // 「没有记录」在这里有两个完全不同的原因，说错了会让人以为它一直好好的。
          <div className="mt-3 rounded-md border border-dashed bg-background/40 px-4 py-5">
            <p className="text-sm font-medium">这台机器一次都没有上报过心跳</p>
            <p className="mt-1 text-sm text-muted-foreground">
              静默时长从最后一次心跳算起。没有那一次，平台既不能判断它是否在线，也不会为它生成提醒或失联事件
              —— 先确认 Agent 装好了、令牌是对的、能连到这个服务。
            </p>
          </div>
        ) : (
          <EmptyHistory health={health} />
        )
      ) : (
        <>
          <p className="mt-3 text-xs text-muted-foreground">
            {currentlySilent
              ? "下面是从审计流读到的历史，新的在上；最上面一条可能属于当前这段沉默。"
              : "当前在线，下面保留的是历史记录：最近一次失联已经恢复。"}
          </p>
          <ol className="mt-3" aria-label="失联与提醒记录">
            {entries.map((entry, index) => (
              <HistoryEntry key={entry.key} entry={entry} last={index === entries.length - 1} />
            ))}
          </ol>
        </>
      )}
    </>
  );
}

/**
 * 「失联记录」区块。
 *
 * 两个数据源各管一件事：`health.silent_for` + `offline_events`（详情请求里
 * 已经带着）说"此刻是否还在沉默中"，审计流说"历史上失联过几次"。恢复后
 * 前者会空掉，那是正常现象，不是矛盾。
 *
 * 审计流是第二个请求，和详情请求同时发出；它失败只会让这一块显示错误，
 * 不会影响整页。
 */
export function OfflineRecord({
  assetId,
  health,
  current,
}: {
  assetId: string;
  health: Health | null;
  current: OfflineEvent[];
}) {
  const audit = useService(() => readOfflineAudit(assetId), [assetId], { pollMs: 10000 });
  useNow(10000); // 「N 分钟前」跟着走；静默时长本身来自服务端，不读本机时钟

  const value =
    audit.status === "ready"
      ? ({ status: "ready", data: historyFromAudit(audit.data) } as const)
      : audit.status === "error"
        ? ({ status: "error", message: audit.message } as const)
        : ({ status: audit.status } as const);

  return (
    <section aria-labelledby="offline-title" className="rounded-md border bg-card p-4">
      {/* 说明另起一行：右栏只有三百多像素，挤在标题右边会被卡片边缘切掉。 */}
      <div className="mb-3">
        <h2 id="offline-title" className="font-medium">
          失联记录
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          历史来自审计流 · 按发生时间倒序 · 最多 50 条
        </p>
      </div>

      <OfflineRecordBody health={health} current={current} audit={value} />

      <p className="mt-3 border-t pt-2 text-xs text-muted-foreground">
        静默时长由服务端计时，不读本机时钟；显示时向下取整到秒。
      </p>
    </section>
  );
}
