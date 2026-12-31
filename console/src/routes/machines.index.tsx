import { Link, createFileRoute } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { AlertTriangle, Archive, RotateCcw, Trash2 } from "lucide-react";
import { PageFrame } from "@/components/ConsoleShell";
import { Notice, Resource } from "@/components/Resource";
import { PurgeAssetDialog, RetireAssetDialog } from "@/components/AssetDialogs";
import { useService } from "@/lib/use-service";
import { readOfflineAssets, silenceLabel, tierOf, type OfflineAsset } from "@/lib/offline";
import {
  connectionTypeLabel,
  errorText,
  formatTime,
  isOnDemandSsh,
  neverReportedHeartbeat,
  readAllAssets,
  relativeTime,
  unretireAsset,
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
  if (health?.health_state === "disabled") return { text: "已停用", dot: "text-muted-foreground" };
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
  if (health.health_state === "disabled") return { text: "已停用", cls: "text-muted-foreground" };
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
      { name: "description", content: "受管机器列表 · SSH 宿主机、执行器与本机环境 · 实时心跳" },
      { property: "og:title", content: "机器 · OPS·AI" },
      {
        property: "og:description",
        content: "受管机器列表 · SSH 宿主机、执行器与本机环境 · 实时心跳",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: AssetsPage,
});

/** Group heading: name + count in parentheses. The row numbers also carry it. */
function GroupTitle({ children }: { children: ReactNode }) {
  return <h2 className="mb-3 text-sm font-semibold text-foreground">{children}</h2>;
}

function GroupCount({ count }: { count: number }) {
  return (
    <span className="ml-1 font-mono text-xs font-normal text-muted-foreground">（{count}）</span>
  );
}

/**
 * Machine table with an explicit first column for the sequence number: the
 * largest number in a group is its count, so the heading needs no other tally.
 */
function MachineTable({
  cols,
  widths,
  rows,
}: {
  cols: string[];
  widths: string[];
  rows: ReactNode[][];
}) {
  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <table className="w-full table-fixed text-sm">
        <colgroup>
          {widths.map((w, index) => (
            <col key={index} className={w} />
          ))}
        </colgroup>
        <thead className="bg-muted text-left text-xs text-muted-foreground">
          <tr>
            {cols.map((c, index) => (
              <th
                key={c}
                scope="col"
                className={`px-3 py-2.5 font-medium ${index === 0 ? "text-center" : ""}`}
              >
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t align-middle hover:bg-accent/30">
              {r.map((c, j) => (
                <td
                  key={j}
                  className={`min-w-0 break-words px-3 py-3 font-mono text-[13px] ${j === 0 ? "text-center" : ""}`}
                >
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Seq({ n }: { n: number }) {
  return <span className="tabular-nums text-muted-foreground">{n}</span>;
}

function RetireButton({ asset, onRetire }: { asset: Asset; onRetire: (asset: Asset) => void }) {
  return (
    <button
      type="button"
      onClick={() => onRetire(asset)}
      aria-label={`移除机器 ${asset.name || asset.id}`}
      title="归档这台机器：从列表隐藏，历史保留，可恢复"
      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-destructive/30 px-2 text-xs text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <Archive className="size-3.5" aria-hidden />
      移除
    </button>
  );
}

export function AssetsPage() {
  const assets = useService<Asset[]>(readAllAssets, [], { pollMs: 10000 });
  // 一次拿全部静默机器，而不是每台机器各发一次请求；跟随列表的 10 秒刷新节奏，
  // 不另起定时器。
  const offline = useService<OfflineAsset[]>(readOfflineAssets, [], { pollMs: 10000 });
  const [onlySilent, setOnlySilent] = useState(false);
  const [retiring, setRetiring] = useState<Asset | null>(null);
  const [purging, setPurging] = useState<Asset | null>(null);

  const all = assets.status === "ready" ? assets.data : [];
  const silent = new Map<string, OfflineAsset>();
  if (offline.status === "ready") {
    for (const item of offline.data) silent.set(item.asset_id, item);
  }
  // 后台已经把这台机器从资产里注销了，但它的在线记录还在：不拿它计数。
  // 资产列表还没到时无法比对，先按全部计，避免横幅在首屏闪成「没问题」。
  const liveIds =
    assets.status === "ready"
      ? new Set(all.filter((asset) => !asset.retired_at).map((asset) => asset.id))
      : null;
  const needsAttention = [...silent.values()].filter(
    (item) => liveIds === null || liveIds.has(item.asset_id),
  );
  const confirmed = needsAttention.filter((item) => tierOf(item.stage) === "event").length;
  // Agent 注册了却一次都没连上来：它既不在静默名单里，也不会被静默检测计时。
  // 不单独写出来，横幅就会在「一台机器标着离线」的同时说「没有问题」。
  const neverReported =
    assets.status === "ready"
      ? all.filter(
          (asset) =>
            !asset.retired_at &&
            asset.connection_type === "agent" &&
            neverReportedHeartbeat(asset.health),
        )
      : [];
  // 静默阈值也来自服务端（health.offline_ttl_seconds），不在文案里写 30。
  const ttl =
    assets.status === "ready"
      ? all.map((asset) => asset.health?.offline_ttl_seconds).find((v) => typeof v === "number")
      : undefined;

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

  const usersCell = (asset: Asset) => (
    <span className="text-xs">
      {asset.allowed_users.length ? asset.allowed_users.join(", ") : "—"}
    </span>
  );
  const tagsCell = (asset: Asset) => (
    <span className="text-xs">{asset.tags.length ? asset.tags.join(" / ") : "—"}</span>
  );
  const nameCell = (asset: Asset) => (
    <Link
      to="/machines/$id"
      params={{ id: asset.id }}
      className="font-medium text-primary hover:underline"
    >
      {asset.name || asset.id}
    </Link>
  );

  return (
    <PageFrame
      title="机器"
      desc="SSH 宿主机（连接器）在上，执行器（Agent）在下 · 分组内左侧编号即数量 · 实时心跳"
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
          const archived = rows.filter((asset) => asset.retired_at !== null);
          // 只看静默：筛选的是「上面那张实时图里有它」的机器，不是自己再算一遍时长。
          const visible = onlySilent ? live.filter((asset) => silent.has(asset.id)) : live;
          // 连接器（SSH）在上，执行器（Agent）在其下；本机环境是服务自己所在的环境，
          // 排在最后。顺序固定，不随数量变化。
          const connector = visible.filter((asset) => asset.connection_type === "ssh");
          const executor = visible.filter((asset) => asset.connection_type === "agent");
          const local = visible.filter((asset) => asset.connection_type === "local");
          const other = visible.filter(
            (asset) => !["agent", "ssh", "local"].includes(asset.connection_type),
          );

          const retireAction = (asset: Asset) => (
            <RetireButton asset={asset} onRetire={setRetiring} />
          );

          return (
            <div className="space-y-8">
              {onlySilent && visible.length === 0 ? (
                <Notice>这些机器已经不再静默（可能刚恢复心跳）。取消筛选可看到全部机器。</Notice>
              ) : null}

              {onlySilent && connector.length === 0 ? null : (
                <section aria-label="SSH 宿主机">
                  <GroupTitle>
                    SSH 宿主机
                    <GroupCount count={connector.length} />
                  </GroupTitle>
                  {connector.length === 0 ? (
                    <Notice>没有 SSH 宿主机。SSH 资产的连接配置在资产详情里设置。</Notice>
                  ) : (
                    <div className="grid gap-3 xl:grid-cols-2">
                      {connector.map((asset, index) => (
                        <div
                          key={asset.id}
                          className="flex min-w-0 gap-3 rounded-md border bg-card p-4 transition-colors hover:border-primary/50"
                        >
                          <span className="w-5 shrink-0 pt-0.5 text-center font-mono text-xs tabular-nums text-muted-foreground">
                            {index + 1}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              {nameCell(asset)}
                              <span
                                className="text-xs text-muted-foreground"
                                title="SSH 连接器没有心跳，在详情页可以测试连接"
                              >
                                SSH · ● {onDemand.text}
                              </span>
                            </div>
                            <dl className="mt-2 grid gap-1 text-xs">
                              <div className="flex gap-2">
                                <dt className="shrink-0 text-muted-foreground">服务器用户账号</dt>
                                <dd className="min-w-0 break-all font-mono">
                                  {asset.allowed_users.length
                                    ? asset.allowed_users.join(", ")
                                    : "—"}
                                </dd>
                              </div>
                              <div className="flex gap-2">
                                <dt className="shrink-0 text-muted-foreground">备注</dt>
                                <dd className="min-w-0 break-words text-foreground/90">
                                  {asset.notes || "—"}
                                </dd>
                              </div>
                            </dl>
                            <div className="mt-3 flex justify-end">{retireAction(asset)}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {onlySilent && executor.length === 0 ? null : (
                <section aria-label="执行器">
                  <GroupTitle>
                    执行器
                    <GroupCount count={executor.length} />
                  </GroupTitle>
                  {executor.length === 0 ? (
                    <Notice>没有 agent 类型的执行器。装好 agent 并配对后会自动出现在这里。</Notice>
                  ) : (
                    <MachineTable
                      cols={[
                        "#",
                        "主机名",
                        "健康",
                        "执行状态",
                        "服务器用户账号",
                        "标签",
                        "心跳",
                        "操作",
                      ]}
                      widths={["w-12", "w-auto", "w-24", "w-32", "w-auto", "w-24", "w-32", "w-20"]}
                      rows={executor.map((asset, index) => {
                        const health = statusOf(asset);
                        const beat = heartbeatLabel(asset.health, asset.connection_type);
                        return [
                          <Seq n={index + 1} />,
                          nameCell(asset),
                          <Dot text={health.text} dot={health.cls} />,
                          <Dot text={beat.text} dot={beat.dot} />,
                          usersCell(asset),
                          tagsCell(asset),
                          isOnDemandSsh(asset.health, asset.connection_type) ? (
                            <span className="text-xs text-muted-foreground">
                              无心跳（按需连接）
                            </span>
                          ) : (
                            <HeartbeatBar history={asset.health?.state_history} />
                          ),
                          retireAction(asset),
                        ];
                      })}
                    />
                  )}
                </section>
              )}

              {onlySilent && local.length === 0 ? null : (
                <section aria-label="本机环境">
                  <GroupTitle>
                    本机环境
                    <GroupCount count={local.length} />
                  </GroupTitle>
                  {local.length === 0 ? (
                    <Notice>没有登记本机环境。它由服务在安装时自动登记。</Notice>
                  ) : (
                    <MachineTable
                      cols={[
                        "#",
                        "主机名",
                        "健康",
                        "执行状态",
                        "服务器用户账号",
                        "标签",
                        "备注",
                        "操作",
                      ]}
                      widths={[
                        "w-12",
                        "w-auto",
                        "w-24",
                        "w-32",
                        "w-auto",
                        "w-24",
                        "w-auto",
                        "w-20",
                      ]}
                      rows={local.map((asset, index) => {
                        const health = statusOf(asset);
                        const beat = heartbeatLabel(asset.health, asset.connection_type);
                        return [
                          <Seq n={index + 1} />,
                          <span className="inline-flex flex-wrap items-center gap-2">
                            {nameCell(asset)}
                            {asset.local_enabled === false ? (
                              <span className="text-xs text-muted-foreground">已停用</span>
                            ) : null}
                          </span>,
                          <Dot text={health.text} dot={health.cls} />,
                          <Dot text={beat.text} dot={beat.dot} />,
                          usersCell(asset),
                          tagsCell(asset),
                          <span className="font-sans text-xs">{asset.notes || "—"}</span>,
                          retireAction(asset),
                        ];
                      })}
                    />
                  )}
                </section>
              )}

              {other.length > 0 && (
                <section aria-label="其他连接类型">
                  <GroupTitle>
                    其他
                    <GroupCount count={other.length} />
                  </GroupTitle>
                  <MachineTable
                    cols={["#", "主机名", "连接类型", "健康", "备注", "操作"]}
                    widths={["w-12", "w-auto", "w-28", "w-24", "w-auto", "w-20"]}
                    rows={other.map((asset, index) => {
                      const health = statusOf(asset);
                      return [
                        <Seq n={index + 1} />,
                        nameCell(asset),
                        <span>{connectionTypeLabel(asset.connection_type)}</span>,
                        <Dot text={health.text} dot={health.cls} />,
                        <span className="font-sans text-xs">{asset.notes || "—"}</span>,
                        retireAction(asset),
                      ];
                    })}
                  />
                </section>
              )}

              {!onlySilent && archived.length > 0 && (
                <ArchivedMachines
                  assets={archived}
                  onPurge={setPurging}
                  onChanged={() => void assets.reload()}
                />
              )}

              <p className="text-xs text-muted-foreground">
                资产注册走管理员 API（<code className="font-mono">POST /api/v1/assets</code>
                ）。控制台负责查看、备注、标签与生命周期：归档会隐藏机器但保留全部历史，可恢复；
                彻底删除不可恢复。
              </p>
            </div>
          );
        }}
      </Resource>

      {retiring && (
        <RetireAssetDialog
          asset={retiring}
          onClose={() => setRetiring(null)}
          onDone={() => {
            setRetiring(null);
            void assets.reload();
          }}
        />
      )}
      {purging && (
        <PurgeAssetDialog
          asset={purging}
          onClose={() => setPurging(null)}
          onDone={() => {
            setPurging(null);
            void assets.reload();
          }}
        />
      )}
    </PageFrame>
  );
}

function ArchivedMachines({
  assets,
  onPurge,
  onChanged,
}: {
  assets: Asset[];
  onPurge: (asset: Asset) => void;
  onChanged: () => void;
}) {
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState("");

  const restore = async (asset: Asset) => {
    setRestoring(asset.id);
    setError("");
    try {
      await unretireAsset(asset.id);
      onChanged();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setRestoring(null);
    }
  };

  return (
    <section aria-label="已归档" className="border-t pt-6">
      <GroupTitle>
        已归档
        <GroupCount count={assets.length} />
        <span className="ml-2 text-xs font-normal text-muted-foreground">
          不在列表与派发目标里，历史保留；可恢复或彻底删除
        </span>
      </GroupTitle>
      {error && (
        <p role="alert" className="mb-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <MachineTable
        cols={["#", "主机名", "类型", "服务器用户账号", "归档时间", "操作"]}
        widths={["w-12", "w-auto", "w-24", "w-auto", "w-36", "w-44"]}
        rows={assets.map((asset, index) => [
          <Seq n={index + 1} />,
          <span className="inline-flex flex-wrap items-center gap-2">
            <Link
              to="/machines/$id"
              params={{ id: asset.id }}
              className="font-medium text-primary hover:underline"
            >
              {asset.name || asset.id}
            </Link>
            <span className="rounded border px-1 py-px text-[10px] text-muted-foreground">
              已归档
            </span>
          </span>,
          <span className="font-sans text-xs">{connectionTypeLabel(asset.connection_type)}</span>,
          <span className="text-xs">
            {asset.allowed_users.length ? asset.allowed_users.join(", ") : "—"}
          </span>,
          <span className="text-xs text-muted-foreground">
            {asset.retired_at ? formatTime(asset.retired_at) : "—"}
          </span>,
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={restoring === asset.id}
              onClick={() => void restore(asset)}
              aria-label={`恢复机器 ${asset.name || asset.id}`}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border px-2 text-xs hover:bg-accent disabled:opacity-50"
            >
              <RotateCcw className="size-3.5" aria-hidden />
              {restoring === asset.id ? "恢复中…" : "恢复"}
            </button>
            <button
              type="button"
              onClick={() => onPurge(asset)}
              aria-label={`彻底删除机器 ${asset.name || asset.id}`}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-destructive/40 px-2 text-xs text-destructive hover:bg-destructive/10"
            >
              <Trash2 className="size-3.5" aria-hidden />
              彻底删除
            </button>
          </span>,
        ])}
      />
    </section>
  );
}
