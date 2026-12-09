import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import { PageFrame, field } from '@/components/ConsoleShell';
import { Button } from '@/components/ui/button';
import { Notice, Resource } from '@/components/Resource';
import { useService } from '@/lib/use-service';
import { api } from '@/lib/api';
import { errorText, formatTime, readDocuments, type Document } from '@/lib/service';

export const Route = createFileRoute('/documents/')({
  head: () => ({ meta: [
    { title: '文档 · OPS·AI' },
    { name: 'description', content: '角色文档、读写权限与回写触发条件' },
    { property: 'og:title', content: '文档 · OPS·AI' },
    { property: 'og:description', content: '角色文档、读写权限与回写触发条件' },
    { property: 'og:type', content: 'website' },
    { name: 'twitter:card', content: 'summary' },
  ] }),
  component: DocumentsPage,
});

type Draft = { name: string; intro: string; content: string; trigger: string; roles: string; readable: boolean; writable: boolean };

const emptyDraft: Draft = { name: '', intro: '', content: '', trigger: '', roles: '', readable: true, writable: false };

function DocumentsPage() {
  const documents = useService<Document[]>(readDocuments);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const create = async () => {
    if (!draft) return;
    setError('');
    if (!draft.name.trim()) return setError('请填写文档名称');
    setBusy(true);
    try {
      await api.post('/api/v1/documents', {
        name: draft.name.trim(),
        intro: draft.intro,
        content: draft.content,
        trigger: draft.trigger,
        roles: draft.roles.split(',').map((role) => role.trim()).filter(Boolean),
        readable: draft.readable,
        writable: draft.writable,
      });
      setDraft(null);
      void documents.reload();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (doc: Document) => {
    if (!window.confirm(`删除文档「${doc.name}」？`)) return;
    try {
      await api.del(`/api/v1/documents/${encodeURIComponent(doc.id)}`);
      void documents.reload();
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  return (
    <PageFrame
      title="文档"
      desc="角色文档 · 读写权限与回写触发条件"
      action={
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => void documents.reload()}><RefreshCw />刷新</Button>
          <Button onClick={() => { setDraft(draft ? null : { ...emptyDraft }); setError(''); }}><Plus />新建文档</Button>
        </div>
      }
    >
      {draft && (
        <div className="mb-5 grid gap-3 rounded-md border bg-card p-4">
          <div className="grid gap-3 md:grid-cols-2">
            <label className="grid gap-1 text-sm">名称<input className={field} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
            <label className="grid gap-1 text-sm">简介<input className={field} value={draft.intro} onChange={(event) => setDraft({ ...draft, intro: event.target.value })} /></label>
          </div>
          <label className="grid gap-1 text-sm">可访问角色（逗号分隔角色 ID）<input className={field} placeholder="sre, ops" value={draft.roles} onChange={(event) => setDraft({ ...draft, roles: event.target.value })} /></label>
          <label className="grid gap-1 text-sm">回写触发条件<input className={field} placeholder="例如：一次故障处理完成后追加原因和恢复时间" value={draft.trigger} onChange={(event) => setDraft({ ...draft, trigger: event.target.value })} /></label>
          <label className="grid gap-1 text-sm">内容<textarea rows={6} className={`${field} font-mono text-xs`} value={draft.content} onChange={(event) => setDraft({ ...draft, content: event.target.value })} /></label>
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-2"><input type="checkbox" checked={draft.readable} onChange={(event) => setDraft({ ...draft, readable: event.target.checked })} />允许读取</label>
            <label className="flex items-center gap-2"><input type="checkbox" checked={draft.writable} onChange={(event) => setDraft({ ...draft, writable: event.target.checked })} />允许回写</label>
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDraft(null)}>取消</Button>
            <Button onClick={() => void create()} disabled={busy}>{busy ? '保存中…' : '创建文档'}</Button>
          </div>
        </div>
      )}

      <Resource value={documents} empty={(rows) => rows.length === 0} emptyText="还没有文档。文档让角色在对话前拿到背景资料，并可配置回写条件。">
        {(rows) => (
          <div className="space-y-2">
            {rows.map((doc) => {
              const open = openId === doc.id;
              return (
                <div key={doc.id} className="rounded-md border bg-card">
                  <button type="button" onClick={() => setOpenId(open ? null : doc.id)} className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left">
                    <span className="font-medium">{doc.name}</span>
                    <span className="text-xs text-muted-foreground">{doc.readable ? '可读' : '不可读'} / {doc.writable ? '可写' : '不可写'}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">{(doc.roles ?? []).join(', ') || '未授权角色'}</span>
                  </button>
                  {open && (
                    <div className="border-t px-4 py-3 text-sm">
                      {doc.intro && <p className="text-muted-foreground">{doc.intro}</p>}
                      <p className="mt-2 text-xs text-muted-foreground">Trigger：{doc.trigger || '未配置'}</p>
                      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-3 font-mono text-xs">{doc.content || '（空）'}</pre>
                      <div className="mt-3 flex gap-2">
                        <Button size="sm" variant="outline" onClick={() => void remove(doc)}>删除</Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Resource>
    </PageFrame>
  );
}
