import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { getToken, setToken } from "../lib/api";
import { readOverview, readRuntimeModel, type Overview } from "../lib/service";
import { useService } from "../lib/use-service";
import { ChatPanel } from "./ChatPanel";

const tabs = [
  { to: "/machines", label: "机器" },
  { to: "/credentials", label: "凭证" },
  { to: "/logs", label: "日志" },
  { to: "/skills", label: "Skills" },
  { to: "/tasks", label: "定制任务" },
  { to: "/runs", label: "执行" },
  { to: "/documents", label: "文档" },
  { to: "/advanced", label: "高级" },
] as const;

/**
 * The service answers nothing without an admin token, so the token is a gate
 * rather than a setting hidden in a menu: the shell shows what is missing and
 * accepts the token inline.
 */
function TokenGate() {
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLInputElement>(null);

  return (
    <div className="flex h-full items-center justify-center bg-grid p-6">
      <div className="w-full max-w-md rounded-lg border bg-card p-6">
        <h2 className="font-mono text-lg font-bold">
          OPS<span className="text-primary">·AI</span>
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          需要管理令牌才能读取数据。令牌只保存在本浏览器，每次请求放在 Authorization 头里发给本机服务。
        </p>
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (draft.trim()) setToken(draft.trim());
          }}
        >
          <input
            ref={input}
            type="password"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="粘贴 admin token"
            autoFocus
            className="w-full rounded-md border bg-background px-3 py-2 font-mono text-sm outline-none focus:shadow-glow"
          />
          <button type="submit" disabled={!draft.trim()}
            className="w-full rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
            连接服务
          </button>
        </form>
        <p className="mt-3 text-xs text-muted-foreground">
          令牌文件在服务器的安装目录下，默认是 <code className="font-mono">/opt/ai-ops/secrets/admin_token</code>；安装时用 <code className="font-mono">--dir</code> 指定过目录的，在该目录的 <code className="font-mono">secrets/admin_token</code>。
        </p>
      </div>
    </div>
  );
}

function ConnectionBadge() {
  const [token, setTokenState] = useState(() => getToken());
  useEffect(() => {
    const timer = window.setInterval(() => setTokenState(getToken()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const overview = useService<Overview>(readOverview, [], { pollMs: 15000 });
  const runtime = useService(readRuntimeModel, [], { pollMs: 30000 });

  if (!token) {
    return <span className="font-mono text-xs font-normal text-destructive">● 未连接</span>;
  }
  if (overview.status === "error") {
    const text = overview.unauthorized ? "令牌无效" : "服务异常";
    return <span className="font-mono text-xs font-normal text-destructive">● {text}</span>;
  }
  if (overview.status !== "ready") {
    return <span className="font-mono text-xs font-normal text-muted-foreground">● 连接中…</span>;
  }
  const model = runtime.status === "ready" ? runtime.data : null;
  const modelText = model ? (model.worker_running ? model.default_model || "未配置模型" : "模型未运行") : "读取中";
  return (
    <span className="flex items-center gap-3 font-mono text-xs font-normal text-muted-foreground">
      <span className="text-success">● 已连接</span>
      <span title="服务默认模型（角色不会继承，每个角色使用自己的接口）">{modelText}</span>
      <button
        type="button"
        onClick={() => setToken("")}
        className="rounded border px-1.5 py-0.5 hover:bg-accent"
        title="清除本机保存的令牌"
      >
        断开
      </button>
    </span>
  );
}

export function ConsoleShell({ children }: { children: ReactNode }) {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  const [hidden, setHidden] = useState(false);
  const [token, setTokenState] = useState(() => getToken());
  useEffect(() => {
    const timer = window.setInterval(() => setTokenState(getToken()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const resize = (x: number) => {
    const bounds = container.current?.getBoundingClientRect();
    if (!bounds) return;
    const next = Math.max(Math.min(440, bounds.width - 12), Math.min(bounds.width - 10, x - bounds.left));
    setHidden(next >= bounds.width - 44);
    setWidth(next);
  };
  return (
    <div ref={container} className="flex h-screen overflow-hidden">
      <div style={width === null ? undefined : { width: hidden ? 'calc(100% - 10px)' : width }} className="flex w-[500px] max-w-[calc(100%-10px)] shrink-0 flex-col 2xl:w-[640px]">
        <div className="flex h-14 shrink-0 items-center gap-2 border-b bg-panel px-4 font-mono text-sm font-bold">
          <span className="size-2.5 rounded-full bg-primary shadow-glow" />
          OPS<span className="text-primary">·AI</span>
          <span className="ml-3 font-sans text-sm font-medium text-muted-foreground">聊天</span>
          <span className="ml-auto font-mono text-xs font-normal text-muted-foreground">
            <ConnectionBadge />
          </span>
        </div>
        <div className="min-h-0 flex-1">{token ? <ChatPanel /> : <TokenGate />}</div>
      </div>
      <div role="separator" aria-label="调整聊天宽度" aria-orientation="vertical" aria-valuemin={440} aria-valuemax={container.current?.clientWidth ?? 2140} aria-valuenow={width ?? 640} tabIndex={0}
        onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); resize(e.clientX); }}
        onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.clientX); }}
        onPointerUp={e => e.currentTarget.releasePointerCapture(e.pointerId)}
        onKeyDown={e => { const bounds = container.current?.getBoundingClientRect(); if (!bounds) return; if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'End' || e.key === 'Home') { e.preventDefault(); resize(bounds.left + (e.key === 'End' ? bounds.width : e.key === 'Home' ? 500 : (width ?? 640) + (e.key === 'ArrowLeft' ? -60 : 60))); } }}
        title="调整聊天宽度" className="group flex w-2.5 shrink-0 cursor-col-resize touch-none items-center justify-center border-x bg-panel hover:bg-accent focus-visible:outline-primary"><span className="h-10 w-0.5 rounded bg-muted-foreground group-hover:bg-primary" /></div>
      <div className={`${hidden ? 'hidden' : 'flex'} min-w-0 flex-1 flex-col`}>
        <nav className="flex h-14 shrink-0 items-stretch gap-1 overflow-x-auto border-b bg-panel px-3">
          {tabs.map((t) => (
            <Link key={t.to} to={t.to}
              className="flex shrink-0 items-center gap-1.5 border-b-2 border-transparent px-4 text-[15px] font-medium text-muted-foreground transition-colors hover:text-foreground"
              activeProps={{ className: "!border-primary !text-foreground" }}>
              {t.label}
            </Link>
          ))}
        </nav>
        <main className="min-h-0 flex-1">{token ? children : <TokenGate />}</main>
      </div>
    </div>
  );
}

export function PageFrame({ title, desc, action, children }: { title: string; desc: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="h-full overflow-auto bg-grid p-6">
      <div className="mx-auto max-w-6xl">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold">{title}</h1>
            <p className="mt-1 text-sm text-muted-foreground">{desc}</p>
          </div>
          {action}
        </div>
        <div className="mt-6">{children}</div>
      </div>
    </div>
  );
}

export function DataTable({ cols, rows, onRowClick }: { cols: string[]; rows: ReactNode[][]; onRowClick?: (i: number) => void }) {
  // Long content (heartbeat trails, account lists) must wrap rather than widen
  // the table: a grid that scrolls sideways inside an already-scrolling page is
  // unusable, and the operator loses the column headings while reading a row.
  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <table className="w-full table-fixed text-sm">
        <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
          <tr>{cols.map((c) => <th key={c} className="px-3 py-2.5 font-medium">{c}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} onClick={onRowClick ? () => onRowClick(i) : undefined}
              className={`border-t hover:bg-accent/40 ${onRowClick ? "cursor-pointer" : ""}`}>
              {r.map((c, j) => <td key={j} className="min-w-0 break-words px-3 py-3 font-mono text-[13px]">{c}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Status({ s }: { s: "ok" | "warn" | "err" }) {
  const m = { ok: ["text-success", "正常"], warn: ["text-warning", "告警"], err: ["text-destructive", "异常"] }[s];
  return <span className={m[0]}>● {m[1]}</span>;
}

export const btn = "rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90";
export const btnGhost = "rounded-md border px-3 py-1.5 text-sm hover:bg-accent";
export const field = "w-full rounded-md border bg-background px-2.5 py-1.5 text-sm outline-none focus:shadow-glow";
