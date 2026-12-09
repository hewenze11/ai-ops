import { Link, createFileRoute } from "@tanstack/react-router";
import { DataTable, PageFrame } from "@/components/ConsoleShell";
import { Notice, Resource } from "@/components/Resource";
import { useService } from "@/lib/use-service";
import { isOnDemandSsh, readAssets, relativeTime, type Asset, type Health } from "@/lib/service";

// SSH connectors are dialled on demand and never heartbeat, so the service's
// `online: false` / `health_state: "unknown"` for them mean "not applicable",
// not "down". Saying 离线 there would contradict a host that just answered.
const onDemand = { text: "按需连接", dot: "text-muted-foreground", cls: "text-muted-foreground" } as const;

export function heartbeatLabel(health: Health | null, connectionType?: string): { text: string; dot: string } {
  if (isOnDemandSsh(health, connectionType)) return { text: onDemand.text, dot: onDemand.dot };
  if (!health || !health.online) return { text: "失联", dot: "text-destructive" };
  if (health.execution_state === "busy") return { text: "工作", dot: "text-primary" };
  if (health.execution_state === "waiting") return { text: "等待", dot: "text-warning" };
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
      <span className="whitespace-nowrap text-xs text-muted-foreground">{newest ? relativeTime(newest) : "—"}</span>
    </div>
  );
}

export const Route = createFileRoute('/machines/')({
  head: () => ({ meta: [
    { title: '机器 · OPS·AI' },
    { name: 'description', content: '受管机器列表 · 执行器与连接器 · 实时心跳' },
    { property: 'og:title', content: '机器 · OPS·AI' },
    { property: 'og:description', content: '受管机器列表 · 执行器与连接器 · 实时心跳' },
    { property: 'og:type', content: 'website' },
    { name: 'twitter:card', content: 'summary' },
  ] }),
  component: AssetsPage,
});

export function AssetsPage() {
  const assets = useService<Asset[]>(readAssets, [], { pollMs: 10000 });

  return (
    <PageFrame
      title="机器"
      desc="执行器与连接器 · 实时心跳"
      action={<span className="text-xs text-muted-foreground">心跳间隔 5 秒 · 每 10 秒刷新</span>}
    >
      <Resource
        value={assets}
        empty={(rows) => rows.length === 0}
        emptyText="还没有注册任何资产。资产注册目前走管理员 API。"
      >
        {(rows) => {
          const live = rows.filter((asset) => !asset.retired_at);
          const executor = live.filter((asset) => asset.connection_type === "agent");
          const connector = live.filter((asset) => asset.connection_type === "ssh");
          // The host the service itself runs on (connector_local). Shown first:
          // it is the one machine every install has.
          const host = live.filter((asset) => asset.connection_type === "local");
          const other = live.filter((asset) => !["agent", "ssh", "local"].includes(asset.connection_type));
          return (
            <div className="space-y-8">
              {host.length > 0 && (
                <section aria-label="主服务宿主机">
                  <h2 className="mb-4 font-medium">主服务宿主机 · {host.length}</h2>
                  <DataTable
                    cols={["主机名", "连接类型", "健康", "执行状态", "允许账号", "标签", "备注"]}
                    rows={host.map((asset) => {
                      const health = healthLabel(asset.health, asset.connection_type);
                      const beat = heartbeatLabel(asset.health, asset.connection_type);
                      return [
                        <Link to="/machines/$id" params={{ id: asset.id }} className="text-primary hover:underline">
                          {asset.name || asset.id}
                        </Link>,
                        <span>本机{asset.local_enabled === false ? " · 已停用" : ""}</span>,
                        <span className={health.cls}>● {health.text}</span>,
                        <span className={beat.dot}>● {beat.text}</span>,
                        <span className="text-xs">{asset.allowed_users.length ? asset.allowed_users.join(", ") : "—"}</span>,
                        <span className="text-xs">{asset.tags.length ? asset.tags.join(" / ") : "—"}</span>,
                        <span className="font-sans text-xs">{asset.notes || "—"}</span>,
                      ];
                    })}
                  />
                </section>
              )}

              <section aria-label="执行器">
                <h2 className="mb-4 font-medium">执行器 · {executor.length}</h2>
                {executor.length === 0 ? (
                  <Notice>没有 agent 类型的执行器。装好 agent 并配对后会自动出现在这里。</Notice>
                ) : (
                  <DataTable
                    cols={["主机名", "连接类型", "健康", "执行状态", "允许账号", "标签", "心跳"]}
                    rows={executor.map((asset) => {
                      const health = healthLabel(asset.health, asset.connection_type);
                      const beat = heartbeatLabel(asset.health, asset.connection_type);
                      return [
                        <Link to="/machines/$id" params={{ id: asset.id }} className="text-primary hover:underline">
                          {asset.name || asset.id}
                        </Link>,
                        <span>{asset.connection_type}</span>,
                        <span className={health.cls}>● {health.text}</span>,
                        <span className={beat.dot}>● {beat.text}</span>,
                        <span className="text-xs">{asset.allowed_users.length ? asset.allowed_users.join(", ") : "—"}</span>,
                        <span className="text-xs">{asset.tags.length ? asset.tags.join(" / ") : "—"}</span>,
                        isOnDemandSsh(asset.health, asset.connection_type)
                          ? <span className="text-xs text-muted-foreground">无心跳（按需连接）</span>
                          : <HeartbeatBar history={asset.health?.state_history} />,
                      ];
                    })}
                  />
                )}
              </section>

              <section aria-label="连接器" className="border-t pt-6">
                <h2 className="mb-4 font-medium">连接器 · {connector.length}</h2>
                {connector.length === 0 ? (
                  <Notice>没有 SSH 连接器。SSH 资产的连接配置在资产详情里设置。</Notice>
                ) : (
                  <div className="grid gap-3 xl:grid-cols-2">
                    {connector.map((asset) => (
                      <Link key={asset.id} to="/machines/$id" params={{ id: asset.id }} className="min-w-0 rounded-md border bg-card p-4 hover:border-primary">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium">{asset.name || asset.id}</span>
                          <span className="text-xs text-muted-foreground" title="SSH 连接器没有心跳，在详情页可以测试连接">SSH · ● {onDemand.text}</span>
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

              {other.length > 0 && (
                <section aria-label="其他连接类型" className="border-t pt-6">
                  <h2 className="mb-4 font-medium">其他 · {other.length}</h2>
                  <DataTable
                    cols={["主机名", "连接类型", "健康", "备注"]}
                    rows={other.map((asset) => {
                      const health = healthLabel(asset.health, asset.connection_type);
                      return [
                        <Link to="/machines/$id" params={{ id: asset.id }} className="text-primary hover:underline">{asset.name || asset.id}</Link>,
                        <span>{asset.connection_type}</span>,
                        <span className={health.cls}>● {health.text}</span>,
                        <span className="font-sans text-xs">{asset.notes || "—"}</span>,
                      ];
                    })}
                  />
                </section>
              )}

              <p className="text-xs text-muted-foreground">
                资产注册走管理员 API（<code className="font-mono">POST /api/v1/assets</code>）。控制台负责查看、备注、标签与生命周期。
              </p>
            </div>
          );
        }}
      </Resource>
    </PageFrame>
  );
}

