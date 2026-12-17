import { Link } from "@tanstack/react-router";
import {
  ArrowUpRight,
  ChevronRight,
  FileDiff,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Notice } from "@/components/Resource";
import { RunDetail, useRun } from "@/components/RunDetail";
import {
  onRunsChanged,
  runAssetId,
  sinceText,
  stateInfo,
  stateToneClass,
  stepsOf,
} from "@/lib/run-view";
import { readRuns, type RunTask } from "@/lib/service";
import { useNow, useService } from "@/lib/use-service";

const FILTERS = [
  "all",
  "awaiting_approval",
  "previewing",
  "queued",
  "claimed",
  "succeeded",
  "failed",
  "cancelled",
] as const;

type Filter = (typeof FILTERS)[number];

const ctl = "h-8 rounded-md border bg-background px-2 text-xs outline-none focus:shadow-glow";

function StatePill({ state }: { state: string }) {
  const info = stateInfo(state);
  const tone = stateToneClass[info.tone];
  return (
    <span
      className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] font-medium"
      title={info.hint}
    >
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${tone.dot}`} />
      <span className={tone.text}>{info.label}</span>
    </span>
  );
}

function actionSummary(task: RunTask): string {
  const steps = stepsOf(task.payload);
  if (steps.length === 0) return "服务未提供变更步骤";
  const actions = steps.map((step) => String(step.action ?? "?"));
  const unique = Array.from(new Set(actions));
  const head = unique.slice(0, 2).join(" · ");
  const more = unique.length > 2 ? ` +${unique.length - 2}` : "";
  return `${head}${more}`;
}

/** Lazily loads one run and renders the very same detail the standalone page uses. */
function ExpandedRun({ id, onCollapse }: { id: string; onCollapse: () => void }) {
  const [run, reload] = useRun(id);
  if (run.status === "ready") {
    return <RunDetail task={run.data} reload={reload} embedded onCollapse={onCollapse} />;
  }
  if (run.status === "error") {
    return (
      <div className="p-4">
        <Notice tone={run.unauthorized ? "error" : "warn"}>
          {run.unauthorized ? "令牌无效或已被拒绝：" : "读取失败："}
          {run.message}
        </Notice>
      </div>
    );
  }
  return <div className="p-4 text-xs text-muted-foreground">正在读取执行步骤…</div>;
}

function RunRow({
  task,
  now,
  expanded,
  onToggle,
}: {
  task: RunTask;
  now: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const info = stateInfo(task.state);
  const hasPreview = task.previewed === true;
  const asset = runAssetId(task);
  const reason = task.payload?.reason;
  const steps = stepsOf(task.payload);

  return (
    <div className="border-b border-border/60 last:border-b-0">
      <div
        className={`group flex items-stretch transition-colors ${expanded ? "bg-accent/20" : "hover:bg-accent/30"}`}
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={`${expanded ? "收起" : "展开"}执行任务 ${task.id}，状态 ${info.label}${hasPreview ? "，含文件预览" : ""}`}
          className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronRight
            className={`size-4 shrink-0 text-muted-foreground transition-transform ${expanded ? "rotate-90 text-foreground" : ""}`}
            aria-hidden
          />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
              <StatePill state={task.state} />
              <span
                className="min-w-0 truncate font-mono text-[12px] text-muted-foreground"
                title={task.id}
              >
                {task.id}
              </span>
              {hasPreview ? (
                <span className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-primary">
                  <FileDiff className="size-3" aria-hidden />
                  含预览
                </span>
              ) : null}
              {task.state === "awaiting_approval" ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-warning">
                  <ShieldCheck className="size-3" aria-hidden />
                  待你决定
                </span>
              ) : null}
            </span>
            <span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted-foreground">
              <span className="inline-flex min-w-0 items-center gap-1">
                <Server className="size-3 shrink-0" aria-hidden />
                <span className="truncate font-mono" title={asset || undefined}>
                  {asset || "服务未提供机器"}
                </span>
              </span>
              <span className="min-w-0 truncate">
                {steps.length} 步 · {actionSummary(task)}
              </span>
              {reason ? (
                <span className="min-w-0 max-w-full truncate text-muted-foreground/80">
                  「{reason}」
                </span>
              ) : null}
            </span>
          </span>
          <time
            dateTime={new Date((task.updated_at || task.created_at) * 1000).toISOString()}
            className="shrink-0 text-[11px] tabular-nums text-muted-foreground"
          >
            {sinceText(task.updated_at || task.created_at, now)}
          </time>
        </button>
        <Link
          to="/runs/$id"
          params={{ id: task.id }}
          aria-label={`在独立页面打开执行任务 ${task.id}`}
          title="在独立页面打开（可分享的链接）"
          className="flex items-center px-3 text-muted-foreground/60 hover:bg-accent/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ArrowUpRight className="size-3.5" aria-hidden />
        </Link>
      </div>
      {expanded ? (
        <div className="border-t border-border/60">
          <ExpandedRun id={task.id} onCollapse={onToggle} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The execution record list. Lives in /logs (执行记录 view) and is also the
 * body of the legacy /runs page, so both stay in one place.
 */
export function RunsPanel() {
  const runs = useService(readRuns, [], { pollMs: 10000 });
  const now = useNow(10000);
  const [filter, setFilter] = useState<Filter>("all");
  const [asset, setAsset] = useState("");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);

  const all = runs.status === "ready" ? runs.data : [];

  // A decision taken on a detail panel invalidates this list immediately;
  // the poll below is only the fallback for changes made elsewhere.
  useEffect(() => onRunsChanged(() => void runs.reload()), [runs.reload]);

  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const task of all) map.set(task.state, (map.get(task.state) ?? 0) + 1);
    return map;
  }, [all]);

  const assets = useMemo(() => {
    const set = new Set<string>();
    for (const task of all) {
      const id = runAssetId(task);
      if (id) set.add(id);
    }
    return Array.from(set).sort();
  }, [all]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all
      .filter((task) => (filter === "all" ? true : task.state === filter))
      .filter((task) => (asset ? runAssetId(task) === asset : true))
      .filter((task) => (q ? task.id.toLowerCase().includes(q) : true))
      .slice()
      .sort((a, b) => (b.updated_at || b.created_at) - (a.updated_at || a.created_at));
  }, [all, filter, asset, query]);

  const waiting = counts.get("awaiting_approval") ?? 0;
  const previewing = counts.get("previewing") ?? 0;

  return (
    <section aria-label="执行记录">
      {(waiting > 0 || previewing > 0) && (
        <div className="mb-3 flex flex-wrap gap-2">
          {waiting > 0 ? (
            <button
              type="button"
              onClick={() => setFilter("awaiting_approval")}
              className="inline-flex items-center gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-left text-[13px] text-warning transition-colors hover:bg-warning/15 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <ShieldCheck className="size-4 shrink-0" aria-hidden />
              <span>
                <strong className="font-semibold">{waiting}</strong> 个任务等待批准
              </span>
            </button>
          ) : null}
          {previewing > 0 ? (
            <button
              type="button"
              onClick={() => setFilter("previewing")}
              className="inline-flex items-center gap-2 rounded-lg border border-primary/40 bg-primary/10 px-3 py-2 text-left text-[13px] text-primary transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <span
                aria-hidden
                className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary"
              />
              <span>
                <strong className="font-semibold">{previewing}</strong> 个任务正在计算预览
              </span>
            </button>
          ) : null}
        </div>
      )}

      <div
        role="search"
        aria-label="筛选执行记录"
        className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border bg-card/70 px-2.5 py-2"
      >
        <div
          className="-mx-1 flex flex-wrap items-center gap-1 px-1"
          role="group"
          aria-label="按状态筛选"
        >
          {FILTERS.map((value) => {
            const active = filter === value;
            const count = value === "all" ? all.length : (counts.get(value) ?? 0);
            return (
              <button
                key={value}
                type="button"
                onClick={() => setFilter(value)}
                aria-pressed={active}
                className={`inline-flex h-7 shrink-0 items-center rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                  active
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
              >
                {value === "all" ? "全部" : stateInfo(value).label}
                <span
                  className={`ml-1.5 tabular-nums ${active ? "text-primary-foreground/70" : "text-muted-foreground/60"}`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
        <div className="ml-auto flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
          <label className="flex h-8 min-w-[9rem] flex-1 items-center gap-1.5 rounded-md border bg-background px-2 text-xs focus-within:shadow-glow sm:max-w-[200px]">
            <span className="sr-only">搜索任务 ID</span>
            <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索任务 ID"
              className="w-full bg-transparent text-xs outline-none"
            />
          </label>
          <label className="min-w-0">
            <span className="sr-only">按机器筛选</span>
            <select
              value={asset}
              onChange={(event) => setAsset(event.target.value)}
              className={`${ctl} max-w-[170px]`}
            >
              <option value="">全部机器</option>
              {assets.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={() => void runs.reload()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-card px-2.5 text-xs font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <RefreshCw
              className={`size-3.5 ${runs.status === "loading" ? "animate-spin" : ""}`}
              aria-hidden
            />
            刷新
          </button>
        </div>
      </div>

      {runs.status === "idle" ? (
        <Notice>需要管理令牌。左侧输入令牌后自动加载。</Notice>
      ) : runs.status === "loading" && all.length === 0 ? (
        <div className="overflow-hidden rounded-xl border bg-card">
          {Array.from({ length: 5 }).map((_, index) => (
            <div key={index} className="border-b border-border/60 px-4 py-3.5 last:border-b-0">
              <div className="h-3 w-24 animate-pulse rounded bg-muted" />
              <div className="mt-2 h-3 w-2/3 animate-pulse rounded bg-muted/70" />
            </div>
          ))}
        </div>
      ) : runs.status === "error" ? (
        <Notice tone={runs.unauthorized ? "error" : "warn"}>
          {runs.unauthorized ? "令牌无效或已被拒绝：" : "读取失败："}
          {runs.message}
        </Notice>
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-dashed bg-card/40 px-4 py-14 text-center">
          <p className="text-sm text-muted-foreground">
            {all.length === 0 ? "还没有执行记录。" : "当前筛选下没有任务。"}
          </p>
          {all.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setFilter("all");
                setAsset("");
                setQuery("");
              }}
              className="mt-3 rounded-md border px-2.5 py-1 text-xs hover:bg-accent"
            >
              清除筛选
            </button>
          ) : null}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
          <div className="flex items-center gap-4 border-b bg-panel/50 px-4 py-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
            <span className="min-w-0 flex-1">任务 · 点一行展开完整执行步骤</span>
            <span className="pr-9 text-right">更新时间</span>
          </div>
          {filtered.map((task) => (
            <RunRow
              key={task.id}
              task={task}
              now={now}
              expanded={expanded === task.id}
              onToggle={() => setExpanded((current) => (current === task.id ? null : task.id))}
            />
          ))}
        </div>
      )}

      <p className="mt-4 text-[11px] leading-5 text-muted-foreground/70">
        列表每 10 秒刷新一次。展开任意一行可查看完整执行步骤、文件 diff 与审批操作；带 ↗
        的按钮打开可分享的独立详情页。
      </p>
      <p className="sr-only" aria-live="polite">
        {runs.status === "ready" ? `共 ${filtered.length} 条执行任务` : ""}
      </p>
    </section>
  );
}
