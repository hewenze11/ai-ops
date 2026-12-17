import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { Archive, Trash2 } from "lucide-react";
import { PageFrame, field } from "@/components/ConsoleShell";
import { BlackBox } from "@/components/BlackBox";
import { OfflineRecord } from "@/components/OfflineRecord";
import { PurgeAssetDialog, RetireAssetDialog } from "@/components/AssetDialogs";
import { formatSilence } from "@/lib/offline";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/Resource";
import { useNow, useService } from "@/lib/use-service";
import { api } from "@/lib/api";
import {
  checkAssetSsh,
  connectionTypeLabel,
  credentialKindLabels,
  credentialRouteId,
  errorText,
  executionText,
  formatTime,
  healthText,
  isOnDemandSsh,
  neverReportedHeartbeat,
  readAsset,
  readAssetConnection,
  readAssetCredentials,
  readAssetLifecycle,
  relativeTime,
  unretireAsset,
  type Asset,
} from "@/lib/service";

export const Route = createFileRoute("/machines/$id")({
  head: ({ params }) => ({
    meta: [
      { title: `机器 ${params.id} · OPS·AI` },
      { name: "description", content: "机器详情 · 连接配置、备注、标签与心跳" },
      { property: "og:title", content: `机器 ${params.id} · OPS·AI` },
      { property: "og:description", content: "机器详情 · 连接配置、备注、标签与心跳" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: MachinePage,
});

function MachinePage() {
  const { id } = Route.useParams();
  const asset = useService(() => readAsset(id), [id], { pollMs: 10000 });
  const [purged, setPurged] = useState(false);
  if (purged) {
    return (
      <PageFrame title="机器已彻底删除" desc={`资产 ${id} 及其关联数据已从服务中永久删除。`}>
        <Link to="/machines" className="text-primary hover:underline">
          返回机器
        </Link>
      </PageFrame>
    );
  }
  if (asset.status === "error") {
    return (
      <PageFrame title="机器不存在" desc={asset.message}>
        <Link to="/machines" className="text-primary hover:underline">
          返回机器
        </Link>
      </PageFrame>
    );
  }
  if (asset.status !== "ready") {
    return (
      <PageFrame title="机器" desc="读取中…">
        <Notice>正在读取资产信息…</Notice>
      </PageFrame>
    );
  }

  const data = asset.data;
  // SSH connectors are dialled on demand: they have no heartbeat, so the
  // heartbeat fields carry no information and the truthful signal is a check
  // the operator asks for here. The offline record is hidden for them on the
  // same grounds: "no record" would read as "never went silent".
  const onDemand = isOnDemandSsh(data.health, data.connection_type);
  return (
    <PageFrame
      title={data.name || data.id}
      desc={`${data.retired_at ? "已归档 · " : ""}资产 ID · ${data.id}`}
      action={
        <Link to="/machines" className="text-sm text-primary hover:underline">
          返回机器
        </Link>
      }
    >
      <div className="grid gap-5 xl:grid-cols-2">
        <section className="rounded-md border bg-card p-4">
          <h2 className="mb-3 font-medium">状态</h2>
          <dl className="grid gap-2 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">连接类型</dt>
              <dd>
                {connectionTypeLabel(data.connection_type)}
                <span className="ml-1.5 font-mono text-xs text-muted-foreground">
                  {data.connection_type}
                </span>
              </dd>
            </div>
            {onDemand ? (
              <>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">连接方式</dt>
                  <dd className="text-muted-foreground">按需连接（不保持会话，无心跳）</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">在线</dt>
                  <dd className="text-muted-foreground">—</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">健康</dt>
                  <dd className="text-muted-foreground">按需连接</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">执行状态</dt>
                  <dd className="text-muted-foreground">—</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">最近心跳</dt>
                  <dd className="text-muted-foreground">无（按需连接）</dd>
                </div>
              </>
            ) : (
              <>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">在线</dt>
                  <dd className={data.health?.online ? "text-success" : "text-destructive"}>
                    {data.health?.online ? "在线" : "离线"}
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">健康</dt>
                  <dd
                    className={
                      neverReportedHeartbeat(data.health) || data.health?.online === false
                        ? "text-destructive"
                        : undefined
                    }
                  >
                    {healthText(data.health, data.connection_type)}
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">执行状态</dt>
                  <dd>{executionText(data.health)}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">最近心跳</dt>
                  <dd>{relativeTime(data.health?.state_history?.at(-1)?.at ?? null)}</dd>
                </div>
                {/* 静默时长由服务端计时：本机时钟偏几分钟时，自己相减会与上面的「离线」矛盾。 */}
                {data.health?.online === false && typeof data.health.silent_for === "number" && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted-foreground">已静默</dt>
                    <dd className="text-destructive">{formatSilence(data.health.silent_for)}</dd>
                  </div>
                )}
              </>
            )}
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">服务器用户账号</dt>
              <dd className="font-mono text-xs">{data.allowed_users.join(", ") || "—"}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">标签</dt>
              <dd className="text-xs">{data.tags.join(" / ") || "—"}</dd>
            </div>
          </dl>
          {onDemand && <SshCheck key={data.id} assetId={data.id} />}
        </section>

        {/* 紧挨着健康/心跳：先看「现在」，再看「过去」。 */}
        {onDemand ? null : (
          <OfflineRecord
            assetId={data.id}
            health={data.health}
            current={data.offline_events ?? []}
          />
        )}

        <AssetEditor
          assetId={data.id}
          notes={data.notes}
          tags={data.tags}
          onSaved={() => void asset.reload()}
        />
        <ConnectionPanel assetId={data.id} />
        <LoginCredentials assetId={data.id} />
        {data.connection_type === "agent" ? <BlackBox assetId={data.id} /> : null}
        <AssetLifecyclePanel
          asset={data}
          onChanged={() => void asset.reload()}
          onPurged={() => setPurged(true)}
        />
      </div>
    </PageFrame>
  );
}

/**
 * Lifecycle card: archive (hide, keep history, undoable) vs. purge (permanent).
 * The list page opens the same dialogs, so both entry points behave alike.
 */
function AssetLifecyclePanel({
  asset,
  onChanged,
  onPurged,
}: {
  asset: Asset;
  onChanged: () => void;
  onPurged: () => void;
}) {
  const lifecycle = useService(() => readAssetLifecycle(asset.id), [asset.id]);
  const [dialog, setDialog] = useState<"retire" | "purge" | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const retired = asset.retired_at !== null;
  const info = lifecycle.status === "ready" ? lifecycle.data.retire : null;

  const restore = async () => {
    setRestoring(true);
    setError("");
    setNotice("");
    try {
      await unretireAsset(asset.id);
      setNotice("已恢复：这台机器重新出现在机器列表里");
      onChanged();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setRestoring(false);
    }
  };

  return (
    <section className="rounded-md border bg-card p-4 xl:col-span-2" aria-label="机器生命周期">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="mb-1.5 font-medium">生命周期</h2>
          <p className="text-sm">
            {retired ? (
              <span className="text-warning">● 已归档</span>
            ) : (
              <span className="text-success">● 在用</span>
            )}
            {retired && asset.retired_at ? (
              <span className="ml-2 text-xs text-muted-foreground">
                归档于 {formatTime(asset.retired_at)}
              </span>
            ) : null}
            {retired && info?.retire_note ? (
              <span className="ml-2 text-xs text-muted-foreground">· 说明：{info.retire_note}</span>
            ) : null}
          </p>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">
            {retired
              ? "已归档的机器会从机器列表、日志筛选与新建执行的目标里隐藏；历史记录全部保留，可以恢复，也可以彻底删除。"
              : "归档会从列表隐藏这台机器，但保留全部执行、日志与审计历史，之后可以恢复；彻底删除会永久移除它和关联数据，不可恢复。"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {retired ? (
            <>
              <Button size="sm" variant="outline" disabled={restoring} onClick={() => void restore()}>
                {restoring ? "恢复中…" : "恢复机器"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setDialog("purge")}
              >
                <Trash2 />
                彻底删除…
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => setDialog("retire")}
            >
              <Archive />
              归档机器…
            </Button>
          )}
        </div>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-2 text-xs text-success">
          {notice}
        </p>
      )}
      {dialog === "retire" && (
        <RetireAssetDialog
          asset={asset}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            setNotice("已归档：机器已从列表隐藏，历史记录保留");
            onChanged();
          }}
        />
      )}
      {dialog === "purge" && (
        <PurgeAssetDialog
          asset={asset}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            onPurged();
          }}
        />
      )}
    </section>
  );
}

type SshCheckState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "done"; reachable: boolean; at: number }
  | { status: "error"; message: string; at: number };

/**
 * One-shot reachability check for an on-demand SSH connector. The result is a
 * snapshot of the moment the operator pressed the button, and is labelled as
 * such — it is not a live status and must not be read as one.
 */
function SshCheck({ assetId }: { assetId: string }) {
  const [state, setState] = useState<SshCheckState>({ status: "idle" });
  useNow(5000); // keeps “N 秒前” moving while the result is on screen

  const run = async () => {
    setState({ status: "checking" });
    try {
      const result = await checkAssetSsh(assetId);
      setState({ status: "done", reachable: Boolean(result?.reachable), at: Date.now() / 1000 });
    } catch (problem) {
      // 409 and network failures: the service's own `detail` text, verbatim.
      setState({ status: "error", message: errorText(problem), at: Date.now() / 1000 });
    }
  };

  return (
    <div className="mt-4 border-t pt-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 text-sm" aria-live="polite">
          {state.status === "idle" && (
            <span className="text-muted-foreground">
              尚未检查。SSH 连接器没有心跳，可达性需要手动测试。
            </span>
          )}
          {state.status === "checking" && <span className="text-muted-foreground">正在连接…</span>}
          {state.status === "done" && (
            <span role="status">
              <span className={state.reachable ? "text-success" : "text-destructive"}>
                ● {state.reachable ? "可达" : "不可达"}
              </span>
              <span className="ml-2 text-xs text-muted-foreground">
                刚刚检查的结果 · {relativeTime(state.at)}
              </span>
            </span>
          )}
          {state.status === "error" && (
            <span role="alert">
              <span className="text-destructive">检查失败：{state.message}</span>
              <span className="ml-2 text-xs text-muted-foreground">{relativeTime(state.at)}</span>
            </span>
          )}
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={state.status === "checking"}
          onClick={() => void run()}
        >
          {state.status === "checking" ? "测试中…" : "测试连接"}
        </Button>
      </div>
    </div>
  );
}

function AssetEditor({
  assetId,
  notes,
  tags,
  onSaved,
}: {
  assetId: string;
  notes: string;
  tags: string[];
  onSaved: () => void;
}) {
  const [noteText, setNoteText] = useState(notes);
  const [tagText, setTagText] = useState(tags.join(", "));
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const saveNotes = async () => {
    setError("");
    setNotice("");
    try {
      await api.put(`/api/v1/assets/${encodeURIComponent(assetId)}/notes`, { notes: noteText });
      setNotice("备注已保存");
      onSaved();
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  const saveTags = async () => {
    setError("");
    setNotice("");
    try {
      await api.put(`/api/v1/assets/${encodeURIComponent(assetId)}/tags`, {
        tags: tagText
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean),
      });
      setNotice("标签已保存");
      onSaved();
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  return (
    <section className="rounded-md border bg-card p-4">
      <h2 className="mb-3 font-medium">备注与标签</h2>
      {error && (
        <p role="alert" className="mb-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-2 text-sm text-success">
          {notice}
        </p>
      )}
      <label className="grid gap-1 text-sm">
        备注
        <textarea
          rows={3}
          className={field}
          value={noteText}
          onChange={(event) => setNoteText(event.target.value)}
        />
      </label>
      <div className="mt-2 flex justify-end">
        <Button size="sm" onClick={() => void saveNotes()}>
          保存备注
        </Button>
      </div>

      <label className="mt-4 grid gap-1 text-sm">
        标签（逗号分隔）
        <input
          className={field}
          value={tagText}
          onChange={(event) => setTagText(event.target.value)}
        />
      </label>
      <div className="mt-2 flex justify-end">
        <Button size="sm" variant="outline" onClick={() => void saveTags()}>
          保存标签
        </Button>
      </div>

      <p className="mt-4 text-xs text-muted-foreground">
        连接配置（SSH 主机、端口、认证方式）走资产连接接口；控制台不保存明文凭据。
      </p>
    </section>
  );
}

/** Connection metadata as the service reports it; the secret path is never returned. */
function ConnectionPanel({ assetId }: { assetId: string }) {
  const connection = useService(() => readAssetConnection(assetId), [assetId]);
  return (
    <section className="rounded-md border bg-card p-4">
      <h2 className="mb-3 font-medium">连接</h2>
      {connection.status === "ready" ? (
        <dl className="grid gap-2 text-sm">
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">类型</dt>
            <dd className="font-mono">
              {connectionTypeLabel(connection.data.connection_type)}
              {connection.data.connection_type === "local" ? (
                <span className="ml-1.5 font-sans text-xs text-muted-foreground">
                  控制台服务自己运行的环境
                </span>
              ) : null}
            </dd>
          </div>
          {connection.data.ssh_host && (
            <>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">登录</dt>
                <dd className="break-all font-mono text-xs">
                  {connection.data.ssh_user}@{connection.data.ssh_host}:{connection.data.ssh_port}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">认证方式</dt>
                <dd className="font-mono text-xs">{connection.data.ssh_auth_kind ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">主机指纹</dt>
                <dd className="text-xs">
                  {connection.data.ssh_host_key_pinned ? "已固定" : "未固定"}
                </dd>
              </div>
            </>
          )}
        </dl>
      ) : connection.status === "error" ? (
        <p className="text-sm text-destructive">{connection.message}</p>
      ) : (
        <p className="text-sm text-muted-foreground">读取中…</p>
      )}
    </section>
  );
}

/** This machine's credential handles, login credential first. Values never shown. */
function LoginCredentials({ assetId }: { assetId: string }) {
  const list = useService(() => readAssetCredentials(assetId), [assetId]);
  return (
    <section className="rounded-md border bg-card p-4">
      <h2 className="mb-3 font-medium">登录凭证</h2>
      {list.status === "ready" ? (
        list.data.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">服务端没有登记这台机器的凭证句柄。</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {[...list.data.items]
              .sort((a, b) => Number(b.kind === "connector") - Number(a.kind === "connector"))
              .map((item) => (
                <li key={item.id} className="rounded border bg-background px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Link
                      to="/credentials/$id"
                      params={{ id: credentialRouteId(item) }}
                      className="text-primary hover:underline"
                    >
                      {item.name || item.id}
                    </Link>
                    <span className="text-xs text-muted-foreground">
                      {credentialKindLabels[item.kind] ?? item.kind}
                    </span>
                  </div>
                  <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
                    {item.source || item.id}
                  </p>
                </li>
              ))}
          </ul>
        )
      ) : list.status === "error" ? (
        <p className="text-sm text-destructive">{list.message}</p>
      ) : (
        <p className="text-sm text-muted-foreground">读取中…</p>
      )}
    </section>
  );
}
