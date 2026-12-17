import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, X, Loader2, Archive } from "lucide-react";
import { ChatComposer } from "@/components/ChatComposer";
import { Button } from "@/components/ui/button";
import { field } from "@/components/ConsoleShell";
import { Notice } from "@/components/Resource";
import { DangerConfirm } from "@/components/DangerConfirm";
import {
  AccountCardView,
  ApprovalCardView,
  QuestionCardView,
  SensitiveCardView,
  type AccountCard,
  type ApprovalCard,
  type QuestionCard,
  type SensitiveCard,
} from "@/components/InboxCards";
import { useService } from "@/lib/use-service";
import {
  cancelTurn,
  createConsoleRole,
  errorText,
  formatTime,
  readDocuments,
  readInbox,
  readModes,
  readAllRoles,
  readRoleModel,
  retireRole,
  readTurn,
  readTurns,
  saveRoleModel,
  sendMessage,
  updateRole,
  type Document,
  type Inbox,
  type Mode,
  type Role,
  type RoleModel,
  type Turn,
} from "@/lib/service";

// The service's turn states: queued, calling, waiting_tool, waiting_user,
// waiting_task, then one of the terminal ones. Anything not terminal is live,
// so a turn parked on an approval keeps polling until the card is answered.
const TERMINAL = new Set(["completed", "failed", "cancelled", "error", "rejected", "abandoned", "expired"]);
const isActive = (state: string) => !TERMINAL.has(state);

function stateLabel(state: string) {
  return (
    {
      queued: "排队中",
      running: "执行中",
      calling: "调用模型",
      waiting: "等待确认",
      waiting_tool: "等待工具",
      waiting_user: "等待确认",
      waiting_task: "等待任务",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
      error: "出错",
    }[state] ?? state
  );
}

/** A turn renders as: user bubble, then the assistant side with its step trail. */
function TurnView({ turn, onCancel }: { turn: Turn; onCancel: () => void }) {
  const active = isActive(turn.state);
  const text = turn.final_text || turn.messages?.map((m) => m.content).join("\n") || "";
  return (
    <>
      <div className="flex justify-end">
        <div className="max-w-[80%] rounded-lg rounded-br-sm bg-bubble px-3.5 py-2 text-sm text-bubble-foreground">
          {turn.prompt}
        </div>
      </div>
      <div className="flex gap-3">
        <div className="grid size-7 shrink-0 place-items-center rounded bg-secondary font-mono text-[10px] font-bold text-primary">
          {turn.role_id.slice(0, 3).toUpperCase()}
        </div>
        <div className="min-w-0 max-w-[85%] pt-1 text-sm leading-relaxed">
          <div className="whitespace-pre-wrap break-words">
            {text || (active ? <span className="text-muted-foreground">正在处理…</span> : <span className="text-muted-foreground">（没有文本输出）</span>)}
          </div>

          {turn.error_code && (
            <div className="mt-2 rounded border border-destructive/40 bg-destructive/5 px-2 py-1 font-mono text-[11px] text-destructive">
              {turn.error_code}
            </div>
          )}

          {turn.steps?.length > 0 && (
            <details className="mt-2 border-l-2 pl-3 text-xs" open={active}>
              <summary className="cursor-pointer text-muted-foreground">
                调用过程 · {turn.steps.length} 步 · {turn.model_steps} 次模型调用
              </summary>
              <ol className="mt-2 space-y-2">
                {turn.steps.map((step, index) => (
                  <li key={index} className="text-muted-foreground">
                    <span className="font-mono text-[11px] text-primary">{step.kind}</span>
                    {typeof step.text === "string" && step.text ? ` · ${step.text}` : ""}
                  </li>
                ))}
              </ol>
            </details>
          )}

          {(turn.questions?.length > 0 || turn.account_requests?.length > 0) && (
            <details className="mt-2 border-l-2 border-warning pl-3 text-xs" open>
              <summary className="cursor-pointer text-warning">
                待处理 · 问题 {turn.questions.length} · 账号申请 {turn.account_requests.length}
              </summary>
            </details>
          )}

          <div className="mt-2 flex items-center gap-2 text-[11px] text-muted-foreground">
            <span>
              本次模式 · <span className="font-mono">{turn.mode}</span>
            </span>
            <span>·</span>
            <span>{stateLabel(turn.state)}</span>
            <span>·</span>
            <span>{formatTime(turn.created_at)}</span>
            {active && (
              <button type="button" onClick={onCancel} className="ml-1 rounded border px-1.5 py-0.5 hover:bg-accent">
                终止
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

type Draft = { id: string; name: string; prompt: string; model: string; baseUrl: string; apiKey: string; enabled: boolean };

const emptyDraft: Draft = { id: "", name: "", prompt: "", model: "", baseUrl: "", apiKey: "", enabled: true };

/**
 * Archiving a role is not deletion: the service keeps conversations, turns and
 * audit rows, and refuses (409) while anything still depends on the role. That
 * refusal is shown verbatim so the operator knows exactly what to detach first.
 */
export function ArchiveRoleDialog({
  role,
  onClose,
  onArchived,
}: {
  role: Pick<Role, "id" | "name">;
  onClose: () => void;
  onArchived: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const confirm = async () => {
    setBusy(true);
    setError("");
    try {
      await retireRole(role.id);
      onArchived();
      onClose();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DangerConfirm
      title={`归档角色「${role.name}」？`}
      description="归档后该角色不再出现在角色切换列表里，也不能再接收新消息、新任务或渠道消息；历史对话、轮次和审计记录全部保留。"
      consequences={[
        "保留：历史对话与轮次、审计记录，仍可在日志里按角色查到",
        "隐藏：角色列表不再显示，不能再发送新消息或新建任务",
        "归档条件：没有未结束的轮次、没有绑定的渠道身份、没有启用中的定制任务引用它，否则服务会拒绝并说明缺哪一项",
      ]}
      confirmLabel="归档角色"
      busyLabel="归档中…"
      busy={busy}
      error={error}
      onCancel={onClose}
      onConfirm={() => void confirm()}
    />
  );
}

/**
 * Every role talks to its own provider. There is no "inherit the deployment
 * key" path in this dialog: a new role must bring base_url, model and api_key;
 * editing an existing role may leave the key empty, which keeps THAT role's
 * stored key (the request simply omits api_key). It never falls back to the
 * global key.
 */
export function RoleDialog({ draft, editing, existing, onClose, onSaved }: {
  draft: Draft;
  editing: boolean;
  existing: Role[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [value, setValue] = useState<Draft>(draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [archiveOpen, setArchiveOpen] = useState(false);
  // Read the edited role's own model config, not whichever role is active in
  // the chat: the avatar button can open any role.
  const current = useService<RoleModel | null>(
    () => (editing ? readRoleModel(draft.id) : Promise.resolve(null)),
    [editing, draft.id],
  );
  const loaded = current.status === "ready" ? current.data : null;
  const [hydrated, setHydrated] = useState(!editing);
  useEffect(() => {
    if (!editing || hydrated || current.status !== "ready") return;
    const data = current.data;
    if (data) {
      setValue((previous) => ({ ...previous, model: data.model ?? "", baseUrl: data.base_url ?? "", enabled: data.enabled }));
    }
    setHydrated(true);
  }, [editing, hydrated, current]);

  const keyConfigured = Boolean(loaded?.api_key_configured);
  const legacyInherit = loaded?.provider_mode === "inherit";

  const save = async () => {
    setError("");
    if (!value.name.trim()) return setError("请填写角色名称");
    if (!value.prompt.trim()) return setError("请填写提示词：它决定该角色每次调用模型时的行为");
    if (!editing && !/^[a-z0-9][a-z0-9_-]{1,31}$/.test(value.id)) {
      return setError("角色 ID 需为 2–32 位小写字母、数字、下划线或连字符，且以字母数字开头");
    }
    if (!editing && existing.some((role) => role.id === value.id)) {
      return setError(`角色 ID "${value.id}" 已存在`);
    }
    const baseUrl = value.baseUrl.trim();
    const modelName = value.model.trim();
    const apiKey = value.apiKey.trim();
    if (!baseUrl) return setError("请填写该角色的接口地址（base_url）");
    if (!/^https:\/\//i.test(baseUrl)) return setError("接口地址必须是 https:// 开头的公网地址");
    if (!modelName) return setError("请填写该角色使用的模型名称");
    if (!editing && !apiKey) return setError("请填写该角色自己的 API Key");
    if (editing && !apiKey && !keyConfigured && value.enabled) {
      return setError("该角色还没有自己的 API Key，请填写；不会使用全局 Key");
    }
    if (editing && !hydrated) return setError("正在读取该角色的模型配置，请稍候");
    setBusy(true);
    try {
      if (editing) {
        await updateRole(draft.id, { name: value.name.trim(), prompt: value.prompt });
        // Send the stored limits back unchanged: the endpoint replaces fields it
        // is given defaults for, and this dialog does not edit them.
        await saveRoleModel(draft.id, {
          provider_mode: "independent",
          enabled: value.enabled,
          model: modelName,
          base_url: baseUrl,
          ...(loaded ? {
            max_output_tokens: loaded.max_output_tokens,
            max_context_chars: loaded.max_context_chars,
            max_model_steps: loaded.max_model_steps,
            vision_enabled: loaded.vision_enabled,
          } : {}),
          // Empty = keep this role's own stored key. Never sent as "".
          ...(apiKey ? { api_key: apiKey } : {}),
        });
      } else {
        await createConsoleRole({
          id: value.id,
          name: value.name.trim(),
          model: { provider_mode: "independent", enabled: value.enabled, base_url: baseUrl, model: modelName, api_key: apiKey },
        });
        // The create endpoint commits the role and its provider atomically but
        // does not take the prompt; it is written right after.
        await updateRole(value.id, { prompt: value.prompt });
      }
      onSaved();
      onClose();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/90 p-4">
      <section role="dialog" aria-modal="true" aria-label={editing ? "角色配置" : "创建角色"} className="w-full max-w-lg rounded-md border bg-card p-5">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{editing ? "角色配置" : "创建角色"}</h2>
          <Button size="icon" variant="ghost" aria-label="关闭角色窗口" onClick={onClose}><X /></Button>
        </div>
        <div className="grid max-h-[70vh] gap-4 overflow-auto pr-1">
          {!editing && (
            <label className="grid gap-1 text-sm">
              角色 ID
              <input className={field} placeholder="sre / db-admin" value={value.id} onChange={(e) => setValue({ ...value, id: e.target.value.trim() })} />
              <span className="text-[11px] text-muted-foreground">用于接口和文件路径，创建后不可修改。</span>
            </label>
          )}
          <label className="grid gap-1 text-sm">
            角色名称
            <input className={field} value={value.name} onChange={(e) => setValue({ ...value, name: e.target.value })} />
          </label>
          <label className="grid gap-1 text-sm">
            提示词
            <textarea rows={5} className={field} placeholder="例如：始终用中文回答。先给证据，再给结论。" value={value.prompt} onChange={(e) => setValue({ ...value, prompt: e.target.value })} />
            <span className="text-[11px] text-muted-foreground">每轮都会发给模型，但不会改变权限：模式与名单才是权限来源。</span>
          </label>
          <div className="rounded-md border bg-muted/40 p-3">
            <div className="mb-2 flex items-center justify-between text-sm font-medium">
              模型接口（该角色独立）
              <label className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
                <input type="checkbox" checked={value.enabled} onChange={(e) => setValue({ ...value, enabled: e.target.checked })} />
                启用
              </label>
            </div>
            {editing && current.status === "loading" && <p className="mb-2 text-[11px] text-muted-foreground">正在读取该角色的模型配置…</p>}
            {editing && current.status === "error" && <p role="alert" className="mb-2 text-[11px] text-destructive">读取模型配置失败：{current.message}</p>}
            {legacyInherit && (
              <p className="mb-2 rounded border border-warning/40 px-2 py-1 text-[11px] text-warning">
                该角色是旧版“继承全局”配置。保存后改为独立接口，需要填写它自己的接口地址、模型与 API Key。
              </p>
            )}
            <div className="grid gap-2">
              <label className="grid gap-1 text-xs text-muted-foreground">
                接口地址 base_url
                <input aria-label="接口地址" className={field} placeholder="https://api.example.com/v1" value={value.baseUrl} onChange={(e) => setValue({ ...value, baseUrl: e.target.value })} />
              </label>
              <label className="grid gap-1 text-xs text-muted-foreground">
                模型 model
                <input aria-label="模型名称" className={field} placeholder="例如 gpt-4o-mini" value={value.model} onChange={(e) => setValue({ ...value, model: e.target.value })} />
              </label>
              <label className="grid gap-1 text-xs text-muted-foreground">
                API Key
                <input aria-label="API Key" type="password" autoComplete="off" className={field}
                  placeholder={editing ? (keyConfigured ? "留空保留该角色已保存的 Key" : "该角色尚未保存 Key，请填写") : "该角色自己的 API Key（必填）"}
                  value={value.apiKey} onChange={(e) => setValue({ ...value, apiKey: e.target.value })} />
              </label>
              <span className="text-[11px] text-muted-foreground">
                {editing
                  ? `该角色 Key：${keyConfigured ? "已保存（只写入服务端，不回显）" : "未保存"}。不会继承全局接口或全局 Key。`
                  : "Key 只写入服务端，不回显；不会继承全局接口或全局 Key。"}
              </span>
            </div>
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            {editing && (
              <Button
                variant="outline"
                className="mr-auto border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setArchiveOpen(true)}
              >
                <Archive />
                归档角色…
              </Button>
            )}
            <Button variant="outline" onClick={onClose}>取消</Button>
            <Button onClick={save} disabled={busy}>{busy ? "保存中…" : editing ? "保存配置" : "创建角色"}</Button>
          </div>
        </div>
      </section>
      {archiveOpen && (
        <ArchiveRoleDialog
          role={{ id: draft.id, name: value.name.trim() || draft.name || draft.id }}
          onClose={() => setArchiveOpen(false)}
          onArchived={onSaved}
        />
      )}
    </div>
  );
}

export function ChatPanel() {
  const roles = useService<Role[]>(readAllRoles, [], { pollMs: 20000 });
  const modes = useService<Mode[]>(readModes);
  const documents = useService<Document[]>(readDocuments);

  const [activeId, setActiveId] = useState("");
  const [modeId, setModeId] = useState("");
  const [input, setInput] = useState("");
  const [dialog, setDialog] = useState<{ draft: Draft; editing: boolean } | null>(null);
  const [archiving, setArchiving] = useState<Role | null>(null);
  const [sendError, setSendError] = useState("");
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  const allRoles = roles.status === "ready" ? roles.data : [];
  const roleList = allRoles.filter((role) => !role.retired_at);
  const archivedRoles = allRoles.filter((role) => role.retired_at);

  // Default selection follows the data: first live role, first mode.
  useEffect(() => {
    if (!roleList.length) return;
    if (!activeId || !roleList.some((role) => role.id === activeId)) {
      setActiveId(roleList[0]?.id ?? "");
    }
  }, [roleList, activeId]);

  useEffect(() => {
    if (modeId || modes.status !== "ready") return;
    const first = modes.data[0];
    if (first) setModeId(first.id);
  }, [modes, modeId]);

  const active = roleList.find((role) => role.id === activeId) ?? null;
  const model = useService(() => (active ? readRoleModel(active.id) : Promise.resolve(null)), [active?.id]);

  // One turn list per role, refreshed while anything is still moving.
  const [turns, setTurns] = useState<Turn[]>([]);
  const [turnsError, setTurnsError] = useState("");
  const [turnLoading, setTurnLoading] = useState(false);

  const busy = turns.some((turn) => isActive(turn.state));

  useEffect(() => {
    if (!active) {
      setTurns([]);
      return;
    }
    let alive = true;
    setTurnLoading(true);
    readTurns(active.id, 30)
      .then((rows) => {
        if (alive) {
          setTurns([...rows].sort((a, b) => a.seq - b.seq));
          setTurnsError("");
        }
      })
      .catch((problem) => alive && setTurnsError(errorText(problem)))
      .finally(() => alive && setTurnLoading(false));
    return () => {
      alive = false;
    };
  }, [active?.id]);

  // Poll only the turns that are still running, so a quiet console is quiet.
  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(async () => {
      const live = turns.filter((turn) => isActive(turn.state));
      const updated = await Promise.all(
        live.map((turn) => readTurn(turn.id).catch(() => null)),
      );
      setTurns((current) =>
        current.map((turn) => updated.find((next) => next?.id === turn.id) ?? turn),
      );
    }, 2000);
    return () => window.clearInterval(timer);
  }, [busy, turns]);

  // Confirmation cards live in the chat, next to the turn that raised them.
  // There is no separate inbox page: the operator decides where the model
  // stopped. Polled only while a token is present (useService handles that).
  const inbox = useService<Inbox>(readInbox, [], { pollMs: 5000 });
  const cards = useMemo(() => {
    const empty = { approvals: [] as ApprovalCard[], questions: [] as QuestionCard[], accounts: [] as AccountCard[], hits: [] as SensitiveCard[] };
    if (inbox.status !== "ready") return { all: empty, mine: empty, perRole: {} as Record<string, number> };
    const data = inbox.data;
    const all = {
      approvals: data.approvals as unknown as ApprovalCard[],
      questions: data.questions as unknown as QuestionCard[],
      accounts: data.account_requests as unknown as AccountCard[],
      hits: data.sensitive_hits as unknown as SensitiveCard[],
    };
    const myTurns = new Set(turns.map((turn) => turn.id));
    const liveRoles = new Set(roleList.map((role) => role.id));
    // Mine = raised by the active role. Items no live role can claim (a
    // retired role, or a sensitive hit whose turn is not loaded here) are shown
    // too, so removing the inbox page cannot hide a pending decision.
    const mine = (roleId: string | null | undefined, turnId: string | null | undefined) =>
      Boolean(active) && (roleId === active?.id || (turnId ? myTurns.has(turnId) : false) || !roleId || !liveRoles.has(roleId));
    const perRole: Record<string, number> = {};
    const count = (roleId: string | null | undefined) => {
      if (roleId) perRole[roleId] = (perRole[roleId] ?? 0) + 1;
    };
    all.approvals.forEach((card) => count(card.role_id));
    all.questions.forEach((card) => count(card.role_id));
    all.accounts.forEach((card) => count(card.role_id));
    return {
      all,
      perRole,
      mine: {
        approvals: all.approvals.filter((card) => mine(card.role_id, card.turn_id)),
        questions: all.questions.filter((card) => mine(card.role_id, card.turn_id)),
        accounts: all.accounts.filter((card) => mine(card.role_id, card.turn_id)),
        hits: all.hits.filter((card) => mine(null, card.turn_id ?? null)),
      },
    };
  }, [inbox, turns, active, roleList]);

  const refreshAfterDecision = () => {
    void inbox.reload();
    const live = turns.filter((turn) => isActive(turn.state));
    void Promise.all(live.map((turn) => readTurn(turn.id).catch(() => null))).then((updated) =>
      setTurns((current) => current.map((turn) => updated.find((next) => next?.id === turn.id) ?? turn)),
    );
  };

  const cardsFor = (turnId: string | null) => {
    const match = (id: string | null | undefined) => (turnId === null ? !id || !turns.some((turn) => turn.id === id) : id === turnId);
    return [
      ...cards.mine.approvals.filter((card) => match(card.turn_id)).map((card) => <ApprovalCardView key={`a-${card.task_id}`} card={card} onDone={refreshAfterDecision} />),
      ...cards.mine.accounts.filter((card) => match(card.turn_id)).map((card) => <AccountCardView key={`r-${card.request_id}`} card={card} onDone={refreshAfterDecision} />),
      ...cards.mine.questions.filter((card) => match(card.turn_id)).map((card) => <QuestionCardView key={`q-${card.question_id}`} card={card} onDone={refreshAfterDecision} />),
      ...cards.mine.hits.filter((card) => match(card.turn_id ?? null)).map((card) => <SensitiveCardView key={`s-${card.hit_id}`} card={card} onDone={refreshAfterDecision} />),
    ];
  };

  useEffect(() => {
    const node = scroller.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [turns.length, busy]);

  const activeModeLabel = useMemo(
    () => (modes.status === "ready" ? modes.data.find((mode) => mode.id === modeId)?.name ?? modeId : modeId),
    [modes, modeId],
  );

  const contexts = useMemo(() => {
    if (!active || documents.status !== "ready") return [];
    return documents.data.filter((doc) => (doc.roles ?? []).includes(active.id));
  }, [active, documents]);

  const send = async () => {
    const text = input.trim();
    if (!text || !active || busy) return;
    setSendError("");
    setSending(true);
    try {
      const response = await sendMessage(active.id, {
        text,
        mode: modeId || "readonly",
        idempotency_key: `web-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      });
      setInput("");
      const created = await readTurn(response.turn_id).catch(() => null);
      if (created) {
        setTurns((current) => [...current, created].sort((a, b) => a.seq - b.seq));
      }
      void roles.reload();
    } catch (problem) {
      setSendError(errorText(problem));
    } finally {
      setSending(false);
    }
  };

  const stop = async (turn: Turn) => {
    try {
      await cancelTurn(turn.id);
      const next = await readTurn(turn.id).catch(() => null);
      if (next) setTurns((current) => current.map((item) => (item.id === next.id ? next : item)));
    } catch (problem) {
      setSendError(errorText(problem));
    }
  };

  const openCreate = () => setDialog({ draft: emptyDraft, editing: false });
  // The dialog reads the edited role's own model config itself; seeding it
  // from the active role's config would show another role's provider.
  const openEdit = (role: Role) =>
    setDialog({
      draft: { ...emptyDraft, id: role.id, name: role.name, prompt: role.prompt ?? "" },
      editing: true,
    });

  return (
    <div className="flex h-full">
      {dialog && (
        <RoleDialog
          draft={dialog.draft}
          editing={dialog.editing}
          existing={allRoles}
          onClose={() => setDialog(null)}
          onSaved={() => {
            void roles.reload();
            void model.reload();
          }}
        />
      )}
      {archiving && (
        <ArchiveRoleDialog
          role={archiving}
          onClose={() => setArchiving(null)}
          onArchived={() => {
            void roles.reload();
            void model.reload();
          }}
        />
      )}

      <aside className="flex w-36 shrink-0 flex-col border-r bg-panel xl:w-44">
        <div className="flex items-center justify-between px-3 pt-3 pb-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">角色</span>
          <Button size="icon" variant="ghost" className="size-7" onClick={openCreate} aria-label="新建角色"><Plus className="size-4" /></Button>
        </div>
        <div className="flex-1 space-y-1 overflow-auto px-2">
          {roles.status === "loading" && <p className="px-2 py-2 text-xs text-muted-foreground">加载中…</p>}
          {roles.status === "error" && <p className="px-2 py-2 text-xs text-destructive">{roles.message}</p>}
          {roleList.map((role) => (
            <div key={role.id} className={`flex w-full items-center gap-2 rounded-md px-2 py-2 transition-colors ${role.id === activeId ? "bg-accent shadow-glow" : "hover:bg-accent/50"}`}>
              <button type="button" aria-label={`${role.name} 角色配置`} title="角色配置" onClick={() => openEdit(role)} className="relative grid size-8 shrink-0 place-items-center rounded-md bg-secondary font-mono text-[10px] font-bold text-primary hover:ring-2 hover:ring-primary">
                {role.id.slice(0, 3).toUpperCase()}
                <span className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-panel ${role.has_prompt ? "bg-success" : "bg-muted-foreground"}`} />
              </button>
              <button type="button" onClick={() => setActiveId(role.id)} className="min-w-0 flex-1 text-left">
                <div className="truncate text-sm font-medium">{role.name}</div>
                <div className="truncate text-[11px] text-muted-foreground">{role.has_prompt ? "已配置提示词" : "未配置提示词"}</div>
              </button>
              {(cards.perRole[role.id] ?? 0) > 0 && (
                <span title="待确认事项" className="rounded-full bg-warning px-1.5 py-0.5 font-mono text-[10px] font-bold text-background">
                  {cards.perRole[role.id]}
                </span>
              )}
              <button
                type="button"
                aria-label={`归档角色 ${role.name}`}
                title="归档角色（历史保留，可再查）"
                onClick={() => setArchiving(role)}
                className="grid size-6 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground/50 hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <Archive className="size-3.5" aria-hidden />
              </button>
            </div>
          ))}
          {roles.status === "ready" && roleList.length === 0 && (
            <p className="px-2 py-2 text-xs text-muted-foreground">还没有角色，点上方 + 创建。</p>
          )}
          {archivedRoles.length > 0 && (
            <div className="mt-3 border-t px-1 pt-2">
              <div className="mb-1 px-1 text-[11px] font-medium text-muted-foreground">
                已归档 · {archivedRoles.length}
                <span className="ml-1 font-normal">历史保留</span>
              </div>
              <ul className="space-y-0.5">
                {archivedRoles.map((role) => (
                  <li
                    key={role.id}
                    title={`${role.name}（${role.id}）已归档，不能再接收新消息`}
                    className="flex items-center gap-1.5 px-1 py-0.5 text-[11px] text-muted-foreground"
                  >
                    <Archive className="size-3 shrink-0" aria-hidden />
                    <span className="truncate">{role.name}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col bg-grid">
        {!active ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <Notice>{roles.status === "ready" ? "请先创建一个角色，再开始对话。" : "正在读取角色…"}</Notice>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b bg-background/80 px-4 py-3">
              <span className="font-semibold">{active.name}</span>
              <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{active.id}</span>
              {model.status === "ready" && model.data && (
                <span className={`text-xs ${model.data.enabled ? "text-success" : "text-warning"}`}>
                  ● {model.data.enabled
                    ? `${model.data.model || "未配置模型"}${model.data.provider_mode === "independent" ? "" : " · 待改为独立接口"}`
                    : "模型已禁用"}
                </span>
              )}
              {turns.length > 0 && (
                <span className="ml-auto text-[11px] text-muted-foreground">历史 {turns.length} 轮</span>
              )}
            </div>

            {contexts.length > 0 && (
              <details className="border-b bg-panel px-4 py-2 text-xs">
                <summary className="cursor-pointer text-muted-foreground">文档上下文 · {contexts.length}</summary>
                <div className="mt-2 space-y-3">
                  {contexts.map((doc) => (
                    <div key={doc.id}>
                      <div className="break-all font-medium">
                        {doc.name} · {doc.readable ? "可读" : "不可读"} / {doc.writable ? "可写" : "不可写"}
                      </div>
                      <p className="mt-1 break-words text-muted-foreground">Trigger：{doc.trigger || "未配置"}</p>
                    </div>
                  ))}
                </div>
              </details>
            )}

            <div ref={scroller} className="flex-1 space-y-5 overflow-auto px-4 py-5">
              {turnLoading && <p className="text-center text-xs text-muted-foreground">正在读取历史…</p>}
              {turnsError && <p className="text-center text-xs text-destructive">{turnsError}</p>}
              {!turnLoading && !turnsError && turns.length === 0 && (
                <div className="flex h-full items-center justify-center">
                  <Notice>还没有对话。在下方输入指令开始。</Notice>
                </div>
              )}
              {turns.map((turn) => {
                const pending = cardsFor(turn.id);
                return (
                  <div key={turn.id} className="space-y-5">
                    <TurnView turn={turn} onCancel={() => void stop(turn)} />
                    {pending.length > 0 && (
                      <div className="ml-10 space-y-3" aria-label="本轮待确认">{pending}</div>
                    )}
                  </div>
                );
              })}
              {(() => {
                // Cards of this role whose turn is older than the 30 loaded.
                const orphan = cardsFor(null);
                return orphan.length > 0 ? (
                  <div className="space-y-3" aria-label="其他待确认">
                    <p className="text-xs text-muted-foreground">更早对话的待确认事项 · {orphan.length}</p>
                    {orphan}
                  </div>
                ) : null;
              })()}
            </div>

            <div className="border-t bg-background/80 p-3">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                  本轮模式
                  <select aria-label="本轮模式" className={`${field} w-auto max-w-48`} disabled={busy} value={modeId} onChange={(e) => setModeId(e.target.value)}>
                    {modes.status === "ready" && modes.data.map((mode) => (
                      <option key={mode.id} value={mode.id}>{mode.name}</option>
                    ))}
                  </select>
                </label>
                {busy && <span className="flex items-center gap-1 text-xs text-primary"><Loader2 className="size-3 animate-spin" />执行中</span>}
                {sendError && <span className="text-xs text-destructive">{sendError}</span>}
              </div>
              <ChatComposer input={input} onInput={setInput} running={busy || sending} onSend={() => void send()} onStop={() => turns.filter((turn) => isActive(turn.state)).forEach((turn) => void stop(turn))} roleName={active.name} />
              <div className="mt-1 text-[11px] text-muted-foreground">当前模式：{activeModeLabel}</div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
