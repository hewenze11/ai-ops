// One place where a blob of text (JSON params, stdout, a 73KB edits array) is
// rendered as text instead of as markup.
//
// The rule is deliberately dull: at or below the fold threshold the block looks
// and behaves like the old `<pre>` — no click needed, nothing to learn. Above it
// the block renders one summary row (title + `行数 / 字节数`) and real buttons,
// because a 73KB `edits` array expanded inline made the run page 91,904px tall,
// which is the same as not loading. A collapsed body is not in the DOM at all:
// it cannot be tabbed into, read out by a screen reader, or laid out. The
// `aria-controls` target is a container that always exists, so the reference is
// never dangling.
//
// Text goes in as a React child, never as HTML: no dangerouslySetInnerHTML here
// and no reason to add one.

import { Check, ChevronDown, ChevronRight, Copy } from "lucide-react";
import { useId, useState } from "react";

import { byteLength, countLines, formatSize, isLargeText } from "@/lib/code-text";
import { copyText } from "@/lib/run-view";

export type CodeBlockProps = {
  /** The text to show. Rendered as text content, never parsed. */
  value: string;
  /** Shown on the summary row and above the open body. */
  title?: string;
  /** A small badge: "JSON", "text", … Only a label; nothing parses by it. */
  language?: string;
};

const SMALL_PRE =
  "max-h-72 overflow-auto px-2.5 py-2 font-mono text-[11.5px] leading-5 whitespace-pre-wrap break-all text-foreground/90";
/** Large bodies do not wrap: a 30,000-character single line wrapped into a
 *  column is what stretched the page, so long lines scroll sideways instead. */
const LARGE_PRE =
  "max-h-[60vh] overflow-auto overscroll-contain px-2.5 py-2 font-mono text-[11.5px] leading-5 whitespace-pre text-foreground/90";

export function CodeBlock({ value, title, language }: CodeBlockProps) {
  const lines = countLines(value);
  const bytes = byteLength(value);
  const large = isLargeText(value);

  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const baseId = useId();
  const bodyId = `${baseId}-body`;

  const copy = async () => {
    const ok = await copyText(value);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const label = title ?? (language === "JSON" ? "JSON" : "内容");
  const meta = `${lines} 行 / ${formatSize(bytes)}`;

  const copyButton = (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={copied ? `复制${label}（已复制）` : `复制${label}`}
      title={`复制${label}`}
      className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {copied ? (
        <Check className="size-3 text-success" aria-hidden />
      ) : (
        <Copy className="size-3" aria-hidden />
      )}
      <span aria-hidden>{copied ? "已复制" : "复制"}</span>
    </button>
  );

  const heading = (
    <span className="flex min-w-0 items-baseline gap-1.5">
      {language ? (
        <span className="shrink-0 rounded border border-border/70 bg-background/60 px-1 py-px font-mono text-[9px] uppercase tracking-[0.08em] text-muted-foreground/80">
          {language}
        </span>
      ) : null}
      {title ? (
        <span className="truncate text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
          {title}
        </span>
      ) : null}
      <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground/70">
        {meta}
      </span>
    </span>
  );

  // ---- small: what the old inline <pre> did, plus a copy button.
  if (!large) {
    return (
      <div className="overflow-hidden rounded-lg border border-border/70 bg-background/60">
        <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-panel/30 px-2.5 py-1">
          {heading}
          {copyButton}
        </div>
        <pre className={SMALL_PRE}>{value || "（空）"}</pre>
      </div>
    );
  }

  // ---- large: one collapsed row; the body only exists in the DOM while open.
  return (
    <div className="overflow-hidden rounded-lg border border-border/70 bg-background/60">
      <div className="flex items-center gap-2 px-2 py-1">
        <button
          type="button"
          onClick={() => setOpen((current) => !current)}
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={open ? `收起 ${label}（${meta}）` : `展开 ${label}（${meta}）`}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {open ? (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          )}
          {open ? (
            <span className="text-[11px] font-medium text-muted-foreground">收起</span>
          ) : (
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
              {heading}
              <span className="ml-auto shrink-0 text-[10.5px] font-medium text-muted-foreground">
                展开
              </span>
            </span>
          )}
        </button>
        {copyButton}
      </div>

      <div id={bodyId}>
        {open ? (
          <pre className={`border-t border-border/50 ${LARGE_PRE}`}>{value || "（空）"}</pre>
        ) : null}
      </div>
    </div>
  );
}
