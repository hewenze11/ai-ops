import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  ListTree,
  Pause,
  Radio,
  ScrollText,
  Search,
  TerminalSquare,
  type LucideIcon,
} from "lucide-react";
import { PageFrame } from "@/components/ConsoleShell";
import { Button } from "@/components/ui/button";
import { LogTimeRange } from "@/components/LogTimeRange";
import { RunsPanel } from "@/components/RunsPanel";
import { useService } from "@/lib/use-service";
import { bound, colors, inRange, levelOf, mergeNewest, stamp, type Level } from "@/lib/log-view";
import {
  errorText,
  LOG_KINDS,
  logKindLabels,
  readAllAssets,
  readHeartbeatLogs,
  readLogGroupEvents,
  readLogGroups,
  readLogs,
  readRoles,
  type Asset,
  type GroupEvent,
  type HeartbeatItem,
  type LogGroup,
  type LogItem,
  type Role,
} from "@/lib/service";

export const Route = createFileRoute("/logs")({
  head: () => ({
    meta: [
      { title: "日志 · OPS·AI" },
      {
        name: "description",
        content: "日志流、会话分组、执行记录与机器心跳审计，按类别、角色、机器、级别与时间筛选",
      },
      { property: "og:title", content: "日志 · OPS·AI" },
      {
        property: "og:description",
        content: "日志流、会话分组、执行记录与机器心跳审计，按类别、角色、机器、级别与时间筛选",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: LogsPage,
});

const LIVE_MS = 5000;

type View = "stream" | "group" | "runs";

const VIEWS: { id: View; label: string; hint: string; icon: LucideIcon }[] = [
  { id: "stream", label: "日志流", hint: "按时间排列的原始日志", icon: ScrollText },
  { id: "group", label: "按会话分组", hint: "一次对话 / 一个任务为一组", icon: ListTree },
  {
    id: "runs",
    label: "执行记录",
    hint: "机器上的真实变更，展开看完整执行步骤",
    icon: TerminalSquare,
  },
];

/** Compact control height shared by every filter in the logs toolbars. */
const ctl =
  "h-8 max-w-full rounded-md border bg-background px-2 text-xs outline-none focus:shadow-glow";

/** One horizontal toolbar: filters sit side by side and wrap naturally on narrow screens. */
function Toolbar({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div
      role="search"
      aria-label={label}
      className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border bg-card/70 px-2.5 py-2"
    >
      {children}
    </div>
  );
}

function SearchBox({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex h-8 min-w-[11rem] flex-1 items-center gap-1.5 rounded-md border bg-background px-2.5 focus-within:shadow-glow">
      <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <input
        aria-label={label}
        className="w-full bg-transparent text-xs outline-none"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

export function LogsPage() {
  const roles = useService<Role[]>(readRoles);
  const assets = useService<Asset[]>(readAllAssets);
  const roleRows = roles.status === "ready" ? roles.data : [];
  const assetRows = assets.status === "ready" ? assets.data : [];
  const roleName = (id: string | null) =>
    id ? (roleRows.find((r) => r.id === id)?.name ?? id) : "";
  const assetName = (id: string | null) =>
    id ? assetRows.find((a) => a.id === id)?.name || id : "";

  const [view, setView] = useState<View>("stream");

  return (
    <PageFrame
      title="日志"
      desc="日志流、按会话分组、执行记录与机器心跳都在这里：执行本身就是一份可存档、可展开的执行步骤日志"
    >
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div
          role="tablist"
          aria-label="日志视图"
          className="inline-flex rounded-lg border bg-card p-1"
        >
          {VIEWS.map((item) => {
            const selected = view === item.id;
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={selected}
                title={item.hint}
                onClick={() => setView(item.id)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                  selected
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
              >
                <Icon className="size-4" aria-hidden />
                {item.label}
              </button>
            );
          })}
        </div>
        <span className="text-xs text-muted-foreground">
          {VIEWS.find((item) => item.id === view)?.hint}
        </span>
      </div>

      {view === "stream" ? (
        <LogStream roles={roleRows} assets={assetRows} roleName={roleName} assetName={assetName} />
      ) : view === "group" ? (
        <LogGroups roles={roleRows} roleName={roleName} />
      ) : (
        <RunsPanel />
      )}
      <HeartbeatLogs assets={assetRows} />
    </PageFrame>
  );
}

function LogStream({
  roles,
  assets,
  roleName,
  assetName,
}: {
  roles: Role[];
  assets: Asset[];
  roleName: (id: string | null) => string;
  assetName: (id: string | null) => string;
}) {
  const [kind, setKind] = useState("");
  const [role, setRole] = useState("");
  const [asset, setAsset] = useState("");
  const [level, setLevel] = useState<"" | Level>("");
  const [q, setQ] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [live, setLive] = useState(false);
  const [rows, setRows] = useState<LogItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const generation = useRef(0);

  const filters = useMemo(() => ({ kind, role_id: role, asset_id: asset }), [kind, role, asset]);

  const loadFirst = useCallback(async () => {
    const mine = ++generation.current;
    setLoading(true);
    setError("");
    try {
      const page = await readLogs(filters);
      if (mine !== generation.current) return;
      setRows(page.items);
      setCursor(page.next_before);
    } catch (problem) {
      if (mine === generation.current) setError(errorText(problem));
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  // Live output: re-read the newest page and prepend what is new. Server-side
  // filters stay applied, so live output respects kind / role / machine.
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(async () => {
      try {
        const page = await readLogs(filters);
        setRows((current) => mergeNewest(page.items, current));
      } catch (problem) {
        setError(errorText(problem));
      }
    }, LIVE_MS);
    return () => window.clearInterval(timer);
  }, [live, filters]);

  const loadOlder = async () => {
    if (!cursor) return;
    setLoading(true);
    try {
      const page = await readLogs({ ...filters, before: cursor });
      setRows((current) => [
        ...current,
        ...page.items.filter((row) => !current.some((c) => c.id === row.id)),
      ]);
      setCursor(page.next_before);
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setLoading(false);
    }
  };

  const shown = rows.filter((row) => {
    if (level && levelOf(row) !== level) return false;
    if (!inRange(row.timestamp, from, to)) return false;
    if (!q.trim()) return true;
    const needle = q.trim().toLowerCase();
    return [
      row.event,
      row.summary,
      row.entity_id ?? "",
      row.role_id ?? "",
      row.asset_id ?? "",
      roleName(row.role_id),
      assetName(row.asset_id),
      JSON.stringify(row.details),
    ].some((text) => text.toLowerCase().includes(needle));
  });

  const oldest = rows.length ? rows[rows.length - 1]!.timestamp : null;
  const lo = bound(from, false);
  const needOlder = Boolean(cursor) && lo !== null && oldest !== null && oldest > lo;

  const reset = () => {
    setQ("");
    setKind("");
    setRole("");
    setAsset("");
    setLevel("");
    setFrom("");
    setTo("");
  };

  return (
    <section aria-label="日志流">
      <Toolbar label="筛选日志">
        <SearchBox
          label="搜索日志"
          placeholder="搜索事件、对象、主机、关键字…"
          value={q}
          onChange={setQ}
        />
        <select
          aria-label="按类别"
          className={ctl}
          value={kind}
          onChange={(e) => setKind(e.target.value)}
        >
          <option value="">全部类别</option>
          {LOG_KINDS.map((k) => (
            <option key={k} value={k}>
              {logKindLabels[k]}
            </option>
          ))}
        </select>
        <select
          aria-label="按角色"
          className={ctl}
          value={role}
          onChange={(e) => setRole(e.target.value)}
        >
          <option value="">全部角色</option>
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        <select
          aria-label="按机器"
          className={ctl}
          value={asset}
          onChange={(e) => setAsset(e.target.value)}
        >
          <option value="">全部机器</option>
          {assets.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name || a.id}
              {a.retired_at ? "（已归档）" : ""}
            </option>
          ))}
        </select>
        <select
          aria-label="按级别"
          className={ctl}
          value={level}
          onChange={(e) => setLevel(e.target.value as "" | Level)}
          title="级别按事件名推断：failed/rejected 等为 ERROR"
        >
          <option value="">全部级别</option>
          {(["INFO", "WARN", "ERROR"] as const).map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
        <LogTimeRange label="常规日志" from={from} to={to} onFrom={setFrom} onTo={setTo} />
        <Button
          size="sm"
          variant={live ? "default" : "outline"}
          aria-pressed={live}
          onClick={() => {
            setLive(!live);
            if (!live) {
              setFrom("");
              setTo("");
              void loadFirst();
            }
          }}
        >
          {live ? <Pause /> : <Radio />}
          {live ? "暂停输出" : "实时输出"}
        </Button>
        <Button size="sm" variant="ghost" onClick={reset}>
          重置
        </Button>
      </Toolbar>
      {kind === "" && (
        <p className="mb-2 text-[11px] text-muted-foreground">
          「全部类别」不含心跳；心跳在下方「机器心跳日志集」或选择类别「心跳」查看。
        </p>
      )}
      {live && (
        <p role="status" className="mb-2 text-xs text-success">
          ● 实时输出中 · 每 {LIVE_MS / 1000} 秒拉取最新
        </p>
      )}
      {error && (
        <p role="alert" className="mb-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="max-h-[28rem] overflow-auto rounded-md border bg-background p-4 font-mono text-xs leading-7">
        {shown.map((row) => {
          const { date, time } = stamp(row.timestamp);
          const lv = levelOf(row);
          const expanded = open === row.id;
          return (
            <div key={row.id} className="break-words">
              <button
                type="button"
                className="w-full cursor-pointer text-left hover:bg-accent/40"
                aria-expanded={expanded}
                onClick={() => setOpen(expanded ? null : row.id)}
              >
                <span className="text-muted-foreground">
                  {date} {time}
                </span>{" "}
                <span className={colors[lv]}>{lv}</span>{" "}
                <span className="text-muted-foreground">
                  [{logKindLabels[row.kind] ?? row.kind}]
                </span>{" "}
                {row.role_id && <span className="text-primary">[{roleName(row.role_id)}]</span>}{" "}
                {row.asset_id && <span className="text-primary">@{assetName(row.asset_id)}</span>}{" "}
                <span>{row.event}</span>
                {row.summary && row.summary !== row.event && (
                  <span className="text-muted-foreground"> · {row.summary}</span>
                )}
              </button>
              {expanded && (
                <pre className="mb-2 mt-1 overflow-auto whitespace-pre-wrap break-all rounded border bg-muted/30 p-2 text-[11px] leading-5 text-muted-foreground">
                  {JSON.stringify(
                    {
                      id: row.id,
                      entity_id: row.entity_id,
                      role_id: row.role_id,
                      asset_id: row.asset_id,
                      details: row.details,
                    },
                    null,
                    2,
                  )}
                </pre>
              )}
            </div>
          );
        })}
        {!shown.length && (
          <p className="text-muted-foreground">{loading ? "读取中…" : "没有匹配的日志"}</p>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        <span>
          显示 {shown.length} 条 · 已加载 {rows.length} 条
          {oldest !== null ? ` · 最早 ${stamp(oldest).date} ${stamp(oldest).time}` : ""}
        </span>
        {cursor && (
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void loadOlder()}>
            {loading ? "读取中…" : "加载更早"}
          </Button>
        )}
        {needOlder && (
          <span className="text-warning">时间范围早于已加载的记录，继续「加载更早」可补齐</span>
        )}
      </div>
    </section>
  );
}

function LogGroups({
  roles,
  roleName,
}: {
  roles: Role[];
  roleName: (id: string | null) => string;
}) {
  const [role, setRole] = useState("");
  const [day, setDay] = useState("");
  const [rows, setRows] = useState<LogGroup[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [events, setEvents] = useState<Record<string, GroupEvent[]>>({});
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setLoading(true);
    setError("");
    try {
      const page = await readLogGroups({ role_id: role, day });
      if (mine !== generation.current) return;
      setRows(page.items);
      setCursor(page.next_before);
      setOpen(null);
    } catch (problem) {
      if (mine === generation.current) setError(errorText(problem));
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [role, day]);
  useEffect(() => {
    void load();
  }, [load]);

  const more = async () => {
    if (!cursor) return;
    setLoading(true);
    try {
      const page = await readLogGroups({ role_id: role, day, before: cursor });
      setRows((current) => [...current, ...page.items]);
      setCursor(page.next_before);
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setLoading(false);
    }
  };

  const toggle = async (group: LogGroup) => {
    if (open === group.id) return setOpen(null);
    setOpen(group.id);
    if (events[group.id]) return;
    try {
      const page = await readLogGroupEvents(group.id);
      setEvents((current) => ({ ...current, [group.id]: page.items }));
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  return (
    <section aria-label="按会话分组">
      <Toolbar label="筛选分组">
        <select
          aria-label="分组按角色"
          className={ctl}
          value={role}
          onChange={(e) => setRole(e.target.value)}
        >
          <option value="">全部角色</option>
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        <label className="flex h-8 items-center gap-1.5 rounded-md border bg-background px-2 text-xs text-muted-foreground focus-within:shadow-glow">
          <CalendarClock className="size-3.5 shrink-0" aria-hidden />
          日期
          <input
            aria-label="分组日期"
            type="date"
            className="h-full bg-transparent text-xs text-foreground outline-none"
            value={day}
            onChange={(e) => setDay(e.target.value)}
          />
        </label>
        <Button size="sm" variant="outline" onClick={() => void load()}>
          刷新
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setRole("");
            setDay("");
          }}
        >
          重置
        </Button>
        <span className="ml-auto text-[11px] text-muted-foreground">
          一次对话 / 一个任务为一组，平台事件按日聚合 · 北京时间
        </span>
      </Toolbar>
      {error && (
        <p role="alert" className="mb-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="space-y-2">
        {rows.map((group) => {
          const expanded = open === group.id;
          const start = stamp(group.started_at);
          return (
            <div key={group.id} className="rounded-md border bg-card">
              <button
                type="button"
                onClick={() => void toggle(group)}
                aria-expanded={expanded}
                className="flex w-full cursor-pointer flex-wrap items-center gap-3 px-4 py-3 text-left"
              >
                {expanded ? (
                  <ChevronDown className="size-4 shrink-0" />
                ) : (
                  <ChevronRight className="size-4 shrink-0" />
                )}
                <span className="min-w-0 flex-1 truncate text-sm">{group.summary}</span>
                {group.role_id && (
                  <span className="text-xs text-primary">{roleName(group.role_id)}</span>
                )}
                {group.state && (
                  <span className="font-mono text-[11px] text-muted-foreground">{group.state}</span>
                )}
                <span className="font-mono text-[11px] text-muted-foreground">
                  {group.event_count} 条
                </span>
                {group.error_events > 0 && (
                  <span className="font-mono text-[11px] text-destructive">
                    {group.error_events} 异常
                  </span>
                )}
                <span className="font-mono text-[11px] text-muted-foreground">
                  {start.date} {start.time}
                </span>
              </button>
              {expanded && (
                <div className="border-t bg-background px-4 py-3 font-mono text-xs leading-7">
                  {!events[group.id] && <p className="text-muted-foreground">读取中…</p>}
                  {events[group.id]?.map((event) => {
                    const at = stamp(event.created_at);
                    const lv = levelOf({ kind: "audit", event: event.event });
                    return (
                      <div key={event.seq} className="break-words">
                        <span className="text-muted-foreground">{at.time}</span>{" "}
                        <span className={colors[lv]}>{lv}</span>{" "}
                        <span className="text-primary">[{event.actor}]</span> {event.event}
                        <span className="text-muted-foreground"> {event.entity_id}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {!rows.length && (
          <p className="text-sm text-muted-foreground">{loading ? "读取中…" : "没有分组记录"}</p>
        )}
      </div>
      {cursor && (
        <div className="mt-3">
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void more()}>
            加载更多
          </Button>
        </div>
      )}
    </section>
  );
}

function HeartbeatLogs({ assets }: { assets: Asset[] }) {
  // The heartbeat projection only covers agent-connected machines.
  const hosts = assets.filter((a) => a.connection_type === "agent" && !a.retired_at);
  const [host, setHost] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [live, setLive] = useState(false);
  const [rows, setRows] = useState<HeartbeatItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ retention: number; ttl: number } | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    if (!host && hosts[0]) setHost(hosts[0].id);
  }, [host, hosts]);

  const load = useCallback(async () => {
    if (!host) return;
    const mine = ++generation.current;
    setLoading(true);
    setError("");
    try {
      const page = await readHeartbeatLogs({ asset_id: host });
      if (mine !== generation.current) return;
      setRows(page.items);
      setCursor(page.next_before);
      setMeta({ retention: page.retention_hours, ttl: page.ttl_seconds });
    } catch (problem) {
      if (mine === generation.current) setError(errorText(problem));
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [host]);
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!live || !host) return;
    const timer = window.setInterval(async () => {
      try {
        const page = await readHeartbeatLogs({ asset_id: host });
        setRows((current) => mergeNewest(page.items, current));
      } catch (problem) {
        setError(errorText(problem));
      }
    }, LIVE_MS);
    return () => window.clearInterval(timer);
  }, [live, host]);

  const older = async () => {
    if (!cursor) return;
    setLoading(true);
    try {
      const page = await readHeartbeatLogs({ asset_id: host, before: cursor });
      setRows((current) => [
        ...current,
        ...page.items.filter((row) => !current.some((c) => c.id === row.id)),
      ]);
      setCursor(page.next_before);
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setLoading(false);
    }
  };

  const shown = rows.filter((row) => inRange(row.timestamp, from, to));
  const tone = (row: HeartbeatItem) =>
    row.state_code === 4
      ? "text-destructive"
      : row.state_code === 2 || row.state_code === 3
        ? "text-primary"
        : row.state_known
          ? "text-success"
          : "text-muted-foreground";

  return (
    <details className="mt-8 border-t pt-5">
      <summary className="mb-4 cursor-pointer text-base font-medium">机器心跳日志集</summary>
      {hosts.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          没有通过执行器（agent）连接的机器；心跳日志只记录执行器机器。
        </p>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap gap-2">
            {hosts.map((h) => (
              <Button
                key={h.id}
                variant={host === h.id ? "secondary" : "ghost"}
                size="sm"
                onClick={() => setHost(h.id)}
              >
                <span className={h.health?.online ? "text-success" : "text-destructive"}>●</span>
                {h.name || h.id}
              </Button>
            ))}
          </div>
          <Toolbar label="筛选心跳日志">
            <select
              aria-label="心跳日志机器"
              className={ctl}
              value={host}
              onChange={(e) => setHost(e.target.value)}
            >
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name || h.id}
                </option>
              ))}
            </select>
            <LogTimeRange label="心跳日志" from={from} to={to} onFrom={setFrom} onTo={setTo} />
            <Button
              size="sm"
              variant={live ? "default" : "outline"}
              aria-pressed={live}
              onClick={() => {
                setLive(!live);
                if (!live) {
                  setFrom("");
                  setTo("");
                  void load();
                }
              }}
            >
              {live ? <Pause /> : <Radio />}
              {live ? "暂停心跳输出" : "实时心跳输出"}
            </Button>
          </Toolbar>
          {live && (
            <p role="status" className="mb-2 text-xs text-success">
              ● 心跳实时输出中
            </p>
          )}
          {error && (
            <p role="alert" className="mb-2 text-xs text-destructive">
              {error}
            </p>
          )}
          <div className="max-h-80 overflow-auto rounded-md border bg-background p-4 font-mono text-xs leading-7">
            {shown.map((row) => {
              const at = stamp(row.timestamp);
              return (
                <div key={row.id} className="break-words">
                  <span className="text-muted-foreground">
                    {at.date} {at.time}
                  </span>{" "}
                  <span className={tone(row)}>[{row.state_label}]</span>{" "}
                  {row.derived ? (
                    <span className="text-destructive">
                      超过 {meta?.ttl ?? 30} 秒未收到心跳（服务端判定）
                    </span>
                  ) : (
                    <span>
                      心跳{row.protocol ? ` · 协议 ${row.protocol}` : ""}
                      {row.controller ? ` · 控制端 ${row.controller}` : ""}
                      {row.busy_by ? ` · 占用 ${row.busy_by}` : ""}
                    </span>
                  )}
                </div>
              );
            })}
            {!shown.length && (
              <p className="text-muted-foreground">
                {loading ? "读取中…" : "此时间范围暂无心跳记录"}
              </p>
            )}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span>
              显示 {shown.length} 条 · 保留最近 {meta?.retention ?? 24} 小时
            </span>
            {cursor && (
              <Button size="sm" variant="outline" disabled={loading} onClick={() => void older()}>
                加载更早
              </Button>
            )}
          </div>
        </>
      )}
    </details>
  );
}
