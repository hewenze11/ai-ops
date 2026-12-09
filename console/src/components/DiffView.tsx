import { ChevronDown, ChevronRight, Copy, Check, Download, FileDiff, TriangleAlert, UnfoldVertical } from "lucide-react";
import { useMemo, useState } from "react";

import type { RunPreview } from "@/lib/service";
import {
  basename,
  copyText,
  downloadText,
  foldDiff,
  formatBytes,
  parseDiff,
  previewCounts,
  shortSha,
  type DiffItem,
  type DiffRow,
} from "@/lib/run-view";

const INITIAL_ROWS = 800;
const ROW_STEP = 800;

function useCopy() {
  const [copied, setCopied] = useState(false);
  const copy = async (text: string) => {
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };
  return { copied, copy };
}

function CopyButton({ value, label, className = "" }: { value: string; label: string; className?: string }) {
  const { copied, copy } = useCopy();
  return (
    <button
      type="button"
      onClick={() => void copy(value)}
      aria-label={copied ? `${label}：已复制` : label}
      title={label}
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${className}`}
    >
      {copied ? <Check className="size-3 text-success" aria-hidden /> : <Copy className="size-3" aria-hidden />}
      <span aria-hidden>{copied ? "已复制" : "复制"}</span>
    </button>
  );
}

const ROW_TONE: Record<DiffRow["kind"], string> = {
  add: "bg-success/10 text-foreground",
  del: "bg-destructive/10 text-foreground",
  context: "text-muted-foreground",
  hunk: "",
  meta: "",
};

const ROW_MARK: Record<DiffRow["kind"], string> = {
  add: "+",
  del: "−",
  context: " ",
  hunk: "",
  meta: "",
};

const MARK_COLOR: Record<DiffRow["kind"], string> = {
  add: "text-success",
  del: "text-destructive",
  context: "text-transparent",
  hunk: "",
  meta: "",
};

function gutter(value: number | null) {
  return value === null ? "" : String(value);
}

function DiffLine({ row }: { row: DiffRow }) {
  return (
    <div className={`flex min-w-full border-l-2 ${row.kind === "add" ? "border-l-success/50" : row.kind === "del" ? "border-l-destructive/50" : "border-l-transparent"} ${ROW_TONE[row.kind]}`}>
      <span aria-hidden className="w-9 shrink-0 select-none border-r border-border/40 px-1 text-right text-[11px] leading-5 text-muted-foreground/60 tabular-nums sm:w-12">
        {gutter(row.oldNo)}
      </span>
      <span aria-hidden className="w-9 shrink-0 select-none border-r border-border/40 px-1 text-right text-[11px] leading-5 text-muted-foreground/60 tabular-nums sm:w-12">
        {gutter(row.newNo)}
      </span>
      <span aria-hidden className={`w-4 shrink-0 select-none text-center text-[12px] leading-5 ${MARK_COLOR[row.kind]}`}>
        {ROW_MARK[row.kind]}
      </span>
      <span className="whitespace-pre px-1 pr-6 text-[12px] leading-5">{row.text === "" ? " " : row.text}</span>
    </div>
  );
}

function HunkBar({ text }: { text: string }) {
  return (
    <div className="min-w-full border-l-2 border-l-transparent bg-accent/40 px-2 py-0.5 text-[11px] leading-5 text-muted-foreground">
      <span className="font-mono">{text}</span>
    </div>
  );
}

function MetaLine({ text }: { text: string }) {
  return (
    <div className="min-w-full border-l-2 border-l-transparent px-2 py-0.5 text-[11px] leading-5 text-muted-foreground/70">
      <span className="font-mono">{text}</span>
    </div>
  );
}

function FoldBar({ count, expanded, onToggle }: { count: number; expanded: boolean; onToggle: () => void }) {
  return (
    <div className="min-w-full border-l-2 border-l-transparent bg-background">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={expanded ? `收起 ${count} 行未改动内容` : `展开 ${count} 行未改动内容`}
        className="flex items-center gap-1.5 px-3 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <UnfoldVertical className="size-3" aria-hidden />
        {expanded ? `收起 ${count} 行` : `展开 ${count} 行`}
      </button>
    </div>
  );
}

function DiffBody({ preview }: { preview: RunPreview }) {
  const rows = useMemo(() => parseDiff(preview.diff), [preview.diff]);
  const items = useMemo(() => foldDiff(rows), [rows]);
  const counts = useMemo(() => previewCounts(preview, rows), [preview, rows]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [limit, setLimit] = useState(INITIAL_ROWS);

  const visible = items.slice(0, limit);
  const remaining = items.length - visible.length;

  const toggle = (id: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div>
      <p className="sr-only">
        共 {rows.length} 行差异，新增 {counts.added} 行，删除 {counts.removed} 行。
      </p>
      <div
        className="max-h-[70vh] overflow-auto overscroll-contain focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        tabIndex={0}
        role="region"
        aria-label="差异内容，可用方向键滚动"
      >
        <div className="min-w-max">
          {visible.map((item: DiffItem) => {
            if (item.type === "fold") {
              const open = expanded.has(item.id);
              return (
                <div key={item.id}>
                  <FoldBar count={item.count} expanded={open} onToggle={() => toggle(item.id)} />
                  {open ? item.rows.map((row, index) => <DiffLine key={`${item.id}-${index}`} row={row} />) : null}
                </div>
              );
            }
            const row = item.row;
            if (row.kind === "hunk") return <HunkBar key={item.id} text={row.text} />;
            if (row.kind === "meta") return <MetaLine key={item.id} text={row.text} />;
            return <DiffLine key={item.id} row={row} />;
          })}
        </div>
      </div>
      {remaining > 0 ? (
        <div className="flex items-center justify-between gap-3 border-t bg-card/60 px-3 py-2 text-xs">
          <span className="text-muted-foreground">
            已显示 {visible.length} / {items.length} 段，继续展开不会改变审批结果。
          </span>
          <button
            type="button"
            onClick={() => setLimit((value) => value + ROW_STEP)}
            className="rounded border px-2 py-1 font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            再显示 {Math.min(ROW_STEP, remaining)} 段
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Metric({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <span className="inline-flex items-baseline gap-1.5 rounded border border-border/70 bg-background/60 px-1.5 py-0.5" title={title}>
      <span className="text-[10px] uppercase tracking-[0.1em] text-muted-foreground">{label}</span>
      <span className="font-mono text-[11px] text-foreground">{value}</span>
    </span>
  );
}

export function DiffCard({ preview }: { preview: RunPreview }) {
  const [open, setOpen] = useState(true);
  const rows = useMemo(() => parseDiff(preview.diff), [preview.diff]);
  const counts = useMemo(() => previewCounts(preview, rows), [preview, rows]);
  const baseSha = shortSha(preview.base_sha256);
  const resultSha = shortSha(preview.result_sha256);
  const size = formatBytes(preview.file_size);
  const patchName = `${basename(preview.path)}.patch`;

  return (
    <section aria-label={`文件差异 ${preview.path}`} className="overflow-hidden rounded-xl border border-border/80 bg-card shadow-sm">
      <div className="flex flex-col gap-2 border-b bg-panel/50 px-3 py-2.5">
        <div className="flex min-w-0 items-start gap-2">
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            aria-label={open ? `收起 ${preview.path} 的差异` : `展开 ${preview.path} 的差异`}
            className="mt-0.5 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {open ? <ChevronDown className="size-4" aria-hidden /> : <ChevronRight className="size-4" aria-hidden />}
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <FileDiff className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 break-all font-mono text-[13px] font-medium leading-5">{preview.path || "服务未提供路径"}</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-baseline gap-1 rounded border border-success/40 bg-success/10 px-1.5 py-0.5 font-mono text-[11px] text-success tabular-nums">
                +{counts.added}
              </span>
              <span className="inline-flex items-baseline gap-1 rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 font-mono text-[11px] text-destructive tabular-nums">
                −{counts.removed}
              </span>
              <Metric label="mode" value={preview.file_mode ?? "服务未提供"} />
              <Metric label="size" value={size ?? "服务未提供"} />
              <span className="inline-flex items-baseline gap-1 rounded border border-border/70 bg-background/60 px-1.5 py-0.5">
                <span className="text-[10px] uppercase tracking-[0.1em] text-muted-foreground">base</span>
                <span className="font-mono text-[11px]">{baseSha ?? "服务未提供"}</span>
                {preview.base_sha256 ? <CopyButton value={preview.base_sha256} label="复制完整 base sha256" className="ml-0.5" /> : null}
              </span>
              {resultSha ? (
                <span className="inline-flex items-baseline gap-1 rounded border border-border/70 bg-background/60 px-1.5 py-0.5">
                  <span className="text-[10px] uppercase tracking-[0.1em] text-muted-foreground">result</span>
                  <span className="font-mono text-[11px]">{resultSha}</span>
                  {preview.result_sha256 ? <CopyButton value={preview.result_sha256} label="复制完整 result sha256" className="ml-0.5" /> : null}
                </span>
              ) : null}
              {preview.truncated ? (
                <span className="inline-flex items-center gap-1 rounded border border-warning/50 bg-warning/10 px-1.5 py-0.5 text-[11px] font-medium text-warning">
                  <TriangleAlert className="size-3" aria-hidden />
                  已截断
                </span>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <CopyButton value={preview.diff} label="复制这段 diff" />
            <button
              type="button"
              onClick={() => downloadText(patchName, preview.diff)}
              aria-label={`下载 ${patchName}`}
              title={`下载 ${patchName}`}
              className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Download className="size-3" aria-hidden />
              <span className="hidden sm:inline" aria-hidden>.patch</span>
            </button>
          </div>
        </div>

        {preview.truncated ? (
          <p role="note" className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-xs text-warning">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>diff 已截断，实际改动更大。审批前请在目标主机上核对完整文件，不要只凭这段差异批准。</span>
          </p>
        ) : null}
      </div>

      {open ? (
        <div className="overflow-hidden bg-background/70 font-mono">
          {rows.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-muted-foreground">服务返回的 diff 为空（文件可能没有变化）。</p>
          ) : (
            <DiffBody preview={preview} />
          )}
        </div>
      ) : (
        <p className="px-3 py-2 text-xs text-muted-foreground">差异已收起。展开后可查看逐行内容。</p>
      )}
    </section>
  );
}

export function DiffViewer({ previews }: { previews: RunPreview[] }) {
  if (previews.length === 0) {
    return (
      <div className="rounded-xl border border-dashed bg-card/40 px-4 py-8 text-center text-sm text-muted-foreground">
        服务没有返回文件预览。没有预览就无法判断这次变更会改什么。
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {previews.map((preview, index) => (
        <DiffCard key={`${preview.step_index}-${preview.path}-${index}`} preview={preview} />
      ))}
    </div>
  );
}

export function DiffStats({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
      <span className="text-success">+{added}</span>
      <span className="text-destructive">−{removed}</span>
    </span>
  );
}
