import { createFileRoute } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { Plus, Upload } from 'lucide-react';
import { PageFrame, field } from '@/components/ConsoleShell';
import { Button } from '@/components/ui/button';
import { Resource } from '@/components/Resource';
import { useService } from '@/lib/use-service';
import { api } from '@/lib/api';
import { errorText, readSkills, type Skill } from '@/lib/service';

export const Route = createFileRoute('/skills/')({
  head: () => ({ meta: [
    { title: 'Skills · OPS·AI' },
    { name: 'description', content: '技能定义：名称、说明与参数' },
    { property: 'og:title', content: 'Skills · OPS·AI' },
    { property: 'og:description', content: '技能定义：名称、说明与参数' },
    { property: 'og:type', content: 'website' },
    { name: 'twitter:card', content: 'summary' },
  ] }),
  component: SkillsPage,
});

function SkillsPage() {
  const skills = useService<Skill[]>(readSkills);
  const upload = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ name: string; description: string; spec: string } | null>(null);

  const create = async () => {
    if (!draft) return;
    setError(''); setNotice('');
    if (!draft.name.trim()) return setError('请填写技能名称');
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft.spec || '{}');
    } catch {
      return setError('技能定义必须是合法 JSON');
    }
    try {
      await api.post('/api/v1/skills', { name: draft.name.trim(), description: draft.description, spec: parsed });
      setDraft(null);
      setNotice('已创建');
      void skills.reload();
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  /** Upload goes through the service's preview endpoint so validation errors
   *  come from the same code that will accept the file. */
  const onFile = async (files: FileList | null) => {
    if (!files?.length) return;
    setError(''); setNotice('');
    const file = files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const preview = await api.post<{ name: string; description?: string; spec: unknown; format?: string }>(
        '/api/v1/skills/import-preview',
        { filename: file.name, content: text },
      );
      setDraft({
        name: preview.name ?? file.name,
        description: preview.description ?? '',
        spec: JSON.stringify(preview.spec ?? {}, null, 2),
      });
      setNotice(`已解析 ${file.name}，确认后创建`);
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      if (upload.current) upload.current.value = '';
    }
  };

  return (
    <PageFrame
      title="Skills"
      desc="技能定义 · 名称、说明与参数"
      action={
        <div className="flex gap-2">
          <input ref={upload} type="file" accept=".json,.md" className="hidden" onChange={(event) => void onFile(event.target.files)} />
          <Button variant="outline" onClick={() => upload.current?.click()}><Upload />导入文件</Button>
          <Button onClick={() => { setDraft({ name: '', description: '', spec: '{\n  "name": "",\n  "params": {}\n}' }); setError(''); setNotice(''); }}><Plus />新建</Button>
        </div>
      }
    >
      {error && <p role="alert" className="mb-3 text-sm text-destructive">{error}</p>}
      {notice && <p role="status" className="mb-3 text-sm text-success">{notice}</p>}

      {draft && (
        <div className="mb-5 grid gap-3 rounded-md border bg-card p-4">
          <div className="grid gap-3 md:grid-cols-2">
            <label className="grid gap-1 text-sm">名称<input className={field} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
            <label className="grid gap-1 text-sm">说明<input className={field} value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} /></label>
          </div>
          <label className="grid gap-1 text-sm">技能定义（JSON）<textarea rows={8} className={`${field} font-mono text-xs`} value={draft.spec} onChange={(event) => setDraft({ ...draft, spec: event.target.value })} /></label>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDraft(null)}>取消</Button>
            <Button onClick={() => void create()}>创建技能</Button>
          </div>
        </div>
      )}

      <Resource value={skills} empty={(rows) => rows.length === 0} emptyText="还没有技能。技能给模型提供可调用的具体能力定义。">
        {(rows) => (
          <div className="space-y-2">
            {rows.map((skill) => {
              const open = openId === skill.id;
              return (
                <div key={skill.id} className="rounded-md border bg-card">
                  <button type="button" onClick={() => setOpenId(open ? null : skill.id)} className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left">
                    <span className="font-mono text-sm font-medium text-primary">{skill.name}</span>
                    <span className="text-xs text-muted-foreground">{skill.description || '无说明'}</span>
                    {skill.format && <span className="ml-auto rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{skill.format}</span>}
                  </button>
                  {open && (
                    <div className="border-t px-4 py-3">
                      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/40 p-3 font-mono text-xs">
                        {JSON.stringify(skill.spec ?? skill, null, 2)}
                      </pre>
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
