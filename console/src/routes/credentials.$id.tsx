import { createFileRoute, Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import { PageFrame, field } from '@/components/ConsoleShell';
import { Button } from '@/components/ui/button';
import { Notice, Resource } from '@/components/Resource';
import { useService } from '@/lib/use-service';
import {
  annotateCredential, credentialKindLabels, errorText, formatTime, readAssetCredentials, readCredentialHistory,
} from '@/lib/service';

export const Route = createFileRoute('/credentials/$id')({
  head: () => ({ meta: [
    { title: '凭证详情 · OPS·AI' },
    { name: 'description', content: '凭证句柄详情' },
    { property: 'og:title', content: '凭证详情 · OPS·AI' },
    { property: 'og:description', content: '凭证句柄详情' },
    { property: 'og:type', content: 'website' },
    { name: 'twitter:card', content: 'summary' },
  ] }),
  component: CredentialPage,
});

/**
 * A handle is (asset, id). Name and note are the operator's annotation and are
 * editable; id, kind and source are evidence and are not. The value itself is
 * never on the wire.
 */
function CredentialPage() {
  const { id: routeId } = Route.useParams();
  const split = routeId.indexOf('~');
  const assetId = split > 0 ? routeId.slice(0, split) : '';
  const credentialId = split > 0 ? routeId.slice(split + 1) : '';

  const list = useService(() => (assetId ? readAssetCredentials(assetId) : Promise.resolve({ items: [] })), [assetId]);
  const history = useService(() => (assetId ? readCredentialHistory(assetId, credentialId) : Promise.resolve([])), [assetId, credentialId]);

  if (!assetId) {
    return (
      <PageFrame title="凭证" desc={routeId} action={<Link to="/credentials" className="text-sm text-primary hover:underline">返回凭证</Link>}>
        <Notice tone="warn">无效的凭证地址。请从凭证列表进入。</Notice>
      </PageFrame>
    );
  }

  return (
    <PageFrame
      title="凭证"
      desc={`${assetId} · ${credentialId}`}
      action={<Link to="/credentials" className="text-sm text-primary hover:underline">返回凭证</Link>}
    >
      <Resource value={list}>
        {(data) => {
          const item = data.items.find((row) => row.id === credentialId);
          if (!item) return <Notice tone="warn">这台机器上没有这个凭证句柄。</Notice>;
          return (
            <div className="grid gap-5 xl:grid-cols-2">
              <section className="rounded-md border bg-card p-4">
                <h2 className="mb-3 font-medium">句柄</h2>
                <dl className="grid gap-2 text-sm">
                  <div className="flex justify-between gap-4"><dt className="text-muted-foreground">唯一 ID</dt><dd className="break-all font-mono text-xs">{item.id}</dd></div>
                  <div className="flex justify-between gap-4"><dt className="text-muted-foreground">所属机器</dt><dd><Link to="/machines/$id" params={{ id: item.asset_id }} className="text-primary hover:underline">{item.asset_id}</Link></dd></div>
                  <div className="flex justify-between gap-4"><dt className="text-muted-foreground">类型</dt><dd>{credentialKindLabels[item.kind] ?? item.kind}</dd></div>
                  <div className="flex justify-between gap-4"><dt className="text-muted-foreground">来源</dt><dd className="break-all font-mono text-xs">{item.source || '—'}</dd></div>
                  <div className="flex justify-between gap-4"><dt className="text-muted-foreground">首次登记</dt><dd>{formatTime(item.created_at)}</dd></div>
                  <div className="flex justify-between gap-4"><dt className="text-muted-foreground">最近发现</dt><dd>{formatTime(item.last_seen_at)}</dd></div>
                  {Boolean(item.dismissed) && (
                    <div className="flex justify-between gap-4"><dt className="text-muted-foreground">已排除</dt><dd className="text-warning">{item.dismissed_reason || '是'}</dd></div>
                  )}
                </dl>
                <p className="mt-3 text-xs text-muted-foreground">凭证值不在控制台展示，也不由控制台编辑。</p>
              </section>
              <Annotation assetId={item.asset_id} id={item.id} name={item.name} note={item.note} onSaved={() => { void list.reload(); void history.reload(); }} />
            </div>
          );
        }}
      </Resource>

      <section className="mt-6">
        <h2 className="mb-3 font-medium">变更记录</h2>
        <Resource value={history} empty={(rows) => rows.length === 0} emptyText="没有记录。">
          {(rows) => (
            <div className="rounded-md border bg-background p-4 font-mono text-xs leading-7">
              {rows.map((row) => (
                <div key={row.seq} className="break-words">
                  <span className="text-muted-foreground">{formatTime(row.created_at)}</span>{' '}
                  <span className="text-primary">[{row.event}]</span> {row.actor} <span className="text-muted-foreground">{row.detail}</span>
                </div>
              ))}
            </div>
          )}
        </Resource>
      </section>
    </PageFrame>
  );
}

function Annotation({ assetId, id, name, note, onSaved }: { assetId: string; id: string; name: string; note: string; onSaved: () => void }) {
  const [draftName, setDraftName] = useState(name);
  const [draftNote, setDraftNote] = useState(note);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => { setDraftName(name); setDraftNote(note); }, [name, note]);

  const save = async () => {
    setError(''); setNotice('');
    if (!draftName.trim()) return setError('名称不能为空');
    try {
      await annotateCredential(assetId, id, { name: draftName.trim(), note: draftNote });
      setNotice('已保存');
      onSaved();
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  return (
    <section className="rounded-md border bg-card p-4">
      <h2 className="mb-3 font-medium">名称与注释</h2>
      <label className="grid gap-1 text-sm">名称<input className={field} value={draftName} onChange={(e) => setDraftName(e.target.value)} /></label>
      <label className="mt-3 grid gap-1 text-sm">注释<textarea rows={4} className={field} value={draftNote} onChange={(e) => setDraftNote(e.target.value)} /></label>
      {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
      {notice && <p role="status" className="mt-2 text-xs text-success">{notice}</p>}
      <div className="mt-3 flex justify-end"><Button size="sm" onClick={() => void save()}><Save />保存</Button></div>
    </section>
  );
}
