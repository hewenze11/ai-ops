// The four pauses the engine can stop on, rendered as cards.
//
// They share one component because they share one meaning to the operator:
// "the model stopped and wants my decision". They do NOT share one answer
// shape, and that difference is the point of this file — each card sends
// exactly the body its endpoint validates, so a wrong-shaped decision fails
// loudly at the API instead of being silently coerced in the UI.

import { useState } from "react";
import { AlertTriangle, Check, HelpCircle, KeyRound, ShieldAlert, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/CodeBlock";
import { jsonText } from "@/lib/code-text";
import { field } from "@/components/ConsoleShell";
import {
  answerAccountRequest,
  answerQuestion,
  approveTask,
  errorText,
  formatTime,
  rejectTask,
  unlockSensitiveHit,
  type RunPreview,
} from "@/lib/service";
import { approvalBody, checkVerifiedPatch } from "@/lib/verified-patch";

export type ApprovalCard = {
  kind: "approval";
  task_id: string;
  turn_id: string | null;
  asset_id: string | null;
  asset_name: string | null;
  role_id: string | null;
  role_name: string | null;
  run_as: string | null;
  mode: string | null;
  steps: { action?: string; program?: string; args?: string[]; params?: Record<string, unknown>; timeout_seconds?: number }[];
  payload_sha256?: string | null;
  previews?: RunPreview[] | null | undefined;
  reason: string;
  prompt: string | null;
  caller: string | null;
  created_at: number;
  command?: string | null;
};

export type QuestionCard = {
  kind: "question";
  question_id: string;
  turn_id: string;
  role_id: string;
  role_name: string | null;
  question: string;
  options: { id: string; label: string; description?: string }[];
  created_at: number;
};

export type AccountCard = {
  kind: "account_request";
  request_id: string;
  turn_id: string;
  role_id: string | null;
  role_name: string | null;
  asset_id: string;
  asset_name: string | null;
  username: string;
  reason: string;
  mode: string | null;
  revision: number;
  created_at: number;
};

export type SensitiveCard = {
  kind?: string;
  // The service keys hits by `hit_id`; `id` was never on the wire and the card
  // silently rendered an empty path because of it.
  hit_id: string;
  turn_id?: string | null;
  task_id?: string | null;
  asset_id?: string | null;
  asset_name?: string | null;
  path?: string;
  rule_ids?: string[];
  baseline_version?: string | null;
  unlock_scope?: string;
  expires_in_seconds?: number;
  created_at?: number;
  [key: string]: unknown;
};

function Shell({ icon, title, subtitle, tone, children }: {
  icon: React.ReactNode;
  title: string;
  subtitle: string;
  tone: "warn" | "info" | "danger";
  children: React.ReactNode;
}) {
  const border = tone === "danger" ? "border-destructive/50" : tone === "warn" ? "border-warning/50" : "border-border";
  return (
    <div className={`rounded-md border ${border} bg-card`}>
      <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-2 text-xs">
        <span className="text-primary">{icon}</span>
        <span className="font-medium">{title}</span>
        <span className="text-muted-foreground">{subtitle}</span>
      </div>
      <div className="px-3 py-3">{children}</div>
    </div>
  );
}

/** Gate 3/4: a change set waiting for a human. */
export function ApprovalCardView({ card, onDone }: { card: ApprovalCard; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState("");

  const check = checkVerifiedPatch({
    steps: card.steps,
    payloadSha256: card.payload_sha256,
    previews: card.previews,
  });
  const blockReason = check.verified && !check.ok ? check.problem : null;

  const act = async (kind: "approve" | "reject") => {
    setError("");
    if (kind === "approve" && blockReason) {
      setError(blockReason);
      return;
    }
    const body = kind === "approve" ? approvalBody(check) : null;
    if (kind === "approve" && body === null) {
      setError("校验补丁的摘要不完整，已拒绝提交批准。");
      return;
    }
    setBusy(kind);
    try {
      if (kind === "approve") await approveTask(card.task_id, body ?? {});
      else await rejectTask(card.task_id, reason.trim() || "rejected by operator");
      onDone();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Shell
      icon={<ShieldAlert className="size-3.5" />}
      title={`命令审批 · ${card.asset_name || card.asset_id || "未知资产"}`}
      subtitle={`${card.role_name || card.role_id || "—"} · ${card.mode ?? "—"} · ${formatTime(card.created_at)}`}
      tone="warn"
    >
      {card.prompt && <p className="mb-2 text-xs text-muted-foreground">原指令：{card.prompt}</p>}

      <div className="space-y-2">
        {card.steps.length > 0 ? (
          card.steps.map((step, index) => (
            <div key={index} className="rounded border bg-background p-2 font-mono text-xs">
              <div className="flex flex-wrap gap-2 text-muted-foreground">
                <span>#{index + 1}</span>
                {step.action && <span className="text-primary">{step.action}</span>}
                {step.timeout_seconds && <span>超时 {step.timeout_seconds}s</span>}
              </div>
              <div className="mt-1 break-all">
                $ {step.program} {(step.args ?? []).join(" ")}
              </div>
              {step.params && Object.keys(step.params).length > 0 && (
                <div className="mt-1">
                  <CodeBlock value={jsonText(step.params)} title={`第 ${index + 1} 步参数`} language="JSON" />
                </div>
              )}
            </div>
          ))
        ) : (
          <div className="rounded border bg-background p-2 font-mono text-xs break-all">$ {card.command || "（无命令内容）"}</div>
        )}
      </div>

      {card.run_as && <p className="mt-2 text-xs text-muted-foreground">执行账号：<span className="font-mono">{card.run_as}</span></p>}
      {card.reason && <p className="mt-1 text-xs text-muted-foreground">模型说明：{card.reason}</p>}
      {!check.verified && card.payload_sha256 && (
        <p className="mt-1 break-all font-mono text-[10px] text-muted-foreground">摘要 {card.payload_sha256}</p>
      )}

      {check.verified && (
        <div
          className={`mt-2 rounded border p-2 text-xs ${check.ok ? "border-primary/40 bg-primary/[0.04]" : "border-destructive/50 bg-destructive/[0.06]"}`}
        >
          <p className={`font-medium ${check.ok ? "text-primary" : "text-destructive"}`}>
            校验补丁 · 批准时同时提交 payload 与 result 摘要
          </p>
          {check.ok ? (
            <dl className="mt-1 space-y-1 font-mono text-[10px] text-muted-foreground">
              <div>
                <dt className="inline text-muted-foreground/70">payload_sha256 </dt>
                <dd className="inline break-all text-foreground/90">{check.payloadSha256}</dd>
              </div>
              <div>
                <dt className="inline text-muted-foreground/70">result_sha256 </dt>
                <dd className="inline break-all text-foreground/90">{check.resultSha256}</dd>
              </div>
            </dl>
          ) : (
            <p role="alert" className="mt-1 text-destructive">
              {check.problem}
            </p>
          )}
        </div>
      )}

      <label className="mt-3 grid gap-1 text-xs text-muted-foreground">
        拒绝理由（会原文交给模型，让它知道为什么不批）
        <input className={field} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="可选" />
      </label>

      {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}

      <div className="mt-3 flex gap-2">
        <Button
          size="sm"
          onClick={() => void act("approve")}
          disabled={busy !== null || blockReason !== null}
          title={blockReason ?? undefined}
        >
          <Check className="size-3" />{busy === "approve" ? "提交中…" : "批准执行"}
        </Button>
        <Button size="sm" variant="outline" onClick={() => void act("reject")} disabled={busy !== null}>
          <X className="size-3" />{busy === "reject" ? "提交中…" : "拒绝"}
        </Button>
      </div>
    </Shell>
  );
}

/** ask_user: a business decision, not an authority decision. */
export function QuestionCardView({ card, onDone }: { card: QuestionCard; onDone: () => void }) {
  const [other, setOther] = useState("");
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (optionId: string) => {
    setError("");
    if (optionId === "other" && !other.trim()) return setError("选择“其他”时必须填写内容");
    setBusy(true);
    try {
      await answerQuestion(card.turn_id, card.question_id, {
        option_id: optionId,
        ...(optionId === "other" ? { text: other.trim() } : {}),
      });
      onDone();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell
      icon={<HelpCircle className="size-3.5" />}
      title={`待回答问题 · ${card.role_name || card.role_id}`}
      subtitle={formatTime(card.created_at)}
      tone="info"
    >
      <p className="text-sm">{card.question}</p>
      <div className="mt-3 grid gap-2">
        {card.options.map((option) => (
          <label key={option.id} className={`flex cursor-pointer items-start gap-2 rounded border p-2 text-sm ${choice === option.id ? "border-primary bg-accent/40" : ""}`}>
            <input type="radio" name={card.question_id} className="mt-1" checked={choice === option.id} onChange={() => setChoice(option.id)} />
            <span className="min-w-0">
              <span className="font-medium">{option.label}</span>
              {option.description && <span className="ml-2 text-xs text-muted-foreground">{option.description}</span>}
            </span>
          </label>
        ))}
      </div>
      <label className="mt-2 grid gap-1 text-xs text-muted-foreground">
        其他（选择“其他”时必填）
        <input className={field} value={other} onChange={(event) => { setOther(event.target.value); setChoice("other"); }} />
      </label>
      {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
      <div className="mt-3">
        <Button size="sm" disabled={busy || (choice !== "other" && !choice)} onClick={() => void submit(choice)}>
          <Check className="size-3" />{busy ? "提交中…" : "提交回答"}
        </Button>
      </div>
    </Shell>
  );
}

/** request_execution_account: authority, per turn, revision-pinned. */
export function AccountCardView({ card, onDone }: { card: AccountCard; onDone: () => void }) {
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState("");

  const act = async (decision: "approve" | "reject") => {
    setError("");
    setBusy(decision);
    try {
      // The revision must match the one the request was raised under: granting
      // authority against a stale revision would authorise the wrong turn.
      await answerAccountRequest(card.turn_id, card.request_id, { decision, revision: card.revision });
      onDone();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Shell
      icon={<KeyRound className="size-3.5" />}
      title={`账号申请 · ${card.asset_name || card.asset_id}`}
      subtitle={`${card.role_name || card.role_id || "—"} · 模式 ${card.mode ?? "—"} · ${formatTime(card.created_at)}`}
      tone="warn"
    >
      <p className="text-sm">
        模型请求以 <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-xs">{card.username}</span> 身份在这一轮里执行操作。
      </p>
      <p className="mt-2 text-xs text-muted-foreground">理由：{card.reason || "未说明"}</p>
      <p className="mt-1 font-mono text-[11px] text-muted-foreground">授权修订号 {card.revision}</p>
      {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
      <div className="mt-3 flex gap-2">
        <Button size="sm" onClick={() => void act("approve")} disabled={busy !== null}>
          <Check className="size-3" />{busy === "approve" ? "提交中…" : "批准"}
        </Button>
        <Button size="sm" variant="outline" onClick={() => void act("reject")} disabled={busy !== null}>
          <X className="size-3" />{busy === "reject" ? "提交中…" : "拒绝"}
        </Button>
      </div>
    </Shell>
  );
}

/** §51.4: a masked read the operator may want to see. */
/** §51.4: a masked read the operator may want to see. */
export function SensitiveCardView({ card, onDone }: { card: SensitiveCard; onDone: () => void }) {
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [granted, setGranted] = useState(false);

  const path = String(card.path ?? "");

  const unlock = async () => {
    setError("");
    setBusy(true);
    try {
      // Typing the path back is a speed bump against a stray click, not
      // authentication: the reveal is a separate audited action.
      await unlockSensitiveHit(card.hit_id);
      setGranted(true);
      onDone();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell
      icon={<AlertTriangle className="size-3.5" />}
      title={`敏感命中 · ${card.asset_name || card.asset_id || "未知资产"}`}
      subtitle={card.created_at ? formatTime(card.created_at) : ""}
      tone="danger"
    >
      <p className="break-all font-mono text-xs">{path || card.hit_id}</p>
      {card.rule_ids && card.rule_ids.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">命中规则 {card.rule_ids.join(", ")} · 基线 {card.baseline_version ?? "—"}</p>
      )}
      {card.unlock_scope && <p className="mt-1 text-xs text-muted-foreground">{card.unlock_scope}</p>}
      <p className="mt-1 text-xs text-muted-foreground">
        模型只看到了脱敏后的内容。解锁只授权一次重读，结果只给你看，不会再进模型上下文。
      </p>
      {granted ? (
        <p className="mt-2 text-xs text-success">已授权一次重读。</p>
      ) : (
        <>
          <label className="mt-2 grid gap-1 text-xs text-muted-foreground">
            输入文件路径确认
            <input className={field} value={confirm} onChange={(event) => setConfirm(event.target.value)} placeholder={path} />
          </label>
          {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
          <div className="mt-3">
            <Button size="sm" variant="destructive" disabled={busy || (path !== "" && confirm.trim() !== path)} onClick={() => void unlock()}>
              <Check className="size-3" />{busy ? "提交中…" : "解锁一次重读"}
            </Button>
          </div>
        </>
      )}
    </Shell>
  );
}
