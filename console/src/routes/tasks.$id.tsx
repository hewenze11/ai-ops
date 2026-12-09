import { createFileRoute, Link } from '@tanstack/react-router';
import { useState } from 'react';
import { PageFrame, field } from '@/components/ConsoleShell';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/Resource';
import { useService } from '@/lib/use-service';
import { api } from '@/lib/api';
import { errorText, readCustomTasks } from '@/lib/service';

export const Route = createFileRoute('/tasks/$id')({
  head: () => ({ meta: [
    { title: '编辑任务 · OPS·AI' },
    { name: 'description', content: '编辑定时或触发任务' },
    { property: 'og:title', content: '编辑任务 · OPS·AI' },
    { property: 'og:description', content: '编辑定时或触发任务' },
    { property: 'og:type', content: 'website' },
    { name: 'twitter:card', content: 'summary' },
  ] }),
  component: TaskPage,
});

function TaskPage() {
  const { id } = Route.useParams();
  const tasks = useService(readCustomTasks);
  const [name, setName] = useState<string | null>(null);
  const [cron, setCron] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const task = tasks.status === 'ready' ? tasks.data.find((item) => item.id === id) : null;

  if (tasks.status === 'ready' && !task) {
    return (
      <PageFrame title="任务不存在" desc={id} action={<Link to="/tasks" className="text-sm text-primary hover:underline">返回任务</Link>}>
        <Notice>这个 ID 下没有任务。</Notice>
      </PageFrame>
    );
  }
  if (!task) {
    return <PageFrame title="定制任务" desc="读取中…"><Notice>正在读取任务…</Notice></PageFrame>;
  }

  const save = async () => {
    setError(''); setNotice('');
    try {
      await api.put(`/api/v1/custom-tasks/${encodeURIComponent(task.id)}`, {
        name: name ?? task.name,
        ...(task.cron ? { cron: cron ?? task.cron } : {}),
      });
      setNotice('已保存');
      void tasks.reload();
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  return (
    <PageFrame
      title={task.name}
      desc={`${task.cron ? `Cron ${task.cron}` : task.trigger ? `触发 /${task.trigger}` : '无计划'} · 角色 ${task.role_id}`}
      action={<Link to="/tasks" className="text-sm text-primary hover:underline">返回任务</Link>}
    >
      <div className="grid gap-3 rounded-md border bg-card p-4">
        <label className="grid gap-1 text-sm">任务名称<input className={field} value={name ?? task.name} onChange={(event) => setName(event.target.value)} /></label>
        {task.cron && (
          <label className="grid gap-1 text-sm">Cron 计划<input className={`${field} font-mono`} value={cron ?? task.cron} onChange={(event) => setCron(event.target.value)} /></label>
        )}
        <label className="grid gap-1 text-sm">任务指令<textarea rows={5} className={field} readOnly value={task.prompt ?? ''} /></label>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {notice && <p role="status" className="text-sm text-success">{notice}</p>}
        <div className="flex justify-end"><Button onClick={() => void save()}>保存</Button></div>
      </div>
    </PageFrame>
  );
}
