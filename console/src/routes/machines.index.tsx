import { Link, createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { DataTable, PageFrame } from "@/components/ConsoleShell";
import { Notice, Resource } from "@/components/Resource";
import { useService } from "@/lib/use-service";
import { readOfflineAssets, silenceLabel, tierOf, type OfflineAsset } from "@/lib/offline";
import {
  isOnDemandSsh,
  neverReportedHeartbeat,
  readAssets,
  relativeTime,
  type Asset,
  type Health,
} from "@/lib/service";

// SSH connectors are dialled on demand and never heartbeat, so the service's
// `online: false` / `health_state: "unknown"` for them mean "not applicable",
// not "down". Saying 离线 there would contradict a host that just answered.
const onDemand = {
  text: "按需连接",
  dot: "text-muted-foreground",
  cls: "text-muted-foreground",
} as const;

export function heartbeatLabel(
  health: Health | null,
  connectionType?: string,
): { text: string; dot: string } {
  if (isOnDemandSsh(health, connectionType)) return { text: onDemand.text, dot: onDemand.dot };
  // 「从来没过心跳」没有执行状态可说：写「失联」等于暗示它连上过。
  if (neverReportedHeartbeat(health)) return { text: "—", dot: "text-muted-foreground" };
  if (!health || !health.online) return { text: "失联", dot: "text-destructive" };
  // 服务端发的是编码（2 = 正在工作，3 = 另一控制器在工作），不是字符串。
  if (health.execution_state === 2 || health.execution_state === "busy")
    return { text: "工作", dot: "text-primary" };
  if (health.execution_state === 3 || health.execution_state === "waiting")
    return { text: "等待其他控制器", dot: "text-warning" };
  return { text: "空闲", dot: "text-success" };
}

function healthLabel(health: Health | null, connectionType?: string) {
  if (isOnDemandSsh(health, connectionType)) return { text: onDemand.text, cls: onDemand.cls };
  if (!health) return { text: "无数据", cls: "text-destructive" };
  if (!health.online) return { text: "离线", cls: "text-destructive" };
  if (health.health_state === "healthy") return { text: "正常", cls: "text-success" };
  if (health.health_state === "degraded") return { text: "告警", cls: "text-warning" };
  return { text: health.health_state, cls: "text-warning" };
}

/** 状态点。没有状态可报时只写「—」，不画一个没有颜色的圆点。 */
function Dot({ text, dot }: { text: string; dot: string }) {
  if (text === "—") return <span className="text-muted-foreground">—</span>;
  return <span className={dot}>● {text}</span>;
}

/** Sparkline of heartbeat arrival times, the shape the demo only faked. */
function HeartbeatBar({ history }: { history?: Health["state_history"] }) {
  if (!history?.length) return <span className="text-xs text-muted-foreground">无心跳记录</span>;
  const last = history.slice(-20);
  const now = Date.now() / 1000;
  const bars = last.map((point, index) => {
    const age = Math.max(0, now - point.at);
    // Height encodes how recent the beat is: a gap means the agent went quiet.
    const height = Math.max(2, Math.min(20, 20 - Math.min(20, (age / 30) * 20)));
    return <span key={index} style={{ height }} className="w-1.5 rounded-sm bg-primary/70" />;
  });
  const newest = last[last.length - 1]?.at;
  return (
    <div className="flex items-center gap-3">
      <div className="flex h-5 items-end gap-0.5">{bars}</div>
      <span className="whitespace-nowrap text-xs text-muted-foreground">
        {newest ? relativeTime(newest) : "—"}
      </span>
    </div>
  );
}

export const Route = createFileRoute("/machines/")({
  head: () => ({
    meta: [
      { title: "机器 · OPS·AI" },
      { name: "description", content: "受管机器列表 · 执行器与连接器 · 实时心跳" },
      { property: "og:title", content: "机器 · OPS·AI" },
      { property: "og:description", content: "受管机器列表 · 执行器与连接器 · 实时心跳" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: AssetsPage,
});

export function AssetsPage() {
  const assets = useService<Asset[]>(readAssets, [], { pollMs: 10000 });
  // 一次拿全部静默机器，而不是每台机器各发一次请求；跟随列表的 10 秒刷新节奏，
  // 不另起定时器。
  const offline = useService<OfflineAsset[]>(readOfflineAssets, [], { pollMs: 10000 });
  const [onlySilent, setOnlySilent] = useState(false);

  const silent = new Map<string, OfflineAsset>();
  if (offline.status === "ready") {
    for (const item of offline.data) silent.set(item.asset_id, item);
  }
  // 后台已经把这台机器从资产里注销了，但它的在线记录还在：不拿它计数。
  // 资产列表还没到时无法比对，先按全部计，避免横幅在首屏闪成「没问题」。
  const liveIds =
    assets.status === "ready"
      ? new Set(assets.data.filter((asset) => !asset.retired_at).map((asset) => asset.id))
      : null;
  const needsAttention = [...silent.values()].filter(
    (item) => liveIds === null || liveIds.has(item.asset_id),
  );
  const confirmed = needsAttention.filter((item) => tierOf(item.stage) === "event").length;
  // Agent 注册了却一次都没连上来：它既不在静默名单里，也不会被静默检测计时。
  // 不单独写出来，横幅就会在「一台机器标着离线」的同时说「没有问题」。
  const neverReported =
    assets.status === "ready"
      ? assets.data.filter(
          (asset) =>
            !asset.retired_at &&
            asset.connection_type === "agent" &&
            neverReportedHeartbeat(asset.health),
        )
      : [];
  // 静默阈值也来自服务端（health.offline_ttl_seconds），不在文案里写 30。
  const ttl =
    assets.status === "ready"
      ? assets.data
          .map((asset) => asset.health?.offline_ttl_seconds)
          .find((v) => typeof v === "number")
      : undefined;

  return (
    <PageFrame
      title="机器"
      desc="执行器与连接器 · 实时心跳"
      action={<span className="text-xs text-muted-foreground">心跳间隔 5 秒 · 每 10 秒刷新</span>}
    >
      <div className="mb-5 rounded-md border bg-card px-4 py-3">
        {offline.status === "ready" ? (
          needsAttention.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              没有正在静默的机器。
              {ttl ? `心跳中断超过 ${ttl} 秒` : "心跳中断到阈值之后"}才会出现在这里。
            </p>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setOnlySilent((value) => !value)}
                aria-pressed={onlySilent}
                className="flex items-center gap-2 rounded text-left hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <AlertTriangle className="size-4 text-warning" aria-hidden />
                <span className="text-sm font-medium">{needsAttention.length} 台需要关注</span>
                <span className="text-xs text-muted-foreground">
                  {confirmed > 0
                    ? `其中 ${confirmed} 台已确认失联`
                    : "都是提醒档，可能只是重启或网络抖动"}
                  {onlySilent ? " · 正在只看这些" : " · 点击只看这些"}
                </span>
              </button>
              <div className="flex flex-wrap items-center gap-2">
                {needsAttention.slice(0, 6).map((item) => (
                  <Link
                    key={item.asset_id}
                    to="/machines/$id"
                    params={{ id: item.asset_id }}
                    className="rounded border bg-background px-2 py-0.5 font-mono text-[11px] hover:border-primary"
                    title={`${silenceLabel(item).text} · ${relativeTime(item.last_seen)}`}
                  >
                    {item.name || item.asset_id}
                  </Link>
                ))}
                {needsAttention.length > 6 ? (
                  <span className="text-[11px] text-muted-foreground">
                    另 {needsAttention.length - 6} 台
                  </span>
                ) : null}
              </div>
            </div>
          )
        ) : offline.status === "error" ? (
          <p role="alert" className="text-sm text-muted-foreground">
            静默状态读取失败：{offline.message}（下面仍按最后可得的心跳显示）
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">读取静默状态…</p>
        )}
        {neverReported.length > 0 ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 border-t pt-2">
            <span className="text-sm text-destructive">
              ● {neverReported.length} 台 Agent 注册后从未上报心跳
            </span>
            <span className="text-xs text-muted-foreground">
              连不上就没法计时，静默名单里不会有它们
            </span>
            {neverReported.slice(0, 6).map((asset) => (
              <Link
                key={asset.id}
                to="/machines/$id"
                params={{ id: asset.id }}
                className="rounded border bg-background px-2 py-0.5 font-mono text-[11px] hover:border-primary"
              >
                {asset.name || asset.id}
              </Link>
            ))}
            {neverReported.length > 6 ? (
              <span className="text-[11px] text-muted-foreground">
                另 {neverReported.length - 6} 台
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      <Resource
        value={assets}
        empty={(rows) => rows.length === 0}
        emptyText="还没有注册任何资产。资产注册目前走管理员 API。"
      >
        {(rows) => {
          const live = rows.filter((asset) => !asset.retired_at);
          // 只看静默：筛选的是「上面那张实时图里有它」的机器，不是自己再算一遍时长。
          const visible = onlySilent ? live.filter((asset) => silent.has(asset.id)) : live;
          const executor = visible.filter((asset) => asset.connection_type === "agent");
          const connector = visible.filter((asset) => asset.connection_type === "ssh");
          // The host the service itself runs on (connector_local). Shown first:
          // it is the one machine every install has.
          const host = visible.filter((asset) => asset.connection_type === "local");
          const other = visible.filter(
            (asset) => !["agent", "ssh", "local"].includes(asset.connection_type),
          );
          /** 静默中的机器：把「离线」换成带档位的说法；其余继续用原来的标签。 */
          const statusOf = (asset: Asset) => {
            const record = silent.get(asset.id);
            if (record && !isOnDemandSsh(asset.health, asset.connection_type)) {
              const label = silenceLabel(record);
              return { text: label.text, cls: label.cls };
            }
            // 「从未连上来」和「刚掉线」不是一回事：前者没有可以计时的起点，
            // 也不会出现在静默名单里。两个都写「离线」，运维就分不清是机器掉了
            // 还是这台机器从来没配置通。
            if (neverReportedHeartbeat(asset.health)) {
              return { text: "从未连上", cls: "text-destructive" };
            }
            return healthLabel(asset.health, asset.connection_type);
          };
          return (
            <div className="space-y-8">
              {onlySilent && visible.length === 0 ? (
                <Notice>这些机器已经不再静默（可能刚恢复心跳）。取消筛选可看到全部机器。</Notice>
              ) : null}
              {host.length > 0 && (
                <section aria-label="主服务宿主机">
                  <h2 className="mb-4 font-medium">主服务宿主机 · {host.length}</h2>
                  <DataTable
                    cols={["主机名", "连接类型", "健康", "执行状态", "允许账号", "标签", "备注"]}
                    rows={host.map((asset) => {
                      const health = statusOf(asset);
                      const beat = heartbeatLabel(asset.health, asset.connection_type);
                      return [
                        <Link
                          to="/machines/$id"
                          params={{ id: asset.id }}
                          className="text-primary hover:underline"
                        >
                          {asset.name || asset.id}
                        </Link>,
                        <span>本机{asset.local_enabled === false ? " · 已停用" : ""}</span>,
                        <Dot text={health.text} dot={health.cls} />,
                        <Dot text={beat.text} dot={beat.dot} />,
                        <span className="text-xs">
                          {asset.allowed_users.length ? asset.allowed_users.join(", ") : "—"}
                        </span>,
                        <span className="text-xs">
                          {asset.tags.length ? asset.tags.join(" / ") : "—"}
                        </span>,
                        <span className="font-sans text-xs">{asset.notes || "—"}</span>,
                      ];
                    })}
                  />
                </section>
              )}

              {onlySilent && executor.length === 0 ? null : (
                <section aria-label="执行器">
                  <h2 className="mb-4 font-medium">执行器 · {executor.length}</h2>
                  {executor.length === 0 ? (
                    <Notice>没有 agent 类型的执行器。装好 agent 并配对后会自动出现在这里。</Notice>
                  ) : (
                    <DataTable
                      cols={["主机名", "连接类型", "健康", "执行状态", "允许账号", "标签", "心跳"]}
                      rows={executor.map((asset) => {
                        const health = statusOf(asset);
                        const beat = heartbeatLabel(asset.health, asset.connection_type);
                        return [
                          <Link
                            to="/machines/$id"
                            params={{ id: asset.id }}
                            className="text-primary hover:underline"
                          >
                            {asset.name || asset.id}
                          </Link>,
                          <span>{asset.connection_type}</span>,
                          <Dot text={health.text} dot={health.cls} />,
                          <Dot text={beat.text} dot={beat.dot} />,
                          <span className="text-xs">
                            {asset.allowed_users.length ? asset.allowed_users.join(", ") : "—"}
                          </span>,
                          <span className="text-xs">
                            {asset.tags.length ? asset.tags.join(" / ") : "—"}
                          </span>,
                          isOnDemandSsh(asset.health, asset.connection_type) ? (
                            <span className="text-xs text-muted-foreground">
                              无心跳（按需连接）
                            </span>
                          ) : (
                            <HeartbeatBar history={asset.health?.state_history} />
                          ),
                        ];
                      })}
                    />
                  )}
                </section>
              )}

              {onlySilent && connector.length === 0 ? null : (
                <section aria-label="连接器" className="border-t pt-6">
                  <h2 className="mb-4 font-medium">连接器 · {connector.length}</h2>
                  {connector.length === 0 ? (
                    <Notice>没有 SSH 连接器。SSH 资产的连接配置在资产详情里设置。</Notice>
                  ) : (
                    <div className="grid gap-3 xl:grid-cols-2">
                      {connector.map((asset) => (
                        <Link
                          key={asset.id}
                          to="/machines/$id"
                          params={{ id: asset.id }}
                          className="min-w-0 rounded-md border bg-card p-4 hover:border-primary"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium">{asset.name || asset.id}</span>
                            <span
                              className="text-xs text-muted-foreground"
                              title="SSH 连接器没有心跳，在详情页可以测试连接"
                            >
                              SSH · ● {onDemand.text}
                            </span>
                          </div>
                          <p className="mt-2 break-all font-mono text-xs text-muted-foreground">
                            {typeof asset.account_notes === "object" && asset.account_notes
                              ? Object.keys(asset.account_notes).join(", ") || "未配置账号"
                              : "未配置账号"}
                          </p>
                          <p className="mt-3 break-words text-sm">{asset.notes || "无备注"}</p>
                        </Link>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {other.length > 0 && (
                <section aria-label="其他连接类型" className="border-t pt-6">
                  <h2 className="mb-4 font-medium">其他 · {other.length}</h2>
                  <DataTable
                    cols={["主机名", "连接类型", "健康", "备注"]}
                    rows={other.map((asset) => {
                      const health = statusOf(asset);
                      return [
                        <Link
                          to="/machines/$id"
                          params={{ id: asset.id }}
                          className="text-primary hover:underline"
                        >
                          {asset.name || asset.id}
                        </Link>,
                        <span>{asset.connection_type}</span>,
                        <Dot text={health.text} dot={health.cls} />,
                        <span className="font-sans text-xs">{asset.notes || "—"}</span>,
                      ];
                    })}
                  />
                </section>
              )}

              <p className="text-xs text-muted-foreground">
                资产注册走管理员 API（<code className="font-mono">POST /api/v1/assets</code>
                ）。控制台负责查看、备注、标签与生命周期。
              </p>
            </div>
          );
        }}
      </Resource>
    </PageFrame>
  );
}
