// 自检 — the service's own health checks, read from the console.
//
// The point of this page is to answer "what did I misconfigure?" without an SSH
// session, so three things matter more than looks: the verdict has to be the
// first thing on the page, every failing check has to say how to fix it, and the
// page has to be honest about what it can *not* see (the checks run inside the
// service process, so the container's disk is not the host's disk).
//
// Design decisions worth keeping:
//
//  * Status is never carried by colour alone. Each level has its own icon shape
//    (circle / triangle / octagon), its own word, and its own tint, so the page
//    still reads correctly for a colour-blind operator or in a screenshot.
//  * The model probe is off by default and is not fired by the switch. Toggling
//    only arms it; the request goes out on the next explicit 重新检查. A check
//    that spends tokens must never be a side effect of a UI slip.
//  * Checks keep the service's order. When someone compares this page with the
//    `ai-ops-doctor` CLI on the host, identical ordering is what makes the two
//    readable side by side.

import { createFileRoute } from "@tanstack/react-router";
import {
  Check,
  CircleCheck,
  Copy,
  Cpu,
  Loader2,
  OctagonX,
  RefreshCw,
  ScanLine,
  ServerCog,
  TriangleAlert,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { PageFrame } from "@/components/ConsoleShell";
import { api, getToken } from "@/lib/api";
import { copyText } from "@/lib/run-view";
import { errorText, isUnauthorized, relativeTime } from "@/lib/service";
import { useNow } from "@/lib/use-service";
import { useToken } from "@/lib/use-token";
import { cn } from "@/lib/utils";

export type DoctorLevel = "ok" | "warn" | "fail";

/** One line of the report. `level` stays a plain string: the wire format is
 *  untrusted, and an unknown value must not be able to blank the page. */
export type DoctorCheck = {
  name: string;
  level: string;
  message: string;
  hint: string;
};

export type DoctorReport = {
  generated_at: number;
  verdict: string;
  failures: number;
  warnings: number;
  checks: DoctorCheck[];
  scope: { where: string; note: string };
};

/**
 * `model=true` makes the service spend a little of the model budget, so it is
 * always sent explicitly — `model=false` is written into the URL rather than
 * omitted, which keeps the request self-documenting in the network tab.
 */
export const readDoctor = (model: boolean) =>
  api.get<DoctorReport>("/api/v1/doctor", { model: model ? "true" : "false" });

/** Unknown levels are treated as warnings: a check the console cannot grade
 *  should land in 仅问题, where someone will look at it, not in 正常. */
function levelOf(raw: string): DoctorLevel {
  return raw === "ok" || raw === "warn" || raw === "fail" ? raw : "warn";
}

const levelView: Record<
  DoctorLevel,
  { label: string; text: string; chip: string; bar: string; icon: typeof CircleCheck }
> = {
  ok: { label: "正常", text: "text-success", chip: "border-success/35 bg-success/10", bar: "bg-success", icon: CircleCheck },
  warn: { label: "建议处理", text: "text-warning", chip: "border-warning/40 bg-warning/10", bar: "bg-warning", icon: TriangleAlert },
  fail: { label: "必须修复", text: "text-destructive", chip: "border-destructive/45 bg-destructive/10", bar: "bg-destructive", icon: OctagonX },
};

const verdictTone: Record<DoctorLevel, { text: string; edge: string }> = {
  ok: { text: "text-success", edge: "border-l-success" },
  warn: { text: "text-warning", edge: "border-l-warning" },
  fail: { text: "text-destructive", edge: "border-l-destructive" },
};

const DEFAULT_SCOPE_NOTE =
  "这些检查在服务进程内执行；宿主机层面的结论请到那台机器上运行 ai-ops-doctor。";

type CheckState =
  | { status: "idle" }
  | { status: "loading"; report: DoctorReport | null }
  | { status: "ready"; report: DoctorReport }
  | { status: "error"; message: string; unauthorized: boolean };

export const Route = createFileRoute("/doctor")({
  head: () => ({
    meta: [
      { title: "自检 · OPS·AI" },
      { name: "description", content: "服务内置的健康检查 · 不用登录服务器就知道哪里配错了" },
      { property: "og:title", content: "自检 · OPS·AI" },
      { property: "og:description", content: "服务内置的健康检查 · 不用登录服务器就知道哪里配错了" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: DoctorPage,
});

export function DoctorPage() {
  const token = useToken();
  const [state, setState] = useState<CheckState>({ status: "idle" });
  // `wantModel` is what the switch shows, `appliedModel` is what the last run
  // actually asked for. The gap between them is the "not yet in effect" hint.
  const [wantModel, setWantModel] = useState(false);
  const [appliedModel, setAppliedModel] = useState(false);
  const [filter, setFilter] = useState<"all" | "issues">("all");
  const seq = useRef(0);

  const check = useCallback(async (model: boolean) => {
    if (!getToken()) {
      setState({ status: "idle" });
      return;
    }
    const mine = ++seq.current;
    setAppliedModel(model);
    setState((previous) => ({
      status: "loading",
      report: previous.status === "ready" || previous.status === "loading" ? previous.report : null,
    }));
    try {
      const report = await readDoctor(model);
      if (mine !== seq.current) return; // a newer run already answered
      setState({ status: "ready", report });
    } catch (error) {
      if (mine !== seq.current) return;
      setState({ status: "error", message: errorText(error), unauthorized: isUnauthorized(error) });
    }
  }, []);

  useEffect(() => {
    if (!token) {
      setState({ status: "idle" });
      return;
    }
    void check(false);
  }, [token, check]);

  const report = state.status === "ready" || state.status === "loading" ? state.report : null;
  const busy = state.status === "loading";
  const checks = report?.checks ?? [];

  const counts: Record<DoctorLevel, number> = { ok: 0, warn: 0, fail: 0 };
  for (const item of checks) counts[levelOf(item.level)] += 1;
  const issues = counts.warn + counts.fail;
  const overall: DoctorLevel = counts.fail > 0 ? "fail" : counts.warn > 0 ? "warn" : "ok";
  const visible = filter === "issues" ? checks.filter((item) => levelOf(item.level) !== "ok") : checks;
  const dirty = wantModel !== appliedModel;

  const headline =
    state.status === "error"
      ? "检查没有跑完"
      : state.status === "idle"
        ? "需要管理令牌"
        : report
          ? report.verdict || `共 ${checks.length} 项检查`
          : "正在检查…";

  return (
    <PageFrame title="自检" desc="服务自己跑一遍配置检查 · 不用登录服务器就知道哪里没配好">
      <div className="space-y-5">
        <p role="status" aria-live="polite" className="sr-only">
          {busy ? "正在检查" : state.status === "ready" ? `检查完成：${headline}` : ""}
        </p>

        {/* Verdict first: the answer belongs above the evidence. */}
        <section
          aria-label="总体结论"
          className={cn(
            "overflow-hidden rounded-xl border border-l-4 bg-card",
            report || state.status === "error" ? verdictTone[state.status === "error" ? "fail" : overall].edge : "border-l-border",
          )}
        >
          <div className="flex flex-wrap items-start justify-between gap-4 p-5">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
                <ScanLine className="size-3.5" aria-hidden />
                总体结论
              </p>
              <h2
                className={cn(
                  "mt-1.5 text-xl font-semibold",
                  state.status === "error"
                    ? "text-destructive"
                    : report
                      ? verdictTone[overall].text
                      : "text-muted-foreground",
                )}
              >
                {headline}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {report
                  ? `共 ${checks.length} 项检查 · 服务进程内视角`
                  : state.status === "error"
                    ? "下方是服务返回的原话，照着改或点「重新检查」。"
                    : "正在读取服务内置的检查结果…"}
              </p>
            </div>
            <div className="flex flex-col items-end gap-2">
              <button
                type="button"
                onClick={() => void check(wantModel)}
                disabled={busy}
                aria-busy={busy}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RefreshCw className="size-4" aria-hidden />}
                {busy ? "检查中…" : "重新检查"}
              </button>
              {report && <GeneratedAt at={report.generated_at} />}
            </div>
          </div>

          {report && checks.length > 0 && (
            <div
              role="img"
              aria-label={`${checks.length} 项检查：正常 ${counts.ok}、建议处理 ${counts.warn}、必须修复 ${counts.fail}`}
              className="flex gap-1 px-5"
            >
              {checks.map((item, index) => {
                const view = levelView[levelOf(item.level)];
                return (
                  <span
                    key={`${item.name}-${index}`}
                    title={`${item.name}：${view.label}`}
                    className={cn("h-1.5 flex-1 rounded-full", view.bar)}
                  />
                );
              })}
            </div>
          )}

          {report && (
            <div className="mt-4 grid grid-cols-3 divide-x border-t">
              <Counter label="必须修复" value={counts.fail} tone="text-destructive" />
              <Counter label="建议处理" value={counts.warn} tone="text-warning" />
              <Counter label="正常" value={counts.ok} tone="text-success" />
            </div>
          )}
        </section>

        <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_17rem]">
          <section aria-label="检查结果" className="min-w-0 overflow-hidden rounded-xl border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
              <div role="group" aria-label="按状态筛选" className="flex items-center gap-0.5 rounded-lg border bg-background/40 p-0.5">
                <FilterTab active={filter === "all"} onClick={() => setFilter("all")} count={checks.length}>
                  全部
                </FilterTab>
                <FilterTab active={filter === "issues"} onClick={() => setFilter("issues")} count={issues}>
                  仅问题
                </FilterTab>
              </div>
              <p className="font-mono text-xs text-muted-foreground">
                {busy ? "检查中…" : report ? `显示 ${visible.length} / ${checks.length} 项` : "尚无结果"}
              </p>
            </div>

            {busy && <div className="h-0.5 bg-primary/25"><div className="h-full w-1/2 animate-pulse bg-primary" /></div>}

            <div className={cn(busy && report && "opacity-50 transition-opacity")}>
              <SheetBody
                state={state}
                visible={visible}
                retry={() => void check(wantModel)}
              />
            </div>
          </section>

          <aside className="space-y-4">
            <section aria-labelledby="probe-title" className="rounded-xl border bg-card p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 id="probe-title" className="flex items-center gap-1.5 text-sm font-medium">
                    <Cpu className="size-4 text-muted-foreground" aria-hidden />
                    模型连通性检查
                  </h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    关闭时只读本地配置，不发任何请求。
                  </p>
                </div>
                <ProbeSwitch on={wantModel} onChange={setWantModel} labelledBy="probe-title" />
              </div>

              {wantModel && (
                <p className="mt-3 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-2 text-xs leading-relaxed text-warning">
                  打开后点「重新检查」会真的向模型服务发一个最小请求，消耗少量 token。
                </p>
              )}

              {dirty && (
                <p className="mt-2 flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
                  <RefreshCw className="mt-0.5 size-3 shrink-0" aria-hidden />
                  已{appliedModel ? "关闭" : "开启"}，点上方「重新检查」后才会生效。
                </p>
              )}
            </section>

            <section aria-labelledby="scope-title" className="rounded-xl border bg-card p-4">
              <h2 id="scope-title" className="flex items-center gap-1.5 text-sm font-medium">
                <ServerCog className="size-4 text-muted-foreground" aria-hidden />
                检查的视角
              </h2>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                {report?.scope?.note?.trim() || DEFAULT_SCOPE_NOTE}
              </p>
              <p className="mt-2 font-mono text-[11px] text-muted-foreground/80">
                where: {report?.scope?.where || "service"}
              </p>
            </section>
          </aside>
        </div>
      </div>
    </PageFrame>
  );
}

function SheetBody({
  state,
  visible,
  retry,
}: {
  state: CheckState;
  visible: DoctorCheck[];
  retry: () => void;
}) {
  if (state.status === "idle") {
    return <p className="px-4 py-6 text-center text-sm text-muted-foreground">需要管理令牌。左侧输入令牌后会自动检查一次。</p>;
  }
  if (state.status === "error") {
    return (
      <div role="alert" className="flex items-start gap-3 px-4 py-5">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full border border-destructive/45 bg-destructive/10 text-destructive">
          <OctagonX className="size-4" aria-hidden />
        </span>
        <div className="min-w-0">
          <h3 className="text-sm font-medium">检查没有跑完</h3>
          <p className="mt-1 break-words text-sm text-muted-foreground">{state.message}</p>
          {state.unauthorized && (
            <p className="mt-2 text-xs text-muted-foreground">令牌无效或已过期，在左侧重新输入后会自动再检查一次。</p>
          )}
          <button
            type="button"
            onClick={retry}
            className="mt-3 inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs hover:bg-accent"
          >
            <RefreshCw className="size-3" aria-hidden />
            再试一次
          </button>
        </div>
      </div>
    );
  }
  if (state.status === "loading" && !state.report) {
    return (
      <div>
        <p className="px-4 py-3 text-sm text-muted-foreground">正在检查服务的配置…</p>
        <ul aria-hidden className="divide-y border-t">
          {[0, 1, 2, 3, 4, 5].map((index) => (
            <li key={index} className="flex gap-3 px-4 py-4">
              <span className="mt-0.5 size-6 shrink-0 animate-pulse rounded-full bg-muted" />
              <div className="flex-1 space-y-2">
                <span className="block h-3.5 w-32 animate-pulse rounded bg-muted" />
                <span className="block h-3 w-2/3 animate-pulse rounded bg-muted" />
              </div>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  if ((state.status === "ready" ? state.report.checks : []).length === 0) {
    return <p className="px-4 py-6 text-center text-sm text-muted-foreground">服务没有返回任何检查项。</p>;
  }
  if (visible.length === 0) {
    return <p className="px-4 py-6 text-center text-sm text-muted-foreground">没有需要处理的项目，全部检查都通过了。</p>;
  }
  return (
    <ol className="divide-y">
      {visible.map((item, index) => (
        <CheckRow key={`${item.name}-${index}`} item={item} />
      ))}
    </ol>
  );
}

function CheckRow({ item }: { item: DoctorCheck }) {
  const view = levelView[levelOf(item.level)];
  const Icon = view.icon;
  return (
    <li className="flex gap-3 px-4 py-4">
      <span className={cn("mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border", view.chip)}>
        <Icon className={cn("size-3.5", view.text)} aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="text-sm font-medium">{item.name}</h3>
          <span className={cn("rounded-full border px-1.5 py-px text-[11px] font-medium", view.chip, view.text)}>
            {view.label}
          </span>
        </div>
        <p className="mt-1 break-words font-mono text-[13px] leading-relaxed text-muted-foreground">{item.message}</p>
        {item.hint.trim() !== "" && <HintBlock hint={item.hint} />}
      </div>
    </li>
  );
}

function HintBlock({ hint }: { hint: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    const done = await copyText(hint);
    setStatus(done ? "copied" : "failed");
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus("idle"), 2000);
  };

  return (
    <div className="mt-2.5 rounded-md border bg-background/50 p-2.5">
      <div className="flex items-center justify-between gap-3">
        <p className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">怎么改</p>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label="复制修改建议"
          className="inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          {status === "copied" ? <Check className="size-3 text-success" aria-hidden /> : <Copy className="size-3" aria-hidden />}
          {status === "copied" ? "已复制" : status === "failed" ? "复制失败" : "复制"}
        </button>
      </div>
      <p className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-foreground/90">{hint}</p>
    </div>
  );
}

function ProbeSwitch({ on, onChange, labelledBy }: { on: boolean; onChange: (value: boolean) => void; labelledBy: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-labelledby={labelledBy}
      onClick={() => onChange(!on)}
      className={cn(
        "flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary",
        on ? "justify-end bg-primary" : "justify-start bg-input",
      )}
    >
      <span className="block size-5 rounded-full bg-background shadow" />
    </button>
  );
}

function FilterTab({ active, onClick, count, children }: { active: boolean; onClick: () => void; count: number; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors",
        active ? "bg-primary/15 text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
      <span className="font-mono text-[11px] opacity-70">{count}</span>
    </button>
  );
}

function Counter({ label, value, tone }: { label: string; value: number; tone: string }) {
  return (
    // Grouped so a screen reader hears "必须修复 2 项" as one statement instead of
    // a bare number followed by a word, and so the three figures stay distinct
    // to anything reading the page by label.
    <div role="group" aria-label={`${label} ${value} 项`} className="px-5 py-3">
      <p className={cn("font-mono text-2xl leading-none font-semibold tabular-nums", value > 0 ? tone : "text-muted-foreground/60")}>
        {value}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

function GeneratedAt({ at }: { at: number }) {
  const tick = useNow(5000);
  void tick; // re-render trigger: "12 秒前" ages by itself, no polling of the API
  const absolute = new Date(at * 1000).toLocaleString("zh-CN", { hour12: false });
  return (
    <time
      dateTime={new Date(at * 1000).toISOString()}
      title={`检查时间 ${absolute}`}
      aria-label={`检查时间 ${absolute}`}
      className="whitespace-nowrap font-mono text-xs text-muted-foreground"
    >
      {relativeTime(at)}
    </time>
  );
}
