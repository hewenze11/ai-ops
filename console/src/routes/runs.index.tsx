import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowRight, Search, Server, RefreshCw, ShieldCheck, FileDiff } from "lucide-react";
import { useMemo, useState } from "react";

import { Notice } from "@/components/Resource";
import { useService, useNow } from "@/lib/use-service";
import { readRuns, type RunTask } from "@/lib/service";
import {
  onRunsChanged,
  runAssetId,
  sinceText,
  stateInfo,
  stateToneClass,
  stepsOf,
} from "@/lib/run-view";
import { useEffect } from "react";

export const Route = createFileRoute("/runs/")({
  head: () => ({
    meta: [
      { title: "执行 · OPS·AI" },
      { name: "description", content: "机器上的任务执行记录与文件变更审批入口" },
      { property: "og:title", content: "执行 · OPS·AI" },
      { property: "og:description", content: "机器上的任务执行记录与文件变更审批入口" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: RunsPage,
});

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

function StatePill({ state }: { state: string }) {
  const info = stateInfo(state);
  const tone = stateToneClass[info.tone];
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] font-medium" title={info.hint}>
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

function RunRow({ task, now }: { task: RunTask; now: number }) {
  const info = stateInfo(task.state);
  const hasPreview = task.previewed === true;
  const asset = runAssetId(task);
  const reason = task.payload?.reason;
  const steps = stepsOf(task.payload);

  return (
    <Link
      to="/runs/$id"
      params={{ id: task.id }}
      className="group grid grid-cols-1 gap-x-4 gap-y-2 border-b border-border/60 px-4 py-3 transition-colors last:border-b-0 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
      aria-label={`打开执行任务 ${task.id}，状态 ${info.label}${hasPreview ? "，含文件预览" : ""}`}
    >
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <StatePill state={task.state} />
          <span className="min-w-0 truncate font-mono text-[12px] text-muted-foreground" title={task.id}>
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
        </div>
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1">
            <Server className="size-3 shrink-0" aria-hidden />
            <span className="truncate font-mono" title={asset || undefined}>
              {asset || "服务未提供机器"}
            </span>
          </span>
          <span className="min-w-0 truncate">
            {steps.length} 步 · {actionSummary(task)}
          </span>
          {reason ? <span className="min-w-0 max-w-full truncate text-muted-foreground/80">「{reason}」</span> : null}
        </div>
      </div>
      <div className="flex items-center gap-3 text-[11px] text-muted-foreground sm:justify-end">
        <time dateTime={new Date((task.updated_at || task.created_at) * 1000).toISOString()} className="tabular-nums">
          {sinceText(task.updated_at || task.created_at, now)}
        </time>
        <ArrowRight className="size-3.5 shrink-0 text-muted-foreground/40 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" aria-hidden />
      </div>
    </Link>
  );
}

function RunsPage() {
  const runs = useService(readRuns, [], { pollMs: 10000 });
  const now = useNow(10000);
  const [filter, setFilter] = useState<Filter>("all");
  const [asset, setAsset] = useState("");
  const [query, setQuery] = useState("");

  const all = runs.status === "ready" ? runs.data : [];

  // A decision taken on the detail page invalidates this list immediately;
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
    <div className="h-full overflow-auto">
      <div className="mx-auto w-full max-w-[1200px] px-4 pb-16 pt-5 sm:px-6">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">执行</h1>
            <p className="mt-1 max-w-2xl text-[13px] leading-5 text-muted-foreground">
              每一次在机器上真实发生的变更都落在这里。带预览的任务在批准前会先给出文件级 diff。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void runs.reload()}
              className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1.5 text-xs font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <RefreshCw className={`size-3.5 ${runs.status === "loading" ? "animate-spin" : ""}`} aria-hidden />
              刷新
            </button>
          </div>
        </header>

        {(waiting > 0 || previewing > 0) && (
          <div className="mt-4 flex flex-wrap gap-2">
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
                <span aria-hidden className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary" />
                <span>
                  <strong className="font-semibold">{previewing}</strong> 个任务正在计算预览
                </span>
              </button>
            ) : null}
          </div>
        )}

        <div className="sticky top-0 z-10 -mx-4 mt-4 border-b border-border/60 bg-background/95 px-4 py-2.5 backdrop-blur sm:-mx-6 sm:px-6">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="group" aria-label="按状态筛选">
              {FILTERS.map((value) => {
                const active = filter === value;
                const count = value === "all" ? all.length : counts.get(value) ?? 0;
                return (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setFilter(value)}
                    aria-pressed={active}
                    className={`shrink-0 rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                      active
                        ? "bg-primary text-primary-foreground"
                        : "border border-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                    }`}
                  >
                    {value === "all" ? "全部" : stateInfo(value).label}
                    <span className={`ml-1.5 tabular-nums ${active ? "text-primary-foreground/70" : "text-muted-foreground/60"}`}>{count}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex min-w-0 flex-1 gap-2 sm:justify-end">
              <label className="relative min-w-0 flex-1 sm:max-w-[220px]">
                <span className="sr-only">搜索任务 ID</span>
                <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索任务 ID"
                  className="w-full rounded-md border bg-card py-1.5 pl-7 pr-2 text-[12px] outline-none focus:shadow-glow"
                />
              </label>
              <label className="min-w-0 flex-1 sm:max-w-[190px]">
                <span className="sr-only">按机器筛选</span>
                <select
                  value={asset}
                  onChange={(event) => setAsset(event.target.value)}
                  className="w-full rounded-md border bg-card px-2 py-1.5 text-[12px] outline-none focus:shadow-glow"
                >
                  <option value="">全部机器</option>
                  {assets.map((id) => (
                    <option key={id} value={id}>{id}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>
        </div>

        <div className="mt-3">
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
                  onClick={() => { setFilter("all"); setAsset(""); setQuery(""); }}
                  className="mt-3 rounded-md border px-2.5 py-1 text-xs hover:bg-accent"
                >
                  清除筛选
                </button>
              ) : null}
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border bg-card">
              <div className="hidden grid-cols-[minmax(0,1fr)_auto] gap-4 border-b bg-panel/50 px-4 py-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground sm:grid">
                <span>任务</span>
                <span className="text-right">更新时间</span>
              </div>
              {filtered.map((task) => (
                <RunRow key={task.id} task={task} now={now} />
              ))}
            </div>
          )}
        </div>

        <p className="mt-4 text-[11px] leading-5 text-muted-foreground/70">
          列表每 10 秒刷新一次。点击任意一行查看变更集、文件 diff 与审批操作。
        </p>
        <p className="sr-only" aria-live="polite">
          {runs.status === "ready" ? `共 ${filtered.length} 条执行任务` : ""}
        </p>
      </div>
    </div>
  );
}
