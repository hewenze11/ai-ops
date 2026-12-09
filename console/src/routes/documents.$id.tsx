import { createFileRoute, Link } from '@tanstack/react-router';
import { useState } from 'react';
import { PageFrame } from '@/components/ConsoleShell';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/Resource';
import { useService } from '@/lib/use-service';
import { api } from '@/lib/api';
import { errorText, readDocuments } from '@/lib/service';

export const Route = createFileRoute('/documents/$id')({
  head: ({ params }) => ({ meta: [
    { title: `文档 ${params.id} · OPS·AI` },
    { name: 'description', content: '查看文档内容、角色权限与回写条件' },
    { property: 'og:title', content: `文档 ${params.id} · OPS·AI` },
    { property: 'og:description', content: '查看文档内容、角色权限与回写条件' },
    { property: 'og:type', content: 'website' },
    { name: 'twitter:card', content: 'summary' },
  ] }),
  component: DocumentPage,
});

function DocumentPage() {
  const { id } = Route.useParams();
  const documents = useService(readDocuments);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [content, setContent] = useState<string | null>(null);

  const doc = documents.status === 'ready' ? documents.data.find((item) => item.id === id) : null;

  if (documents.status === 'ready' && !doc) {
    return (
      <PageFrame title="文档不存在" desc={id} action={<Link to="/documents" className="text-sm text-primary hover:underline">返回文档</Link>}>
        <Notice>这个 ID 下没有文档，可能已被删除。</Notice>
      </PageFrame>
    );
  }

  if (!doc) {
    return <PageFrame title="文档" desc="读取中…"><Notice>正在读取文档…</Notice></PageFrame>;
  }

  const value = content ?? doc.content ?? '';

  const save = async () => {
    setError(''); setNotice('');
    try {
      await api.put(`/api/v1/documents/${encodeURIComponent(doc.id)}`, { content: value });
      setNotice('已保存');
      void documents.reload();
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  return (
    <PageFrame
      title={doc.name}
      desc={`${doc.readable ? '可读' : '不可读'} / ${doc.writable ? '可写' : '不可写'} · 角色 ${(doc.roles ?? []).join(', ') || '未授权'}`}
      action={<Link to="/documents" className="text-sm text-primary hover:underline">返回文档</Link>}
    >
      <div className="space-y-4">
        {doc.intro && <p className="text-sm text-muted-foreground">{doc.intro}</p>}
        <p className="text-xs text-muted-foreground">Trigger：{doc.trigger || '未配置'}</p>
        <textarea
          aria-label="文档内容"
          rows={18}
          className="w-full rounded-md border bg-card p-3 font-mono text-xs outline-none focus:shadow-glow"
          value={value}
          onChange={(event) => setContent(event.target.value)}
          readOnly={!doc.writable}
        />
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {notice && <p role="status" className="text-sm text-success">{notice}</p>}
        {doc.writable && (
          <div className="flex justify-end">
            <Button onClick={() => void save()}>保存内容</Button>
          </div>
        )}
      </div>
    </PageFrame>
  );
}
