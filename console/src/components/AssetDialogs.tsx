import { useState } from "react";
import { DangerConfirm } from "@/components/DangerConfirm";
import { errorText, purgeAsset, retireAsset, type Asset } from "@/lib/service";

function assetDisplayName(asset: Pick<Asset, "id" | "name">): string {
  return asset.name || asset.id;
}

/**
 * Archive a machine. Kept as its own component because both the list row and
 * the detail page open it, and both must send the same request and show the
 * service's refusal verbatim.
 */
export function RetireAssetDialog({
  asset,
  onClose,
  onDone,
}: {
  asset: Asset;
  onClose: () => void;
  onDone: () => void;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const confirm = async () => {
    setBusy(true);
    setError("");
    try {
      await retireAsset(asset.id, note.trim());
      onDone();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DangerConfirm
      title={`归档机器「${assetDisplayName(asset)}」？`}
      description="归档后这台机器会从机器列表、日志筛选和新建执行的目标里隐藏；它做过的一切都保留为历史记录，之后可以随时恢复。"
      consequences={[
        "保留：执行记录、日志、审计、心跳与备注标签，历史仍可查",
        "隐藏：机器列表不再显示，不能再向它派发新的执行任务",
        "可撤销：归档后仍会出现在「已归档」分组里，可一键恢复",
      ]}
      note={{
        label: "归档说明（可选）",
        placeholder: "例如：机器已下线 / 重复登记",
        value: note,
        onChange: setNote,
        maxLength: 2000,
      }}
      confirmLabel="归档机器"
      busyLabel="归档中…"
      busy={busy}
      error={error}
      onCancel={onClose}
      onConfirm={() => void confirm()}
    />
  );
}

/**
 * Permanently delete a machine. The service wants the asset id echoed back as
 * `confirm_asset_id`; the typed confirmation produces exactly that echo.
 */
export function PurgeAssetDialog({
  asset,
  onClose,
  onDone,
}: {
  asset: Asset;
  onClose: () => void;
  onDone: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const confirm = async () => {
    if (typed.trim() !== asset.id) return;
    setBusy(true);
    setError("");
    try {
      await purgeAsset(asset.id, asset.id);
      onDone();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DangerConfirm
      title={`彻底删除机器「${assetDisplayName(asset)}」？`}
      description="彻底删除会把这台机器的记录和关联数据从服务里永久移除，操作不可恢复，也不能撤销。"
      consequences={[
        "永久删除：资产记录、备注标签、连接配置、凭证句柄、心跳与黑匣子数据",
        "永久删除：指向它的历史任务与执行记录",
        "若仍有未解决的执行（claimed / unknown），服务会拒绝删除并说明缺什么条件",
        "只是不再纳管这台机器，请改用「归档机器」：历史保留且可以恢复",
      ]}
      typed={{
        label: `请输入机器 ID「${asset.id}」以确认`,
        expected: asset.id,
        value: typed,
        onChange: setTyped,
        mismatch: "输入须与机器 ID 完全一致，「彻底删除」才会启用。",
      }}
      confirmLabel="彻底删除"
      busyLabel="删除中…"
      busy={busy}
      error={error}
      onCancel={onClose}
      onConfirm={() => void confirm()}
    />
  );
}
