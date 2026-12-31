import { Link } from "@tanstack/react-router";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ClipboardCopy,
  ExternalLink,
  Info,
  RefreshCw,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { DiffViewer } from "@/components/DiffView";
import { CodeBlock } from "@/components/CodeBlock";
import { isLargeText, jsonText } from "@/lib/code-text";
import { Notice } from "@/components/Resource";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { api, getToken } from "@/lib/api";
import { readRun, type RunPreview, type RunResult, type RunTaskDetail } from "@/lib/service";
import { approvalBody, checkVerifiedPatch } from "@/lib/verified-patch";
import {
  absoluteTime,
  copyText,
  emitRunsChanged,
  explainError,
  isTerminal,
  onRunsChanged,
  runAssetId,
  sinceText,
  stateInfo,
  stateToneClass,
  stepParams,
  stepsOf,
  sumCounts,
} from "@/lib/run-view";
import { useNow, type Loadable } from "@/lib/use-service";

/**
 * Detail reads poll while the run can still change and stop as soon as it is
 * terminal, so an open tab on a finished run costs nothing.
 */
export function useRun(id: string): [Loadable<RunTaskDetail>, () => void] {
  const [state, setState] = useState<Loadable<RunTaskDetail>>({ status: "idle" });
  const alive = useRef(true);

  const load = useCallback(async () => {
    if (!getToken()) {
      setState({ status: "idle" });
      return;
    }
    setState((previous) => (previous.status === "ready" ? previous : { status: "loading" }));
    try {
      const data = await readRun(id);
      if (alive.current) setState({ status: "ready", data });
    } catch (error) {
      if (alive.current) {
        setState({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
          unauthorized: (error as { kind?: string })?.kind === "unauthorized",
        });
      }
    }
  }, [id]);

  useEffect(() => {
    alive.current = true;
    void load();
    const off = onRunsChanged(() => void load());
    return () => {
      alive.current = false;
      off();
    };
  }, [load]);

  // Poll while the run can still change, and only when there is a token.
  const terminal = state.status === "ready" && isTerminal(state.data.state);
  const idle = state.status === "idle";
  useEffect(() => {
    if (terminal || idle) return;
    const timer = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(timer);
  }, [load, terminal, idle]);

  return [state, () => void load()];
}

// ---------------------------------------------------------------- small pieces

function Field({
  label,
  value,
  mono = true,
}: {
  label: string;
  value: string | null | undefined;
  mono?: boolean;
}) {
  const missing = value === null || value === undefined || value === "";
  return (
    <div className="min-w-0">
      <dt className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground">{label}</dt>
      <dd
        className={`mt-0.5 break-words text-[12.5px] ${missing ? "text-muted-foreground/60" : ""} ${mono ? "font-mono" : ""}`}
      >
        {missing ? "服务未提供" : value}
      </dd>
    </div>
  );
}

function Section({
  title,
  hint,
  children,
  action,
}: {
  title: string;
  hint?: string | undefined;
  children: React.ReactNode;
  action?: React.ReactNode | undefined;
}) {
  return (
    <section className="mt-6">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
            {title}
          </h2>
          {hint ? <span className="text-[11px] text-muted-foreground/70">{hint}</span> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function CopyValue({ value, label }: { value: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        const ok = await copyText(value);
        if (ok) {
          setDone(true);
          window.setTimeout(() => setDone(false), 1500);
        }
      }}
      className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      aria-label={done ? `${label}（已复制）` : label}
      title={label}
    >
      {done ? (
        <Check className="size-3 text-success" aria-hidden />
      ) : (
        <ClipboardCopy className="size-3" aria-hidden />
      )}
      <span aria-hidden>{done ? "已复制" : "复制"}</span>
    </button>
  );
}

// ---------------------------------------------------------------- change set

/** Above this many characters a single param value is left to the folded JSON
 *  block instead of being painted into the key/value list. */
const INLINE_PARAM_LIMIT = 220;

function ChangeSet({ task }: { task: RunTaskDetail }) {
  const steps = stepsOf(task.payload);
  const reason = task.payload?.reason ?? null;
  const runAs = task.payload?.run_as ?? null;

  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-b bg-panel/40 px-4 py-3 sm:grid-cols-4">
        <Field label="机器" value={runAssetId(task)} />
        <Field label="执行身份" value={runAs} />
        <Field label="角色" value={task.role_id} />
        <Field
          label="预览"
          value={task.previewed ? "已启用（批准前提供 diff）" : "未启用"}
          mono={false}
        />
      </dl>
      {reason ? (
        <p className="border-b px-4 py-2.5 text-[12.5px] leading-5 text-muted-foreground">
          <span className="mr-1.5 text-[10px] uppercase tracking-[0.12em] text-muted-foreground/70">
            理由
          </span>
          {reason}
        </p>
      ) : null}

      {steps.length === 0 ? (
        <p className="px-4 py-8 text-center text-sm text-muted-foreground">
          服务没有提供变更步骤，无法判断这次要做什么。
        </p>
      ) : (
        <ol className="divide-y">
          {steps.map((step, index) => {
            const params = stepParams(step);
            // Only a step that actually carries a wall of text gets the folded
            // block: a plain `path: /etc/x` should look exactly as it did.
            const paramsJson =
              step.params && typeof step.params === "object" ? jsonText(step.params) : "";
            const bulky =
              params.some((param) => param.value.length > INLINE_PARAM_LIMIT) ||
              isLargeText(paramsJson);
            return (
              <li key={index} className="flex gap-3 px-4 py-3">
                <span
                  aria-hidden
                  className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded border border-border/80 bg-background font-mono text-[10px] text-muted-foreground"
                >
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-[12px] font-medium">
                      {step.action || "服务未提供 action"}
                    </code>
                    <span className="text-[11px] text-muted-foreground">第 {index + 1} 步</span>
                  </div>
                  {params.length > 0 ? (
                    <>
                      <dl className="mt-1.5 grid gap-x-4 gap-y-1 sm:grid-cols-2">
                        {params.map((param) => {
                          // A single 73KB value (an `edits` array) must not be
                          // painted into a `<dd>`: that is the wall that made the
                          // page 91,904px tall. It is shown in the folded JSON
                          // block below instead, where it costs one row.
                          const long = param.value.length > INLINE_PARAM_LIMIT;
                          return (
                            <div
                              key={param.key}
                              className="flex min-w-0 items-baseline gap-1.5 text-[12px]"
                            >
                              <dt className="shrink-0 font-mono text-[11px] text-muted-foreground">
                                {param.key}
                              </dt>
                              <dd className="min-w-0 break-all font-mono text-foreground/90">
                                {long
                                  ? `（${param.value.length} 字符，见下方参数块）`
                                  : param.value}
                              </dd>
                            </div>
                          );
                        })}
                      </dl>
                      {/* The flattened key/value list above reads well; for a step
                          whose params carry an `edits` array it is also where 73KB
                          of text lands, so the same params get one folded block
                          instead of an unrolled wall. */}
                      {bulky && paramsJson ? (
                        <div className="mt-1.5">
                          <CodeBlock
                            value={paramsJson}
                            title={`第 ${index + 1} 步入参`}
                            language="JSON"
                          />
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <p className="mt-1 text-[12px] text-muted-foreground">这一步没有参数。</p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- decision

function DecisionPanel({ task, onDone }: { task: RunTaskDetail; onDone: () => void }) {
  const [mode, setMode] = useState<"approve" | "reject" | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const check = checkVerifiedPatch({
    steps: task.payload?.steps,
    payloadSha256: task.payload?.approval?.payload_sha256,
    previews: task.previews,
    previewEnabled: task.payload?.preview,
  });
  const blockReason = check.verified && !check.ok ? check.problem : null;

  const close = () => {
    if (busy) return;
    setMode(null);
    setReason("");
    setError("");
  };

  const submit = async () => {
    if (mode === "reject" && !reason.trim()) {
      setError("驳回必须写清原因，操作者才能知道为什么没有执行。");
      return;
    }
    setError("");
    setBusy(true);
    try {
      if (mode === "approve") {
        const body = approvalBody(check, reason);
        if (body === null) {
          setError(blockReason ?? "校验补丁的摘要不完整，已拒绝提交批准。");
          return;
        }
        await api.post(`/api/v1/tasks/${encodeURIComponent(task.id)}/approve`, body);
      } else {
        await api.post(`/api/v1/tasks/${encodeURIComponent(task.id)}/reject`, {
          reason: reason.trim(),
        });
      }
      // The dialog is closed here explicitly: `close()` bails out while busy.
      setMode(null);
      setReason("");
      setError("");
      emitRunsChanged();
      onDone();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="rounded-xl border border-warning/40 bg-warning/[0.07] p-4">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 size-5 shrink-0 text-warning" aria-hidden />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-warning">这一步需要你决定</h2>
            <p className="mt-1 text-[12.5px] leading-5 text-muted-foreground">
              主机已经读出真实文件并算好
              diff。批准后任务会在目标主机上真实执行；驳回则不会对主机做任何改动。
            </p>
            {check.verified && (
              <div
                className={`mt-3 rounded-lg border px-3 py-2 ${blockReason ? "border-destructive/50 bg-destructive/[0.06]" : "border-primary/40 bg-primary/[0.05]"}`}
              >
                <p
                  className={`text-[12px] font-semibold ${blockReason ? "text-destructive" : "text-primary"}`}
                >
                  校验补丁 · 批准时同时提交 payload 与 result 摘要
                </p>
                <p className="mt-1 text-[11.5px] leading-5 text-muted-foreground">
                  批准请求会携带这两个摘要；它们必须与服务端逐字节一致，否则服务端不会执行。
                </p>
                {check.ok ? (
                  <dl className="mt-1.5 grid gap-1 font-mono text-[10.5px]">
                    <div className="min-w-0">
                      <dt className="inline text-muted-foreground/70">payload_sha256 </dt>
                      <dd className="inline break-all text-foreground/90">{check.payloadSha256}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="inline text-muted-foreground/70">result_sha256 </dt>
                      <dd className="inline break-all text-foreground/90">{check.resultSha256}</dd>
                    </div>
                  </dl>
                ) : null}
                {blockReason ? (
                  <p role="alert" className="mt-1.5 text-[12px] text-destructive">
                    {blockReason}
                  </p>
                ) : null}
              </div>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                size="sm"
                onClick={() => setMode("approve")}
                className="gap-1.5"
                disabled={blockReason !== null}
                title={blockReason ?? undefined}
              >
                <Check className="size-4" aria-hidden />
                批准执行
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setMode("reject")}
                className="gap-1.5 border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                <X className="size-4" aria-hidden />
                驳回
              </Button>
            </div>
          </div>
        </div>
      </div>

      <Dialog
        open={mode !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent className="max-w-md border-border bg-card">
          <DialogHeader>
            <DialogTitle className="text-base">
              {mode === "approve" ? "批准这次执行？" : "驳回这次执行？"}
            </DialogTitle>
            <DialogDescription className="text-[12.5px] leading-5">
              {mode === "approve"
                ? check.verified
                  ? "批准后将同时提交 payload_sha256 与 result_sha256 摘要；服务端核对一致后，任务才会在目标主机上按 diff 改写文件。"
                  : "批准后任务将立即在目标主机上真实执行：上面列出的文件会被按 diff 改写。请确认你已经看过差异。"
                : "驳回不会改动目标主机上的任何文件。请写清原因，它会记录在任务里。"}
            </DialogDescription>
          </DialogHeader>

          <label className="mt-1 grid gap-1.5 text-[12.5px]">
            <span className="text-muted-foreground">
              {mode === "approve" ? "备注（可选）" : "驳回原因（必填）"}
            </span>
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              rows={3}
              autoFocus
              aria-invalid={Boolean(error)}
              placeholder={
                mode === "approve"
                  ? "例如：已核对 diff，可以执行"
                  : "例如：基线文件已被其他变更覆盖"
              }
              className="w-full resize-y rounded-md border bg-background px-2.5 py-2 text-[13px] outline-none focus:shadow-glow"
            />
          </label>

          {error ? (
            <p role="alert" className="text-[12px] text-destructive">
              {error}
            </p>
          ) : null}

          <DialogFooter className="gap-2">
            <Button variant="outline" size="sm" onClick={close} disabled={busy}>
              取消
            </Button>
            <Button
              size="sm"
              variant={mode === "reject" ? "destructive" : "default"}
              onClick={() => void submit()}
              disabled={busy}
            >
              {busy ? "提交中…" : mode === "approve" ? "确认批准并执行" : "确认驳回"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------- result

function OutputBlock({ label, text }: { label: string; text: string }) {
  // CodeBlock owns the fold/scroll/copy behaviour now: one implementation of
  // "this text is too big for a page" instead of one per panel. The raw text is
  // passed through so the line/byte count in the summary is the real one.
  return <CodeBlock value={text} title={label} language="text" />;
}

function ResultPanel({ result }: { result: RunResult }) {
  const [open, setOpen] = useState(true);
  const error = explainError(result.error_code);
  const report = Array.isArray(result.change_report) ? result.change_report : [];
  const exitCode = typeof result.exit_code === "number" ? String(result.exit_code) : null;

  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <Terminal className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="text-sm font-medium">执行结果</span>
        <span className="flex flex-wrap items-center gap-1.5">
          <span
            className={`rounded border px-1.5 py-0.5 font-mono text-[11px] ${exitCode === "0" ? "border-success/40 text-success" : "border-destructive/40 text-destructive"}`}
          >
            exit {exitCode ?? "服务未提供"}
          </span>
          {result.status ? (
            <span className="rounded border border-border/70 bg-background/60 px-1.5 py-0.5 font-mono text-[11px]">
              {result.status}
            </span>
          ) : null}
        </span>
        <span className="ml-auto text-muted-foreground" aria-hidden>
          {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        </span>
      </button>

      {open ? (
        <div className="space-y-3 border-t p-3">
          {error ? (
            <div className="rounded-lg border border-destructive/40 bg-destructive/[0.07] px-3 py-2">
              <p className="text-[12.5px] leading-5 text-destructive">{error.message}</p>
              <p className="mt-1 font-mono text-[10.5px] text-destructive/70">{error.code}</p>
            </div>
          ) : null}

          {report.length > 0 ? (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full min-w-[420px] text-left text-[12px]">
                <thead className="bg-panel/50 text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-2.5 py-1.5 font-medium">
                      步骤
                    </th>
                    <th scope="col" className="px-2.5 py-1.5 font-medium">
                      动作
                    </th>
                    <th scope="col" className="px-2.5 py-1.5 font-medium">
                      状态
                    </th>
                    <th scope="col" className="px-2.5 py-1.5 font-medium">
                      exit
                    </th>
                    <th scope="col" className="px-2.5 py-1.5 font-medium">
                      输出
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {report.map((entry, index) => {
                    const code =
                      typeof entry.exit_code === "number" ? String(entry.exit_code) : null;
                    return (
                      <tr key={index}>
                        <td className="px-2.5 py-2 font-mono text-muted-foreground">
                          {entry.step ?? index + 1}
                        </td>
                        <td className="px-2.5 py-2 font-mono">{entry.action ?? "服务未提供"}</td>
                        <td className="px-2.5 py-2">{entry.status ?? "服务未提供"}</td>
                        <td
                          className={`px-2.5 py-2 font-mono ${code === "0" ? "text-success" : "text-destructive"}`}
                        >
                          {code ?? "—"}
                        </td>
                        <td className="min-w-[160px] px-2.5 py-2 font-mono text-[11.5px] text-muted-foreground">
                          {entry.output ? entry.output.slice(0, 400) : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-[12px] text-muted-foreground">服务没有提供逐步的执行报告。</p>
          )}

          <div className="grid gap-3 lg:grid-cols-2">
            <OutputBlock
              label="stdout"
              text={typeof result.stdout === "string" ? result.stdout : ""}
            />
            <OutputBlock
              label="stderr"
              text={typeof result.stderr === "string" ? result.stderr : ""}
            />
          </div>
          {typeof result.stdout !== "string" && typeof result.stderr !== "string" ? (
            <p className="text-[11px] text-muted-foreground/70">服务未提供输出内容。</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- banners

function StatusBanner({ task, previews }: { task: RunTaskDetail; previews: RunPreview[] }) {
  const info = stateInfo(task.state);

  if (task.state === "previewing") {
    return (
      <div
        className="flex items-start gap-3 rounded-xl border border-primary/40 bg-primary/[0.07] px-4 py-3"
        role="status"
      >
        <span
          aria-hidden
          className="mt-1.5 size-2 shrink-0 animate-pulse rounded-full bg-primary"
        />
        <p className="text-[12.5px] leading-5 text-muted-foreground">
          <strong className="font-semibold text-primary">主机正在读取真实文件并计算 diff</strong>
          ，任务尚未进入审批。这个页面会自动刷新，预览准备好后会出现批准按钮。
        </p>
      </div>
    );
  }

  if (task.state === "awaiting_approval" && previews.length === 0) {
    return (
      <div
        className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning/[0.07] px-4 py-3"
        role="status"
      >
        <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
        <p className="text-[12.5px] leading-5 text-muted-foreground">
          状态是待批准，但服务没有返回任何文件预览。看不到 diff
          就不应该批准，请先确认任务是否配置了预览。
        </p>
      </div>
    );
  }

  if (task.state === "failed") {
    const code = explainError(task.result?.error_code);
    return (
      <div
        className="flex items-start gap-3 rounded-xl border border-destructive/40 bg-destructive/[0.07] px-4 py-3"
        role="alert"
      >
        <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
        <div className="min-w-0">
          <p className="text-[12.5px] leading-5 text-destructive">
            {code ? code.message : "任务执行失败，下面是主机返回的结果。"}
          </p>
          {code ? (
            <p className="mt-0.5 font-mono text-[10.5px] text-destructive/70">{code.code}</p>
          ) : null}
        </div>
      </div>
    );
  }

  if (task.state === "succeeded") {
    return (
      <div
        className="flex items-start gap-3 rounded-xl border border-success/40 bg-success/[0.07] px-4 py-3"
        role="status"
      >
        <Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
        <p className="text-[12.5px] leading-5 text-muted-foreground">
          任务已经在目标主机上执行完成，下面是主机返回的结果。
        </p>
      </div>
    );
  }

  if (task.state === "queued" || task.state === "claimed") {
    return (
      <div className="flex items-start gap-3 rounded-xl border bg-card px-4 py-3" role="status">
        <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <p className="text-[12.5px] leading-5 text-muted-foreground">{info.hint}</p>
      </div>
    );
  }

  return null;
}

// ---------------------------------------------------------------- page
/**
 * Exported for the detail test: rendering the whole route would need a live
 * service, while this component is the whole page given a task payload.
 *
 * `embedded` renders the same detail inside an expanded row (the 执行记录 view
 * of /logs): no page scroll container, no back link, and a "收起" button instead.
 */
export function RunDetail({
  task,
  reload,
  embedded = false,
  onCollapse,
}: {
  task: RunTaskDetail;
  reload: () => void;
  embedded?: boolean;
  onCollapse?: (() => void) | undefined;
}) {
  const now = useNow(5000);
  const info = stateInfo(task.state);
  const tone = stateToneClass[info.tone];
  const updated = task.updated_at || task.created_at;
  const previews = Array.isArray(task.previews) ? task.previews : [];
  const totals = sumCounts(previews);

  return (
    <div className={embedded ? "bg-background/60" : "h-full overflow-auto"}>
      <div
        className={
          embedded ? "px-4 pb-5 pt-3" : "mx-auto w-full max-w-[1100px] px-4 pb-20 pt-4 sm:px-6"
        }
      >
        <div className="flex flex-wrap items-center gap-3">
          {embedded ? (
            <>
              <span className="text-[12px] font-semibold">执行步骤</span>
              <span className="font-mono text-[12px] text-muted-foreground">{task.id}</span>
              <CopyValue value={task.id} label="复制任务 ID" />
              <Link
                to="/runs/$id"
                params={{ id: task.id }}
                className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
              >
                <ExternalLink className="size-3" aria-hidden />
                独立页面
              </Link>
            </>
          ) : (
            <>
              <Link
                to="/runs"
                className="inline-flex items-center gap-1.5 text-[12px] text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                执行列表
              </Link>
              <span className="text-muted-foreground/40">/</span>
              <span className="font-mono text-[12px] text-muted-foreground">{task.id}</span>
              <CopyValue value={task.id} label="复制任务 ID" />
            </>
          )}
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={reload}
              className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <RefreshCw className="size-3" aria-hidden />
              刷新
            </button>
            {embedded && onCollapse ? (
              <button
                type="button"
                onClick={onCollapse}
                className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <ChevronDown className="size-3" aria-hidden />
                收起
              </button>
            ) : null}
          </div>
        </div>

        <header className="mt-3 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[12px] font-medium ${tone.text}`}
                style={{ borderColor: "color-mix(in oklab, currentColor 35%, transparent)" }}
              >
                <span aria-hidden className={`size-1.5 rounded-full ${tone.dot}`} />
                {info.label}
              </span>
              {task.previewed ? (
                <span className="rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary">
                  含预览
                </span>
              ) : null}
              {task.state ? null : (
                <span className="text-[11px] text-muted-foreground">状态缺失</span>
              )}
            </div>
            {embedded ? null : (
              <h1 className="mt-1.5 break-all font-mono text-lg font-semibold leading-6 sm:text-xl">
                {task.id}
              </h1>
            )}
          </div>
          <div className="text-right text-[11px] leading-5 text-muted-foreground">
            <div>更新 {sinceText(updated, now)}</div>
            <div>{absoluteTime(updated)}</div>
          </div>
        </header>

        <p className="mt-1 text-[12.5px] leading-5 text-muted-foreground">{info.hint}</p>

        <div className="mt-4 space-y-3">
          <StatusBanner task={task} previews={previews} />
          {task.state === "awaiting_approval" ? (
            <DecisionPanel task={task} onDone={reload} />
          ) : null}
        </div>

        <Section title="变更集" hint="这次会在目标主机上执行的动作">
          <ChangeSet task={task} />
        </Section>

        <Section
          title="文件变更"
          hint={previews.length > 0 ? `${previews.length} 个文件` : undefined}
          action={
            totals ? (
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                <span className="text-success">+{totals.added}</span> /{" "}
                <span className="text-destructive">−{totals.removed}</span>
              </span>
            ) : undefined
          }
        >
          <DiffViewer previews={previews} />
        </Section>

        {task.result ? (
          <Section title="执行结果">
            <ResultPanel result={task.result} />
          </Section>
        ) : (
          <Section title="执行结果">
            <div className="rounded-xl border border-dashed bg-card/40 px-4 py-6 text-center text-sm text-muted-foreground">
              任务还没有执行结果。批准并执行后，主机的 stdout / stderr 与逐步状态会出现在这里。
            </div>
          </Section>
        )}

        <dl className="mt-8 grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl border bg-card/60 p-4 sm:grid-cols-4">
          <Field label="创建" value={absoluteTime(task.created_at)} />
          <Field label="更新" value={absoluteTime(task.updated_at)} />
          <Field label="turn_id" value={task.turn_id} />
          <Field label="机器" value={runAssetId(task)} />
        </dl>
      </div>
    </div>
  );
}

export function RunDetailPage({ id }: { id: string }) {
  const [run, reload] = useRun(id);

  useEffect(() => {
    document.title = `执行 ${id} · OPS·AI`;
  }, [id]);

  if (run.status === "idle") {
    return (
      <div className="h-full overflow-auto px-4 py-6 sm:px-6">
        <div className="mx-auto max-w-[1100px]">
          <Notice>需要管理令牌。左侧输入令牌后自动加载。</Notice>
        </div>
      </div>
    );
  }

  if (run.status === "loading" || run.status === "error") {
    return (
      <div className="h-full overflow-auto px-4 py-6 sm:px-6">
        <div className="mx-auto max-w-[1100px]">
          <Link
            to="/runs"
            className="inline-flex items-center gap-1.5 text-[12px] text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            执行列表
          </Link>
          {run.status === "error" ? (
            <div className="mt-3">
              <Notice tone={run.unauthorized ? "error" : "warn"}>
                {run.unauthorized ? "令牌无效或已被拒绝：" : "读取失败："}
                {run.message}
              </Notice>
            </div>
          ) : (
            <div className="mt-3">
              <Notice>加载中…</Notice>
            </div>
          )}
        </div>
      </div>
    );
  }

  return <RunDetail task={run.data} reload={reload} />;
}
