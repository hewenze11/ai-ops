import { useEffect, type ReactNode } from "react";
import { AlertTriangle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { field } from "@/components/ConsoleShell";

export type DangerNote = {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  maxLength?: number;
};

export type DangerTyped = {
  label: string;
  /** The exact text that must be typed before the confirm button unlocks. */
  expected: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** Shown under the input when the typed text does not match yet. */
  mismatch?: string;
};

/**
 * One dialog for every destructive action in the console.
 *
 * A destructive action has to say what it will do, what it will keep and what
 * can no longer be undone before the button arms. The service's own refusal
 * (usually a 409 explaining what is still attached) is shown verbatim in the
 * error slot: rewriting it would hide the one concrete step the operator needs.
 */
export function DangerConfirm({
  title,
  description,
  consequences,
  confirmLabel,
  busyLabel = "处理中…",
  busy = false,
  error = "",
  onCancel,
  onConfirm,
  note,
  typed,
  children,
}: {
  title: string;
  description: ReactNode;
  consequences?: ReactNode[];
  confirmLabel: string;
  busyLabel?: string;
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
  note?: DangerNote;
  typed?: DangerTyped;
  children?: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  const typedOk = !typed || typed.value.trim() === typed.expected;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-background/90 p-4">
      <section
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-md rounded-lg border bg-card p-5 shadow-lg"
      >
        <div className="mb-3 flex items-start gap-3">
          <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-md bg-destructive/10 text-destructive">
            <AlertTriangle className="size-4" aria-hidden />
          </span>
          <h2 className="min-w-0 flex-1 text-base font-semibold leading-6">{title}</h2>
          <Button
            size="icon"
            variant="ghost"
            className="size-7 shrink-0"
            aria-label="关闭确认窗口"
            disabled={busy}
            onClick={onCancel}
          >
            <X />
          </Button>
        </div>

        <div className="grid max-h-[70vh] gap-3 overflow-auto pr-0.5 text-sm">
          <p className="text-[13px] leading-5 text-muted-foreground">{description}</p>

          {consequences && consequences.length > 0 ? (
            <ul className="list-disc space-y-1 rounded-md border bg-muted/40 py-2 pl-8 pr-3 text-xs leading-5 text-muted-foreground">
              {consequences.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          ) : null}

          {note ? (
            <label className="grid gap-1 text-xs text-muted-foreground">
              {note.label}
              <textarea
                rows={2}
                className={field}
                placeholder={note.placeholder ?? ""}
                maxLength={note.maxLength}
                value={note.value}
                disabled={busy}
                onChange={(event) => note.onChange(event.target.value)}
              />
            </label>
          ) : null}

          {typed ? (
            <label className="grid gap-1 text-xs text-muted-foreground">
              {typed.label}
              <input
                className={`${field} font-mono`}
                placeholder={typed.placeholder ?? typed.expected}
                value={typed.value}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => typed.onChange(event.target.value)}
              />
              {!typedOk && typed.mismatch ? (
                <span className="text-[11px] text-muted-foreground">{typed.mismatch}</span>
              ) : null}
            </label>
          ) : null}

          {children}

          {error ? (
            <p
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs leading-5 text-destructive"
            >
              {error}
            </p>
          ) : null}
        </div>

        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={onCancel}>
            取消
          </Button>
          <Button size="sm" variant="destructive" disabled={busy || !typedOk} onClick={onConfirm}>
            {busy ? busyLabel : confirmLabel}
          </Button>
        </div>
      </section>
    </div>
  );
}
