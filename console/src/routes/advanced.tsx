import { createFileRoute } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { GitFork, Plus, Save, Trash2, X } from 'lucide-react';
import { PageFrame, field } from '@/components/ConsoleShell';
import { Button } from '@/components/ui/button';
import { Notice, Resource } from '@/components/Resource';
import { useService } from '@/lib/use-service';
import {
  checkNameList, createNameList, deleteMode, errorText, forkMode, forkNameList, formatTime, listKindLabels,
  readBindingImpact, readBindings, readModes, readNameLists, saveBinding, saveDerivedMode,
  type Bindings, type ListCheck, type ListKind, type Mode, type NameList, type RuleDraft,
} from '@/lib/service';
import { boundLists, diffRules, lineages, modesUsing, parseHosts, validateRules, type Slot } from '@/lib/namelist-view';

export const Route = createFileRoute('/advanced')({
  head: () => ({ meta: [
    { title: '高级 · OPS·AI' },
    { name: 'description', content: '内置与派生模式、黑白名单版本与绑定' },
    { property: 'og:title', content: '高级 · OPS·AI' },
    { property: 'og:description', content: '内置与派生模式、黑白名单版本与绑定' },
    { property: 'og:type', content: 'website' },
    { name: 'twitter:card', content: 'summary' },
  ] }),
  component: AdvancedPage,
});

const SLOTS: Slot[] = ['readonly_list', 'write_list', 'deny_list'];
const kindOfSlot = (slot: Slot) => slot.replace('_list', '') as ListKind;
const listTitle: Record<ListKind, string> = {
  readonly: '白名单 · 只读清单',
  write: '白名单 · 变更清单',
  deny: '黑名单 · 禁止清单',
};

function AdvancedPage() {
  const [tab, setTab] = useState<'mode' | 'list'>('mode');
  const modes = useService<Mode[]>(readModes);
  const lists = useService<NameList[]>(readNameLists);
  const bindings = useService<Bindings>(readBindings);
  const reloadAll = () => { void modes.reload(); void lists.reload(); void bindings.reload(); };

  const modeRows = modes.status === 'ready' ? modes.data : [];
  const listRows = lists.status === 'ready' ? lists.data : [];
  const bindingRows = bindings.status === 'ready' ? bindings.data : {};

  return (
    <PageFrame title="高级" desc="执行模式、黑白名单版本与绑定">
      <div className="mb-5 flex gap-2">
        <Button variant={tab === 'mode' ? 'default' : 'outline'} onClick={() => setTab('mode')}>模式编辑</Button>
        <Button variant={tab === 'list' ? 'default' : 'outline'} onClick={() => setTab('list')}>黑白名单</Button>
      </div>
      {tab === 'mode' ? (
        <Resource value={modes} empty={(rows) => rows.length === 0} emptyText="读取不到任何模式。">
          {(rows) => (
            <div className="grid gap-4 xl:grid-cols-2 2xl:grid-cols-3">
              {rows.map((mode) => (
                <ModeEditor key={`${mode.id}:${mode.name}:${mode.description}:${mode.readonly_list}:${mode.write_list}:${mode.deny_list}`}
                  mode={mode} modes={rows} lists={listRows} bindings={bindingRows} onChanged={reloadAll} />
              ))}
            </div>
          )}
        </Resource>
      ) : (
        <Resource value={lists}>
          {(rows) => (
            <div className="space-y-10">
              {(['readonly', 'write', 'deny'] as const).map((kind) => (
                <ListSection key={kind} kind={kind} lists={rows.filter((list) => list.kind === kind && !list.retired_at)}
                  modes={modeRows} bindings={bindingRows} onChanged={reloadAll} />
              ))}
            </div>
          )}
        </Resource>
      )}
    </PageFrame>
  );
}

// ------------------------------------------------------------------ modes

function ModeEditor({ mode, modes, lists, bindings, onChanged }: {
  mode: Mode; modes: Mode[]; lists: NameList[]; bindings: Bindings; onChanged: () => void;
}) {
  const bound = boundLists(mode, bindings);
  const [name, setName] = useState(mode.name);
  const [description, setDescription] = useState(mode.description);
  const [slots, setSlots] = useState(bound);
  const [forkName, setForkName] = useState('');
  const [forking, setForking] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [impact, setImpact] = useState('');

  useEffect(() => { setSlots(boundLists(mode, bindings)); }, [mode, bindings]);

  const parent = mode.base_mode ? modes.find((item) => item.id === mode.base_mode) : undefined;
  const dirty = !mode.builtin && (name.trim() !== mode.name || description !== mode.description || SLOTS.some((s) => slots[s] !== bound[s]));

  // Built-in modes rebind one slot at a time on the binding table the engine
  // snapshots per turn. The endpoint treats an absent key as "leave alone".
  const bindBuiltin = async (slot: Slot, value: string) => {
    setError(''); setNotice(''); setImpact('');
    try {
      await saveBinding(mode.id, { [slot]: value || null });
      setNotice('绑定已更新，只影响之后开始的对话');
      onChanged();
      const report = await readBindingImpact(mode.id).catch(() => null);
      if (report?.warning) setImpact(`${report.affected_trigger_count} 个定时/触发任务会在下次运行时使用新绑定。`);
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  // Derived modes: PUT replaces name, description and all three slots at once,
  // so the full triple is always sent.
  const saveDerived = async () => {
    setError(''); setNotice('');
    if (!name.trim()) return setError('请填写模式名称');
    if (modes.some((m) => m.id !== mode.id && m.name === name.trim())) return setError('模式名称已存在');
    setBusy(true);
    try {
      await saveDerivedMode(mode.id, { name: name.trim(), description, ...slots });
      setNotice('已保存');
      onChanged();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };

  const doFork = async () => {
    setError(''); setNotice('');
    if (!forkName.trim()) return setError('请填写新模式的名称');
    if (modes.some((m) => m.name === forkName.trim())) return setError('模式名称已存在');
    setBusy(true);
    try {
      // Pass the built-in's effective bindings: the fork otherwise copies the
      // (empty) per-mode table, not what the built-in actually runs with.
      const created = await forkMode(mode.id, { name: forkName.trim(), ...Object.fromEntries(SLOTS.filter((s) => bound[s]).map((s) => [s, bound[s]])) });
      setNotice(`已派生 ${created.name}`);
      setForking(false);
      setForkName('');
      onChanged();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm(`删除模式「${mode.name}」？`)) return;
    setError(''); setNotice('');
    try {
      await deleteMode(mode.id);
      onChanged();
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  return (
    <div className="flex flex-col gap-3 rounded-md border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-medium">{mode.name}</h2>
        <span className="text-xs text-muted-foreground">
          {mode.builtin ? '内置' : parent ? `Fork · ${parent.name}` : '派生'}
        </span>
      </div>

      {/* The behaviour lane is never editable: a fork that could flip it would
          grant authority by renaming something. */}
      <p className="rounded border bg-muted/50 px-2 py-1.5 text-xs text-muted-foreground">
        行为 · <span className="font-mono text-foreground">{mode.base_behavior}</span>
        <span className="ml-1">（{mode.base_behavior === 'readonly' ? '只读，无变更工具' : mode.base_behavior === 'confirm' ? '变更需人工确认' : '安全变更直接执行'}）</span>
      </p>

      {mode.builtin ? (
        <>
          <p className="text-xs text-muted-foreground">{mode.description || '无说明'}</p>
          <p className="text-[11px] text-muted-foreground">内置模式名称与说明不可修改；需要不同组合请 Fork。</p>
        </>
      ) : (
        <>
          <label className="grid gap-1 text-xs text-muted-foreground">
            模式名称
            <input aria-label={`${mode.name}名称`} className={field} value={name} onChange={(event) => setName(event.target.value)} />
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">
            说明
            <input aria-label={`${mode.name}说明`} className={field} value={description} onChange={(event) => setDescription(event.target.value)} />
          </label>
        </>
      )}
      <p className="break-all font-mono text-[11px] text-muted-foreground">ID · {mode.id}</p>

      <div className="grid gap-2 rounded border bg-muted/30 p-2.5">
        <span className="text-xs font-medium">绑定的名单版本</span>
        {SLOTS.map((slot) => {
          const kind = kindOfSlot(slot);
          const candidates = lists.filter((list) => list.kind === kind && !list.retired_at);
          const value = mode.builtin ? bound[slot] : slots[slot];
          return (
            <label key={slot} className="grid gap-1 text-[11px] text-muted-foreground">
              {listTitle[kind]}
              <select aria-label={`${mode.name}${listKindLabels[kind]}`} className={field} value={value ?? ''}
                onChange={(event) => mode.builtin ? void bindBuiltin(slot, event.target.value) : setSlots({ ...slots, [slot]: event.target.value || null })}>
                <option value="">未绑定</option>
                {value && !candidates.some((c) => c.id === value) && <option value={value}>{value}（已不可用）</option>}
                {candidates.map((list) => (
                  <option key={list.id} value={list.id}>{list.name} · v{list.version}</option>
                ))}
              </select>
            </label>
          );
        })}
        <p className="text-[11px] text-muted-foreground">
          {mode.builtin ? '改绑立即生效于之后开始的对话；进行中的对话保留开始时的名单。' : '只能换名单版本，行为不变。修改后点「保存模式」。'}
        </p>
      </div>

      {forking && (
        <div className="flex flex-wrap items-center gap-2 border-y py-2">
          <input aria-label="新模式名称" className={`${field} max-w-48`} placeholder="新模式名称" value={forkName} onChange={(event) => setForkName(event.target.value)} />
          <Button size="sm" onClick={() => void doFork()} disabled={busy}>创建</Button>
          <Button size="sm" variant="outline" onClick={() => setForking(false)}>取消</Button>
        </div>
      )}

      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {notice && <p role="status" className="text-xs text-success">{notice}</p>}
      {impact && <p className="text-xs text-warning">{impact}</p>}

      <div className="mt-auto flex flex-wrap gap-2">
        {!mode.builtin && (
          <Button size="sm" onClick={() => void saveDerived()} disabled={busy || !dirty}><Save />保存模式</Button>
        )}
        {mode.forkable && (
          <Button size="sm" variant="outline" onClick={() => { setForking(true); setForkName(`${mode.name}副本`); }}>
            <GitFork />Fork
          </Button>
        )}
        {!mode.builtin && (
          <Button size="sm" variant="outline" className="ml-auto" onClick={() => void remove()}>
            <Trash2 />删除
          </Button>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ name lists

function ListSection({ kind, lists, modes, bindings, onChanged }: {
  kind: ListKind; lists: NameList[]; modes: Mode[]; bindings: Bindings; onChanged: () => void;
}) {
  const chains = useMemo(() => lineages(lists), [lists]);
  const [creating, setCreating] = useState(false);

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-medium">{listTitle[kind]} · {chains.length} 份</h2>
        <Button size="sm" variant="outline" onClick={() => setCreating(!creating)}><Plus />新建名单</Button>
      </div>
      {creating && (
        <RuleEditor
          title={`新建${listKindLabels[kind]}`}
          initialName=""
          initialRules={[]}
          submitLabel="创建 v1"
          onCancel={() => setCreating(false)}
          onSubmit={async (name, rules) => {
            await createNameList({ kind, name, rules });
            setCreating(false);
            onChanged();
            return '已创建 v1';
          }}
        />
      )}
      {chains.length === 0 ? (
        <Notice>这类名单还没有内容。</Notice>
      ) : (
        <div className="space-y-3">
          {chains.map((chain) => (
            <ListLineage key={chain[0]!.id} versions={chain} modes={modes} bindings={bindings} onChanged={onChanged} />
          ))}
        </div>
      )}
    </section>
  );
}

/** One list and all its versions, newest first. Edit = publish a new version. */
function ListLineage({ versions, modes, bindings, onChanged }: {
  versions: NameList[]; modes: Mode[]; bindings: Bindings; onChanged: () => void;
}) {
  const latest = versions[0]!;
  const [selectedId, setSelectedId] = useState(latest.id);
  const [editing, setEditing] = useState(false);
  const [check, setCheck] = useState<ListCheck | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!versions.some((v) => v.id === selectedId)) setSelectedId(latest.id);
  }, [versions, selectedId, latest.id]);

  const selected = versions.find((v) => v.id === selectedId) ?? latest;
  const parent = selected.parent_id ? versions.find((v) => v.id === selected.parent_id) : undefined;
  const diff = parent ? diffRules(parent.rules, selected.rules) : null;
  const usedBy = modesUsing(selected.id, modes, bindings);
  const chainUsedBy = versions.flatMap((v) => modesUsing(v.id, modes, bindings).map((m) => `${m.name}→v${v.version}`));

  const runCheck = async () => {
    setError(''); setCheck(null);
    try {
      setCheck(await checkNameList(selected.id));
    } catch (problem) {
      setError(errorText(problem));
    }
  };

  /** Point every mode that used `fromId` at `toId`, keeping their other slots. */
  const rebind = async (fromId: string, toId: string) => {
    for (const mode of modesUsing(fromId, modes, bindings)) {
      const current = boundLists(mode, bindings);
      const slots = SLOTS.filter((s) => current[s] === fromId);
      if (mode.builtin) {
        await saveBinding(mode.id, Object.fromEntries(slots.map((s) => [s, toId])));
      } else {
        await saveDerivedMode(mode.id, { name: mode.name, description: mode.description, ...current, ...Object.fromEntries(slots.map((s) => [s, toId])) });
      }
    }
  };

  return (
    <div className="rounded-md border bg-card">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left">
        <span className="font-medium">{latest.name}</span>
        <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">最新 v{latest.version}</span>
        <span className="font-mono text-[11px] text-muted-foreground">{versions.length} 个版本 · {latest.rules.length} 条规则</span>
        <span className="ml-auto text-xs text-muted-foreground">{chainUsedBy.length ? `绑定：${chainUsedBy.join('、')}` : '未绑定'}</span>
      </button>
      {open && (
        <div className="grid gap-4 border-t px-4 py-3 lg:grid-cols-[13rem_1fr]">
          <div className="space-y-1" aria-label="版本">
            {versions.map((v) => {
              const users = modesUsing(v.id, modes, bindings);
              return (
                <Button key={v.id} variant={v.id === selected.id ? 'secondary' : 'ghost'} className="h-auto w-full flex-wrap justify-start whitespace-normal text-left"
                  onClick={() => { setSelectedId(v.id); setEditing(false); setCheck(null); setNotice(''); setError(''); }}>
                  <span className="font-mono text-primary">v{v.version}</span>
                  <span className="text-xs text-muted-foreground">{formatTime(v.created_at)}</span>
                  <span className="w-full text-[11px] text-muted-foreground">{users.length ? users.map((m) => m.name).join('、') : '未绑定'}</span>
                </Button>
              );
            })}
          </div>

          <div className="min-w-0">
            {editing ? (
              <RuleEditor
                title={`基于 v${selected.version} 发布新版本`}
                initialName={selected.name}
                initialRules={selected.rules}
                submitLabel="发布新版本"
                rebindHint={usedBy.length ? `同时把 ${usedBy.map((m) => m.name).join('、')} 改绑到新版本` : ''}
                onCancel={() => setEditing(false)}
                onSubmit={async (name, rules, rebindToNew) => {
                  const created = await forkNameList(selected.id, { name, rules });
                  if (rebindToNew) await rebind(selected.id, created.id);
                  setEditing(false);
                  setSelectedId(created.id);
                  onChanged();
                  const message = `已发布 v${created.version}${rebindToNew ? '，并已改绑' : ''}`;
                  setNotice(message);
                  return message;
                }}
              />
            ) : (
              <>
                <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-mono">v{selected.version}</span>
                  <span>{selected.name}</span>
                  {parent && <span>· 基于 v{parent.version}</span>}
                  {diff && <span>· 新增 {diff.added.length} / 删除 {diff.removed.length} / 修改 {diff.changed.length}</span>}
                </div>
                <RuleTable rules={selected.rules} diff={diff} />
                <p className="mt-2 break-all font-mono text-[11px] text-muted-foreground">{selected.id}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button size="sm" onClick={() => { setEditing(true); setNotice(''); }}>编辑（发布新版本）</Button>
                  <Button size="sm" variant="outline" onClick={() => void runCheck()}>规则检查</Button>
                  {selected.id !== latest.id && <Button size="sm" variant="ghost" onClick={() => setSelectedId(latest.id)}>查看最新</Button>}
                </div>
                <p className="mt-2 text-[11px] text-muted-foreground">已有版本不会被改写：编辑会生成新版本，进行中的对话仍使用开始时的版本。</p>
              </>
            )}
            {notice && <p role="status" className="mt-2 text-xs text-success">{notice}</p>}
            {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
            {check && (
              <div className="mt-3 rounded border bg-background p-3 text-xs">
                <p className={check.dead_rules.length || check.overlaps.length ? 'text-warning' : 'text-success'}>
                  {check.rule_count} 条规则 · 冗余 {check.dead_rules.length} · 与禁止清单冲突 {check.overlaps.length}
                </p>
                {check.dead_rules.map((d) => <p key={`d-${d.rule_id}`} className="mt-1 font-mono text-muted-foreground">冗余 {d.rule_id}（{d.action}，{d.scope}）被 {d.covered_by} 覆盖</p>)}
                {check.overlaps.map((o, i) => <p key={`o-${i}`} className="mt-1 font-mono text-muted-foreground">冲突 {o.allow_rule} × {o.deny_rule}：{o.action}{o.hosts_affected.length ? ` @ ${o.hosts_affected.join(', ')}` : ''}</p>)}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function RuleTable({ rules, diff }: { rules: RuleDraft[]; diff: ReturnType<typeof diffRules> | null }) {
  if (!rules.length) return <p className="text-xs text-muted-foreground">该版本没有规则。</p>;
  const mark = (id: string) => (diff?.added.includes(id) ? 'text-success' : diff?.changed.includes(id) ? 'text-warning' : '');
  return (
    <div className="max-h-80 overflow-auto rounded border">
      <table className="w-full table-fixed text-xs">
        <thead className="bg-muted text-left text-muted-foreground">
          <tr><th className="px-2 py-1.5 font-medium">规则 ID</th><th className="px-2 py-1.5 font-medium">动作</th><th className="px-2 py-1.5 font-medium">主机标签</th><th className="px-2 py-1.5 font-medium">说明</th></tr>
        </thead>
        <tbody>
          {rules.map((rule) => (
            <tr key={rule.rule_id} className={`border-t ${mark(rule.rule_id)}`}>
              <td className="break-all px-2 py-1.5 font-mono">{rule.rule_id}</td>
              <td className="break-all px-2 py-1.5 font-mono">{rule.action}</td>
              <td className="break-words px-2 py-1.5">{rule.hosts.length ? rule.hosts.join(', ') : '全部'}</td>
              <td className="break-words px-2 py-1.5 text-muted-foreground">{rule.note || '—'}</td>
            </tr>
          ))}
          {diff?.removed.map((id) => (
            <tr key={`removed-${id}`} className="border-t text-destructive line-through"><td className="px-2 py-1.5 font-mono" colSpan={4}>{id}（本版本删除）</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type RowDraft = { rule_id: string; action: string; hosts: string; note: string };

function RuleEditor({ title, initialName, initialRules, submitLabel, rebindHint = '', onCancel, onSubmit }: {
  title: string;
  initialName: string;
  initialRules: RuleDraft[];
  submitLabel: string;
  rebindHint?: string;
  onCancel: () => void;
  onSubmit: (name: string, rules: RuleDraft[], rebind: boolean) => Promise<string>;
}) {
  const [name, setName] = useState(initialName);
  const [rows, setRows] = useState<RowDraft[]>(() => initialRules.map((r) => ({ rule_id: r.rule_id, action: r.action, hosts: r.hosts.join(', '), note: r.note })));
  const [rebindToNew, setRebindToNew] = useState(Boolean(rebindHint));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const update = (index: number, patch: Partial<RowDraft>) => setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const submit = async () => {
    setError('');
    if (!name.trim()) return setError('请填写名单名称');
    const rules = rows.map((row) => ({ rule_id: row.rule_id.trim(), action: row.action.trim(), hosts: parseHosts(row.hosts), note: row.note.trim() }));
    const problem = validateRules(rules);
    if (problem) return setError(problem);
    setBusy(true);
    try {
      await onSubmit(name.trim(), rules, rebindToNew);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded border bg-background p-3">
      <div className="mb-2 flex items-center justify-between"><span className="text-sm font-medium">{title}</span></div>
      <label className="grid gap-1 text-xs text-muted-foreground">名单名称<input aria-label="名单名称" className={field} value={name} onChange={(e) => setName(e.target.value)} /></label>
      <div className="mt-3 space-y-2">
        {rows.map((row, index) => (
          <div key={index} className="grid gap-1.5 sm:grid-cols-[1fr_1fr_1fr_1.2fr_auto]">
            <input aria-label={`规则 ${index + 1} ID`} className={`${field} font-mono text-xs`} placeholder="规则 ID" value={row.rule_id} onChange={(e) => update(index, { rule_id: e.target.value })} />
            <input aria-label={`规则 ${index + 1} 动作`} className={`${field} font-mono text-xs`} placeholder="动作，如 service.restart" value={row.action} onChange={(e) => update(index, { action: e.target.value })} />
            <input aria-label={`规则 ${index + 1} 主机标签`} className={`${field} text-xs`} placeholder="主机标签，逗号分隔；空=全部" value={row.hosts} onChange={(e) => update(index, { hosts: e.target.value })} />
            <input aria-label={`规则 ${index + 1} 说明`} className={`${field} text-xs`} placeholder="说明" value={row.note} onChange={(e) => update(index, { note: e.target.value })} />
            <Button size="icon" variant="ghost" aria-label={`删除规则 ${index + 1}`} onClick={() => setRows(rows.filter((_, i) => i !== index))}><X /></Button>
          </div>
        ))}
        <Button size="sm" variant="outline" onClick={() => setRows([...rows, { rule_id: `rule-${rows.length + 1}`, action: '', hosts: '', note: '' }])}><Plus />添加规则</Button>
      </div>
      {rebindHint && (
        <label className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" checked={rebindToNew} onChange={(e) => setRebindToNew(e.target.checked)} />{rebindHint}
        </label>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void submit()} disabled={busy}><Save />{busy ? '提交中…' : submitLabel}</Button>
        <Button size="sm" variant="outline" onClick={onCancel}>取消</Button>
      </div>
    </div>
  );
}
