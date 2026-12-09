import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { Plus, Power } from 'lucide-react';
import { PageFrame, field } from '@/components/ConsoleShell';
import { Button } from '@/components/ui/button';
import { Resource } from '@/components/Resource';
import { useService } from '@/lib/use-service';
import { api } from '@/lib/api';
import { errorText, readCustomTasks, readModes, readRoles, type CustomTask, type Mode, type Role } from '@/lib/service';

export const Route = createFileRoute('/tasks/')({
  head: () => ({ meta: [
    { title: '定制任务 · OPS·AI' },
    { name: 'description', content: '定时与触发式 AI 运维任务' },
    { property: 'og:title', content: '定制任务 · OPS·AI' },
    { property: 'og:description', content: '定时与触发式 AI 运维任务' },
    { property: 'og:type', content: 'website' },
    { name: 'twitter:card', content: 'summary' },
  ] }),
  component: TasksPage,
});

type Draft = { name: string; role_id: string; mode: string; kind: 'cron' | 'trigger'; cron: string; trigger_path: string; prompt: string };

const emptyDraft = (roles: Role[], modes: Mode[]): Draft => ({
  name: '',
  role_id: roles[0]?.id ?? '',
  mode: modes.find((mode) => mode.base_behavior === 'readonly')?.id ?? modes[0]?.id ?? 'readonly',
  kind: 'cron',
  cron: '0 3 * * *',
  trigger_path: '',
  prompt: '',
});

function TasksPage() {
  const tasks = useService<CustomTask[]>(readCustomTasks);
  const roles = useService<Role[]>(readRoles);
  const modes = useService<Mode[]>(readModes);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const roleList = roles.status === 'ready' ? roles.data.filter((role) => !role.retired_at) : [];
  const modeList = modes.status === 'ready' ? modes.data : [];

  const create = async () => {
    if (!draft) return;
    setError(''); setNotice('');
    if (!draft.name.trim()) return setError('请填写任务名称');
    if (!draft.role_id) return setError('请选择角色');
    if (!draft.prompt.trim()) return setError('请填写任务指令');
    if (draft.kind === 'cron' && !draft.cron.trim()) return setError('请填写 Cron 计划');
    if (draft.kind === 'trigger' && !draft.trigger_path.trim()) return setError('请填写触发路由');
    setBusy(true);
    try {
      await api.post('/api/v1/custom-tasks', {
        name: draft.name.trim(),
        role_id: draft.role_id,
        mode: draft.mode,
        prompt: draft.prompt,
        ...(draft.kind === 'cron' ? { cron: draft.cron.trim() } : { trigger_path: draft.trigger_path.trim() }),
      });
      setDraft(null);
      setNotice('已创建任务');
      void tasks.reload();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (task: CustomTask) => {
    setError(''); setNotice('');
    try {
      await api.put(`/api/v1/custom-tasks/${encodeURIComponent(task.id)}`, { enabled: !task.enabled });
      void tasks.reload();
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  return (
    <PageFrame
      title="定制任务"
      desc="按 Cron 定时，或由外部请求触发的一次 AI 运维任务"
      action={<Button onClick={() => { setDraft(emptyDraft(roleList, modeList)); setError(''); setNotice(''); }}><Plus />新建任务</Button>}
    >
      {error && <p role="alert" className="mb-3 text-sm text-destructive">{error}</p>}
      {notice && <p role="status" className="mb-3 text-sm text-success">{notice}</p>}

      {draft && (
        <div className="mb-5 grid gap-3 rounded-md border bg-card p-4">
          <div className="grid gap-3 md:grid-cols-2">
            <label className="grid gap-1 text-sm">任务名称<input className={field} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
            <label className="grid gap-1 text-sm">执行角色
              <select className={field} value={draft.role_id} onChange={(event) => setDraft({ ...draft, role_id: event.target.value })}>
                {roleList.map((role) => <option key={role.id} value={role.id}>{role.name}（{role.id}）</option>)}
              </select>
            </label>
            <label className="grid gap-1 text-sm">执行模式
              <select className={field} value={draft.mode} onChange={(event) => setDraft({ ...draft, mode: event.target.value })}>
                {modeList.map((mode) => <option key={mode.id} value={mode.id}>{mode.name} · {mode.base_behavior}</option>)}
              </select>
            </label>
            <label className="grid gap-1 text-sm">类型
              <select className={field} value={draft.kind} onChange={(event) => setDraft({ ...draft, kind: event.target.value as 'cron' | 'trigger' })}>
                <option value="cron">定时（Cron）</option>
                <option value="trigger">触发（HTTP 路由）</option>
              </select>
            </label>
          </div>
          {draft.kind === 'cron' ? (
            <label className="grid gap-1 text-sm">Cron 计划<input className={`${field} font-mono`} placeholder="0 3 * * *" value={draft.cron} onChange={(event) => setDraft({ ...draft, cron: event.target.value })} /></label>
          ) : (
            <label className="grid gap-1 text-sm">触发路由<input className={`${field} font-mono`} placeholder="daily-check" value={draft.trigger_path} onChange={(event) => setDraft({ ...draft, trigger_path: event.target.value })} /></label>
          )}
          <label className="grid gap-1 text-sm">任务指令<textarea rows={4} className={field} placeholder="对所有生产机器执行基线检查并汇总中高危项。" value={draft.prompt} onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} /></label>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDraft(null)}>取消</Button>
            <Button onClick={() => void create()} disabled={busy}>{busy ? '创建中…' : '创建任务'}</Button>
          </div>
        </div>
      )}

      <Resource value={tasks} empty={(rows) => rows.length === 0} emptyText="还没有定制任务。">
        {(rows) => (
          <div className="overflow-hidden rounded-lg border bg-card">
            <table className="w-full text-sm">
              <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="px-4 py-2.5 font-medium">名称</th>
                  <th className="px-4 py-2.5 font-medium">角色</th>
                  <th className="px-4 py-2.5 font-medium">计划 / 触发</th>
                  <th className="px-4 py-2.5 font-medium">状态</th>
                  <th className="px-4 py-2.5 font-medium"></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((task) => (
                  <tr key={task.id} className="border-t">
                    <td className="px-4 py-2.5">{task.name}</td>
                    <td className="px-4 py-2.5 font-mono text-[12px]">{task.role_id}</td>
                    <td className="px-4 py-2.5 font-mono text-[12px] text-muted-foreground">
                      {task.cron ? task.cron : task.trigger ? `/${task.trigger}` : '—'}
                    </td>
                    <td className={`px-4 py-2.5 text-[12px] ${task.enabled ? 'text-success' : 'text-muted-foreground'}`}>
                      ● {task.enabled ? '已启用' : '已停用'}
                    </td>
                    <td className="px-4 py-2.5">
                      <Button size="sm" variant="outline" onClick={() => void toggle(task)}><Power />{task.enabled ? '停用' : '启用'}</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Resource>
    </PageFrame>
  );
}
