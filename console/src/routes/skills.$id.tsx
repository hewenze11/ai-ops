import { createFileRoute, Link } from '@tanstack/react-router';
import { useState } from 'react';
import { PageFrame } from '@/components/ConsoleShell';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/Resource';
import { useService } from '@/lib/use-service';
import { api } from '@/lib/api';
import { errorText, readSkills } from '@/lib/service';

export const Route = createFileRoute('/skills/$id')({
  head: ({ params }) => ({ meta: [
    { title: `${params.id} · Skills · OPS·AI` },
    { name: 'description', content: '技能定义与编辑' },
    { property: 'og:title', content: `${params.id} · Skills · OPS·AI` },
    { property: 'og:description', content: '技能定义与编辑' },
    { property: 'og:type', content: 'website' },
    { name: 'twitter:card', content: 'summary' },
  ] }),
  component: SkillPage,
});

function SkillPage() {
  const { id } = Route.useParams();
  const skills = useService(readSkills);
  const [spec, setSpec] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const skill = skills.status === 'ready' ? skills.data.find((item) => item.id === id) : null;

  if (skills.status === 'ready' && !skill) {
    return (
      <PageFrame title="技能不存在" desc={id} action={<Link to="/skills" className="text-sm text-primary hover:underline">返回 Skills</Link>}>
        <Notice>这个 ID 下没有技能。</Notice>
      </PageFrame>
    );
  }
  if (!skill) {
    return <PageFrame title="Skills" desc="读取中…"><Notice>正在读取技能…</Notice></PageFrame>;
  }

  const value = spec ?? JSON.stringify(skill.spec ?? skill, null, 2);

  const save = async () => {
    setError(''); setNotice('');
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return setError('技能定义必须是合法 JSON');
    }
    try {
      await api.put(`/api/v1/skills/${encodeURIComponent(skill.id)}`, { spec: parsed });
      setNotice('已保存');
      void skills.reload();
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  const remove = async () => {
    if (!window.confirm(`删除技能「${skill.name}」？`)) return;
    try {
      await api.del(`/api/v1/skills/${encodeURIComponent(skill.id)}`);
      window.location.href = '/skills';
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  return (
    <PageFrame
      title={skill.name}
      desc={skill.description || '无说明'}
      action={<Link to="/skills" className="text-sm text-primary hover:underline">返回 Skills</Link>}
    >
      <div className="space-y-3">
        <textarea
          aria-label="技能定义"
          rows={18}
          className="w-full rounded-md border bg-card p-3 font-mono text-xs outline-none focus:shadow-glow"
          value={value}
          onChange={(event) => setSpec(event.target.value)}
        />
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {notice && <p role="status" className="text-sm text-success">{notice}</p>}
        <div className="flex justify-between">
          <Button variant="outline" onClick={() => void remove()}>删除</Button>
          <Button onClick={() => void save()}>保存</Button>
        </div>
      </div>
    </PageFrame>
  );
}
