# 通用变更验证与恢复

控制面已把 `file.write`、`file.patch`、`file.append`、`service.restart`、`service.reload` 的可选 `params.verification` 扩展到原生 Agent 路径：

- 文件步骤展开为 `__verified_file_v1__`，继续走宿主机 Diff 预览、双哈希审批、基线健康检查、写入后两次探测；`restore_base` 只在连续两次 5xx 且文件未漂移时恢复原字节。
- 服务步骤展开为 `__verified_service_v1__`，不生成文件预览，但审批要求匹配的 `payload_sha256`；验证失败只报告 `UNHEALTHY_MANUAL`，不假装能自动恢复旧服务状态。
- 详细边界、阶段名和宿主机配置要求见 Agent 仓库 `docs/verified-change.md`。旧版 Nginx 专用 `__verified_patch_v1__` 仍被 Agent 兼容，新任务统一使用通用程序标识。

未改变的范围：只支持 Linux Agent、单步变更、宿主机管理员配置的固定健康端点；SSH/本机连接器、多步事务回滚和任意探测 URL 不在本次范围内。
