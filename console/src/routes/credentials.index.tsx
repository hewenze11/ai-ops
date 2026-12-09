import { createFileRoute, Link } from '@tanstack/react-router';
import { Pencil } from 'lucide-react';
import { DataTable, PageFrame } from '@/components/ConsoleShell';
import { Button } from '@/components/ui/button';
import { Resource } from '@/components/Resource';
import { useService } from '@/lib/use-service';
import { credentialKindLabels, credentialRouteId, readAssets, readCredentials, relativeTime, type Asset } from '@/lib/service';

export const Route = createFileRoute('/credentials/')({
  head: () => ({ meta: [
    { title: '凭证 · OPS·AI' },
    { name: 'description', content: '凭证句柄与用途说明 · 值保留在被管理主机上' },
    { property: 'og:title', content: '凭证 · OPS·AI' },
    { property: 'og:description', content: '凭证句柄与用途说明 · 值保留在被管理主机上' },
    { property: 'og:type', content: 'website' },
    { name: 'twitter:card', content: 'summary' },
  ] }),
  component: CredentialsPage,
});

/**
 * Credentials are handles, not secrets: the service stores id, name, note and
 * where the secret was found — never the value. The SSH login credential a
 * connector uses is indexed here as kind `connector`, so each machine's login
 * credential shows up beside the ones its agent discovered.
 */
function CredentialsPage() {
  const response = useService(readCredentials);
  const assets = useService<Asset[]>(readAssets);

  const nameOf = (assetId?: string) => {
    if (!assetId) return '—';
    if (assets.status !== 'ready') return assetId;
    const found = assets.data.find((asset) => asset.id === assetId);
    return found?.name || assetId;
  };

  return (
    <PageFrame
      title="凭证"
      desc="唯一标识与用途说明 · 明文值不经过控制台，服务端只存引用"
    >
      <Resource
        value={response}
        empty={(data) => data.items.length === 0}
        emptyText="还没有登记任何凭证句柄。SSH 机器的登录凭证会在连接配置保存后自动出现在这里。"
      >
        {(data) => {
          // Login credentials first: they are what the operator usually looks for.
          const items = [...data.items].sort((a, b) => Number(b.kind === 'connector') - Number(a.kind === 'connector'));
          return (
            <div className="space-y-4">
              <DataTable
                cols={['名称 / 唯一 ID', '所属机器', '类型', '来源', '注释', '最近发现', '操作']}
                rows={items.map((item) => [
                  <div className="min-w-0">
                    <div className="font-sans">{item.name || item.id}</div>
                    <div className="mt-1 break-all text-[10px] text-muted-foreground">{item.id}</div>
                  </div>,
                  <Link to="/machines/$id" params={{ id: item.asset_id }} className="text-primary hover:underline">{nameOf(item.asset_id)}</Link>,
                  <span className={item.kind === 'connector' ? 'text-primary' : ''}>{credentialKindLabels[item.kind] ?? item.kind}</span>,
                  <span className="break-all text-[12px] text-muted-foreground">{item.source || '—'}</span>,
                  <span className="block font-sans text-xs">{item.note || '—'}</span>,
                  <span className="text-[12px] text-muted-foreground">{relativeTime(item.last_seen_at)}</span>,
                  <Button asChild size="icon" variant="ghost" title="凭证详情">
                    <Link to="/credentials/$id" params={{ id: credentialRouteId(item) }} aria-label={`编辑 ${item.name || item.id}`}><Pencil /></Link>
                  </Button>,
                ])}
              />
              <p className="text-xs text-muted-foreground">共 {items.length} 条 · 涉及 {Object.keys(data.counts_by_asset).length} 台机器</p>
              <div className="rounded-md border border-dashed bg-card/50 px-4 py-3 text-xs text-muted-foreground">
                凭证值不经过控制台。SSH 登录凭证由连接器保存，仅用于该机器登录；其余句柄由执行器在主机上发现。
                若模型读取时命中脱敏规则，聊天里会出现「敏感命中」卡片等待人工解锁。
              </div>
            </div>
          );
        }}
      </Resource>
    </PageFrame>
  );
}
