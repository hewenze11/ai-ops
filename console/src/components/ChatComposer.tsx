import { useLayoutEffect, useRef, useState } from 'react';
import { Send, Square, Server, KeyRound, FileText, Blocks } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { mentionQuery, insertMention, type Mention, type MentionCategory } from '@/lib/chat-mentions';
import { readAssets, readSkills, readDocuments } from '@/lib/service';
import { useService } from '@/lib/use-service';

const categories: MentionCategory[] = ['机器', '凭证', 'Skills', '文档'];
const icons = { 机器: Server, 凭证: KeyRound, Skills: Blocks, 文档: FileText };

/**
 * Mentions are a typing aid over resources that actually exist: assets, skills
 * and documents come from the service, so an @ on a host name only offers hosts
 * the operator can really reach.
 */
export function ChatComposer({ input, onInput, running, onSend, onStop, roleName }: {
  input: string;
  onInput: (v: string) => void;
  running: boolean;
  onSend: () => void;
  onStop: () => void;
  roleName: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [selected, setSelected] = useState(0);

  const assets = useService(readAssets);
  const skills = useService(readSkills);
  const docs = useService(readDocuments);

  const all: Mention[] = [
    ...(assets.status === 'ready' ? assets.data.filter((a) => !a.retired_at).map((a) => ({ id: a.id, name: a.name || a.id, category: '机器' as const })) : []),
    ...(skills.status === 'ready' ? skills.data.map((s) => ({ id: s.id, name: s.name, category: 'Skills' as const })) : []),
    ...(docs.status === 'ready' ? docs.data.map((d) => ({ id: d.id, name: d.name, category: '文档' as const })) : []),
  ];

  const range = mentionQuery(input, caret);
  const items = all.filter((item) => !range?.query || `${item.name} ${item.id}`.toLowerCase().includes(range.query.toLowerCase()));
  const open = Boolean(range) && !dismissed;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(192, Math.max(56, el.scrollHeight))}px`;
  }, [input]);

  const choose = (item: Mention) => {
    if (!range) return;
    const next = insertMention(input, range, item);
    onInput(next.text);
    setCaret(next.caret);
    setDismissed(true);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  return (
    <div className="relative flex items-end gap-2 rounded-lg border bg-card p-2 focus-within:shadow-glow">
      {open && (
        <div role="listbox" aria-label="引用已注册资源" className="absolute bottom-full left-0 z-20 mb-2 max-h-80 w-full overflow-auto rounded-md border bg-popover p-2 text-popover-foreground shadow-md">
          {categories.map((category) => {
            const group = items.filter((item) => item.category === category);
            if (!group.length) return null;
            const Icon = icons[category];
            return (
              <section key={category} className="mb-2">
                <h3 className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground"><Icon className="size-3.5" />{category}</h3>
                {group.map((item) => (
                  <Button role="option" aria-selected={items[selected]?.id === item.id && items[selected]?.category === item.category} key={`${item.category}-${item.id}`} variant={items[selected] === item ? 'secondary' : 'ghost'} className="h-auto w-full justify-start whitespace-normal py-2 text-left" onMouseDown={(event) => event.preventDefault()} onClick={() => choose(item)}>
                    <span className="min-w-0 break-all text-xs">{item.name}</span>
                  </Button>
                ))}
              </section>
            );
          })}
          {items.length === 0 && <p className="px-2 text-xs text-muted-foreground">没有匹配的资源</p>}
        </div>
      )}
      <textarea
        ref={ref}
        value={input}
        rows={2}
        aria-label="聊天指令"
        placeholder={`给 ${roleName} 发送指令…`}
        className="max-h-48 min-h-14 min-w-0 flex-1 resize-y overflow-y-auto bg-transparent px-2 py-1 text-sm outline-none placeholder:text-muted-foreground"
        onChange={(event) => { onInput(event.target.value); setCaret(event.target.selectionStart); setDismissed(false); setSelected(0); }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (open && event.key === 'Escape') { event.preventDefault(); setDismissed(true); return; }
          if (open && items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            setSelected((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
            return;
          }
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            const item = items[selected];
            if (open && item) choose(item);
            else onSend();
          }
        }}
      />
      <Button size={running ? 'sm' : 'icon'} variant={running ? 'destructive' : 'default'} onClick={running ? onStop : onSend} aria-label={running ? '终止' : '发送'} title={running ? '终止' : '发送'} disabled={!running && !input.trim()}>
        {running ? <><Square />终止</> : <Send />}
      </Button>
    </div>
  );
}
