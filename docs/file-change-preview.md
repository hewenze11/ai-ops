# 文件改动：副本 → diff → 人工确认 → 覆盖

状态：设计稿（未实现）
适用：`propose_change` 的文件类动作（`file.write` / `file.append`，新增 `file.patch`）

## 1. 要解决的问题

现在的写文件是「模型把整份新内容交上来，人点同意，覆盖」。三个真实缺陷：

1. **人看不到"改了什么"**。`inbox._approval_view()` 把 `params` 原样交给前端，
   `file.write` 的 `params.content` 是整份文件正文（上限 1MB）。审批卡上是一坨
   全文，人只能判断"要不要相信这个模型"，判断不了"这行配置改得对不对"。
2. **原件没有副本**。Agent 端 `changes._atomic_write()` 是 tmp + rename，保权限、
   不半写，但覆盖完原件就没了。写坏了没有依据回滚，平台库的备份是 SQLite 的，
   不含被改的目标文件。
3. **批准的不是"文件当前的样子"**。`payload_hash` 覆盖 argv + params，防得住
   "批 A 跑 B"，但没绑定"提案时读到的原件内容"。提案到执行之间文件被别人改过，
   仍然按批准内容整体覆盖，别人的改动被静默吃掉。

另外有个模型侧的硬限制放大了事故概率：`read_file` 只读 64KB
（`ai_ops_agent/readonly.py` 的 `limit = 65536`）。文件超过 64KB 时模型看到的
是被截断的正文，让它"整体重写"必然丢内容。

## 2. 目标

AI 改文件 = 复制原件 → 在副本上改 → 拿副本和原件对比出 diff → 人看 diff 确认 →
确认后用副本覆盖原件（原件留备份）。并且：

- diff 必须由**主机端从真实文件**算出，模型伪造不了；
- 批准的内容必须等于写入的内容（结果哈希绑定）；
- 原件在批准后被别人改过 → 拒绝执行，不覆盖；
- 写坏了能用备份回滚。

## 3. 非目标

- 不做通用编辑器（不支持二进制、不支持整目录批量重写）。
- 不允许模型绕过 diff 直接覆盖大文件（这正是要堵的路）。
- 不改变 `shell.run` 的定位（永远要人批、永远不进触发器）。

## 4. 动作表面

### 4.1 新动作 `file.patch`

```
file.patch
  params:
    path:       绝对路径（复用现有 path 校验 + BASELINE_DENY_PATHS）
    base_sha256: 提案时读到的原件内容 sha256（hex）
    edits:       [{old_text, new_text}, ...]，1..20 条
  program:  '__builtin_patch__'
  identity: 'file:' + path
  risk:     high
  auto_approvable: false      # 和 file.write 一样，永不给触发器
```

`edits` 的规则（主机端强制，不靠模型自觉）：

- 每条 `old_text` 必须在文件里**恰好出现一次**；0 次 → `PATCH_CONTEXT_NOT_FOUND`，
  2 次以上 → `PATCH_CONTEXT_AMBIGUOUS`。这条规则就是"改到的位置是对的"。
- 按顺序应用；后一条的 `old_text` 在前一条应用后的文本里匹配。
- `new_text` 允许为空（删除）。
- 结果 hash 由主机端算，不接受模型报价。

### 4.2 既有动作的处理

| 动作 | 改造 |
|---|---|
| `file.write` | 目标**已存在** → 走同一条预览闸门，diff = 全文旧 vs 全文新；目标**不存在** → 允许，卡片标注"新建文件"，`base_sha256 = null`，主机端要求文件确实不存在 |
| `file.append` | 走预览闸门，diff 恒为末尾新增若干行 |
| 其它动作 | 不动（`service.*`/`k8s.*` 的 argv 本身就是审阅对象） |

## 5. 流程（一次 file.patch 的生命周期）

```
模型 propose_change(actions=[{action:'file.patch', params:{...}}])
        │
        ▼
控制面 normalize() → payload 里 preview=true，task.state='previewing'
        │  （不写主机、不进 awaiting_approval）
        ▼
Agent claim → changes.execute(preview 分支)：
   1. 读目标文件，算 base_sha256，与 payload 里的比对：不一致 → PREVIEW_BASE_MISMATCH（提案后文件变了，重新读）
   2. 在内存副本上按 edits 应用，失败带上具体哪条
   3. difflib.unified_diff 生成 patch 文本（含上下文 3 行）
   4. 副本落到 /var/lib/ai-ops-agent/pending/<task_id>/，原件与结果各一份（0600）
   5. 返回 preview 对象，**不写目标路径**
        │
        ▼
控制面 report：payload.preview 为真 → 写入 task_previews，task.state='awaiting_approval'
        │  （turn 继续 parked，模型拿不到工具结果，还在等）
        ▼
收件箱卡片：unified diff（行号、±统计、路径、base/result sha、文件大小）
        │
   批准 ──▶ task.state='queued'，payload 追加 preview_sha256
        │
        ▼
Agent claim → 真正应用：
   1. 重算目标文件 sha：与 base_sha256 不一致 → FILE_CHANGED_SINCE_APPROVAL（拒绝，不覆盖）
   2. 重新按 edits 应用，逐条唯一匹配
   3. 结果 sha 必须等于 result_sha256 → 否则 PATCH_RESULT_MISMATCH
   4. 原件备份到 /var/lib/ai-ops-agent/backups/files/<UTC 时间>-<task前8位>-<文件名>
   5. tmp + rename 原子写，沿用原 mode（现有 _atomic_write 的行为保留）
   6. 回执里带 diff 统计和备份路径
   弃权/拒绝 ──▶ task.state='rejected'，pending 目录按 retention 清理，主机零改动
```

## 6. 数据结构

### 6.1 新表 `task_previews`

```sql
CREATE TABLE task_previews(
  task_id        TEXT PRIMARY KEY,
  path           TEXT NOT NULL,
  base_sha256    TEXT NOT NULL,
  result_sha256  TEXT NOT NULL,
  diff           TEXT NOT NULL,      -- unified diff，最多 512KB，超出截断并置 truncated
  added          INTEGER NOT NULL,
  removed        INTEGER NOT NULL,
  file_mode      TEXT,               -- 例如 0644
  file_size      INTEGER,
  truncated      INTEGER NOT NULL DEFAULT 0,
  created_at     REAL NOT NULL
);
```

`preview_sha256 = sha256(path, base_sha256, result_sha256, edits, asset_id, run_as)`，
批准时写进 `payload.approval.preview_sha256`，Agent 应用前重算校验。

### 6.2 任务状态

新增 `previewing`。涉及的位置（都是 `state IN (...)` 列表，逐个补）：

- `app.py` claim 的候选查询（`t.state='queued'` → `('queued','previewing')`，且
  `previewing` 只匹配 `payload.preview` 为真的任务）；
- `app.py` 的 busy 判定（`awaiting_approval','claimed','unknown'` 加 `'previewing'`）：
  同一主机同时只允许一个写意图在途；
- report 接口按 `payload.preview` 分流，不把预览回执当成任务完成；
- `retention.py` 清理 `previewing` 超时任务（与 `unknown` 同策略）。

### 6.3 卡片字段

`inbox._approval_view()` 增加：

```json
"preview": {
  "path": "/etc/nginx/conf.d/app.conf",
  "base_sha256": "...", "result_sha256": "...",
  "added": 3, "removed": 1, "diff": "--- a/... +++ b/... @@ ...",
  "file_mode": "0644", "file_size": 2211, "truncated": false
}
```

`file.write` 的 `params.content` 在卡片上不再直出全文，替换为 `preview.diff`
（新建文件时给前 200 行 + 总行数）。

## 7. 安全性质（逐条对应威胁）

| 威胁 | 处置 |
|---|---|
| 模型伪造 diff 骗批准 | diff 由主机端读真实文件算出，模型只交 edits |
| 批了 A、跑了 B | 现有 `payload_hash` 已覆盖 argv+params；再加 `preview_sha256` 绑定 base/result |
| 批准后文件被别人改 | 应用前重算 base_sha256，不一致直接拒绝 |
| 改错位置（同名串多处） | `old_text` 唯一匹配，否则拒绝 |
| 大文件被截断后整体重写 | 大文件只能 patch；`file.write` 对已存在文件走 diff 审阅；`read_file` 截断处返回 `truncated` 提示 |
| 写坏无法回滚 | 覆盖前备份原件，保留 30 天，回滚走同一条 patch 审批 |
| 无人值守自动写 | `file.patch`/`file.write`/`file.append` 都在 `NEVER_AUTO`，触发器一律拒绝 |

## 8. 失败与边界

- **二进制文件**：`\x00` 出现即拒绝（`PATCH_BINARY_FILE`），不做含糊的"二进制 diff"。
- **符号链接**：解析后拒绝（`PATCH_SYMLINK`）——目标是链接时，"改这个文件"的语义
  取决于链接指向，审批人看不到。
- **超大 diff**：>512KB 或 >5000 行 → 存统计 + 前 500 行，`truncated=true`，
  卡片提示"仅显示前 500 行，完整 patch 可下载"。绝不静默截断。
- **编辑条数**：1..20；整个 change set 仍受 `MAX_ACTIONS=10` 约束。
- **同一路径并发**：两个待批 patch 同路径 → 后批的一个在应用时 base 不匹配而失败，
  这是正确行为（不排队，避免"批的是什么"漂移）。
- **文件不存在**：`file.write` 新建可以；`file.patch` 要求文件存在。
- **权限**：SSH 资产走 SFTP，写入用连接器登录账号（通常是 root），**写完把原文件的 owner/group/mode 还原**；Agent 资产由 Agent 进程身份写。两侧都还没有“以 `run_as` 身份写”——这是既有行为（旧 `file.write` 一样），单独列在“未完成”里。

## 9. 代码改动清单

控制面（`projects/ai-ops`）：

- `ai_ops/actions.py`：`ACTIONS['file.patch']`、`_check_param` 增加 `edits`/`sha256` 类型、
  `expand()` 里 `preview=True`、`payload_hash` 纳入 `preview_sha256`。
- `ai_ops/turns.py`：`PROPOSE_CHANGE_SPEC` 的 enum 自动跟随 `ACTIONS`（无需手改）；
  创建任务时对含文件动作的 step 置 `payload.preview=true`。
- `ai_ops/inbox.py`：`_approval_view` 增加 `preview` 字段。
- `ai_ops/app.py`：`previewing` 状态、claim 查询、report 分流、busy 判定。
- `ai_ops/backup.py` / 迁移：建 `task_previews`（schema 11）。
- `ai_ops/retention.py`：预览超时清理。

Agent（`projects/ai-ops-agent`）：

- `ai_ops_agent/changes.py`：`BUILDERS['file.patch']`、预览分支、`_apply_edits`、
  `_backup_original`、`preview_sha256` 校验、`NEVER_AUTO` 增补。
- `ai_ops_agent/agent.py`：claim 到 `preview` 任务时的回执字段。
- `tests/test_changes.py`：base 漂移、唯一匹配、结果 hash、备份存在性。

前端（交 Opus，`scratch/lovable-fe`）：

- `components/InboxCards.tsx`：diff 查看器（unified、上下文折叠、±统计、复制/下载 .patch）。
- `routes/tasks.$id.tsx`：任务详情复用同一查看器。

## 10. 实施分期（每期独立可验收）

1. ✅ **动作与执行**（2026-12-08 完成）：`file.patch` 定义 + 两条执行路径 + 单测 + 真机验证
2. ✅ **预览闸门**（2026-12-08 完成）：`previewing` 状态 + 主机端 diff + `task_previews` + 卡片字段 + 审计事件 `change.previewed`
3. **前端 diff 卡片**（Opus）
4. **回滚**：`file.restore`（从备份恢复，同样走 patch 审批）

预计：第 1 期约 250 行 + 12 个测试；第 2 期约 350 行 + 15 个测试。

## 11. 备选方案与取舍

**备选：模型自带 old_text，控制面直接算 diff（省一次主机往返）。**
不采用。省下的是一次往返，代价是审批人看到的是模型口述的"原文"，模型可以把危险
改动包装成无害的样子，而这正是本设计要消除的信任点。只保留一个例外：`file.write`
新建文件时没有原文件，本来就不存在 diff。


## 12. 阶段 1 实施记录（2026-12-08）

改了什么：

- 控制面 `ai_ops/actions.py`：`file.patch`（`params = path / base_sha256 / edits`，
  `auto_approvable=False`）；`_check_param` 新增 `sha256`、`edits` 两种类型；上限
  `MAX_EDITS=20`、单条改动 256KB。
- 控制面 `ai_ops/filepatch.py`（新）：SFTP 上的 apply —— 校验 sha、逐条唯一匹配、
  备份、保留 owner/mode、`posix_rename` 原子替换。属性还原失败就放弃这次写入，
  不把 root 拥有的配置留在服务账号该有的位置上。
- 控制面 `ai_ops/connector_ssh.py`：`_run_change` 遇到 `__builtin_*` 走
  `_run_builtin`（SFTP），不再拼远程命令行；`file.write`/`file.append` 在 SSH 资产上
  明确返回 `BUILTIN_NOT_SUPPORTED_OVER_SSH`（它们本来就跑不了，只是以前的错很隐晦）。
- Agent `ai_ops_agent/changes.py`：`BUILDERS['file.patch']`、参数校验、`_patch`
  （base 校验 → 唯一匹配 → 备份到 `BACKUP_ROOT` → 字节级原子写，
  CRLF 不被改写）、`NEVER_AUTO` 增补。
- 测试：控制面 `tests/test_actions.py`（+6）、`tests/test_filepatch.py`（新，7）、
  `tests/test_connector_ssh.py`（+2）；Agent `tests/test_changes.py`（+11）、
  `tests/test_cross_repo_parity.py`（+13，新增两边的动作表一致性校验）。

验证：

- 后端全量 `774 passed`（本地，321s）；Agent 全量 `144 passed, 35 skipped`。
- 真机（8.140.32.209）`filepatch` 8/8：内容替换、mode 0640 还原、owner 1001 还原、
  备份 0600 且内容为原件、陈旧 base 拒绝、歧义上下文拒绝。

两个已知边界（不是缺陷，是尚未做的部分）：

- SSH 资产上只能 patch，不能新建文件（`file.write` 未在 SSH 侧实现）。
- 两条路径都还没有“以 `run_as` 账号身份写文件”：SSH 侧靠事后还原 owner/mode 兜住，
  Agent 侧以 Agent 进程身份写。真正的做法是 Agent 侧用子进程降权写、SSH 侧用
  `sudo -n -u <run_as>` 装临时文件；留到阶段 2 一起处理，因为那时本来就要动写路径。



## 13. 阶段 2 实施记录（2026-12-08）

改了什么：

- `ai_ops/previews.py`（新）：`task_previews` 表迁移、`needs_preview()`、
  `absorb()`（校验预览与 payload 逐字段一致 → 落库 → 任务转 `awaiting_approval`
  → 审计 `change.previewed`）、`view()`（卡片字段）、`clamp()`（512KB / 5000 行封顶）。
- `app.py`：`Result` 增加 `previews` 字段；`report_result` 在预览回执时吸收而不结算；
  预览任务报「成功但没有 diff」→ 409；预览与提案不符 → 409 `Preview does not match`；
  `claim` 允许领取 `previewing`，busy 集合加入 `previewing`；`approve` 清空 `result`
  并把 `previewed` 记进审计（只在为真时出现，保持既有事件形状）。
- `turns.py`：含 `file.patch` 的变更集建任务时 `state='previewing'`、`payload.preview=True`
  （`propose_change` 与 `start_task` 两条路径都覆盖）。
- `connector_ssh.py`：`_run_change` 预览分支（`_run_change_preview`）；`run()` 里
  预览不结算、且「该有预览却没有」强制判失败（`PREVIEW_INVALID`），不会把
  「模型以为改了文件」当成成功。
- `filepatch.py`：`preview()` 与 `apply()` 共用 `apply_edits`，保证「预览说能应用」
  与「应用」不会出现分歧。
- Agent `changes.py`：`preview_patch()` / `_preview_run()`；非文件步骤一律标
  `previewed` 不执行（否则 reload 会跑在未批准的改动前面）。
- `inbox.py`：卡片新增 `previews`，并且**在脱敏之后附加**：diff 是让人判断的对象，
  把其中一行（配置里的密码）打码等于把改动藏起来；卡片本身是 admin-only。

三个判断，写下来免得以后被"优化"掉：

1. **没有单独加 `preview_sha256`。** 结果内容 = 哈希过的 edits 作用在哈希校验过的
   base 内容上，是确定函数；再加一层哈希只是重复。真正防篡位的是 base 校验。
2. **预览失败不建卡片。** base 不匹配、上下文缺失/歧义都直接回给模型（它重新读文件再来），
   人不需要审一个注定失败的补丁。
3. **同一变更集里非文件步骤在预览阶段不执行。** "先改配置再 reload" 必须整体批准后
   才按顺序跑。

验证：

- 后端全量 `787 passed`（本地 330s）；Agent 全量 `148 passed, 35 skipped`。
- 新增测试：`tests/test_previews.py`（9）、`filepatch.preview`（3）、
  `connector_ssh` 预览路由（2）、Agent 预览（4）。
- 真机（8.140.32.209）预览 7/7：diff 由真实文件算出、预览不动文件、预览的
  `result_sha256` 与随后 apply 落盘的字节哈希一致、陈旧 base 拒绝。

还没做：前端 diff 卡片（第 3 期，交 Opus）；`file.write` 对已存在文件走同一闸门；
回滚 `file.restore`。


## 14. 阶段 2 实施记录（2026-12-09，续）

### 14.1 `file.restore`：把改动退回去

新动作 `file.restore`（program `__builtin_restore__`），params
`{path, base_sha256, backup_id, backup_sha256}`，`auto_approvable: false`，进入
`NEVER_AUTO` 与 `PREVIEW_ACTIONS`。四层防护：

1. `backup_id` 必须匹配平台自己的命名（`时间-内容哈希前12位-原文件名`），
   `../`、绝对路径、手放进来的文件一律 `RESTORE_BACKUP_ID_INVALID`；
2. 当前文件必须等于 `base_sha256`、备份字节必须等于 `backup_sha256`，
   否则 `RESTORE_BACKUP_MISMATCH`；
3. 先预览真实 diff，再批准；
4. 写回前把当前内容再备份一份（回执里带 `previous <备份名>`），回滚本身可回滚。

### 14.2 `file.write` / `file.append` 进同一道闸门

- `file.write` 的 `base_sha256` 可选：`null` 表示“新建”，主机端要求文件不存在
  （否则 `CREATE_TARGET_EXISTS`）；有 base 时必须与磁盘现状一致，写前备份。
- `file.append` 的 `base_sha256` 必填：不绑定的追加会把别人在这期间写的行一起覆盖掉。
- `actions.expand()` 支持可选参数（spec 的 `optional` 集合），`params` 里显式保留
  `base_sha256: null`，`previews.absorb()` 以两侧同时为 `None` 对齐。
- SSH 侧新增 SFTP 新建文件（`__builtin_write__` 以前在这里必然
  `BUILTIN_NOT_SUPPORTED_OVER_SSH`）。

### 14.3 以 `run_as` 身份写文件

**Agent 侧（已实现）**：写入仍然是本进程准备（读现状、算 diff、写临时文件、备份），
**只有 rename 这一步在 `run_as` 的子进程里执行**——rename 才是“让新内容可见”的动作，
也正好决定了两件事：那个账号对目录有没有写权限、以及文件最后归谁。

**SSH 侧（2026-12-09，与 Agent 侧不同）**：远端登录账号无法把文件 `chown` 给别人
（那是 root 的特权），所以字节不经 SFTP 落盘，而是从 stdin 交给以 `run_as` 运行的
`tee`，再由同一个账号 `chmod`、`mv` 落位。细节见 `docs/connector-ssh.md`。

- 目标文件已存在、且属主不是 `run_as` → `WRITE_IDENTITY_OWNER_MISMATCH`（预览阶段就拒绝，
  不会让人批准一个注定失败的改动）。否则一个无权限的账号可以借 root 之手接管 root 的文件。
- 临时文件在 rename 前 `chown` 给 `run_as`，产物属主就是它；目录不可写时子进程失败 →
  `WRITE_IDENTITY_UNAVAILABLE`，临时文件清理掉，目标文件不动。
- Agent 进程不是 root 而 `run_as` 又不是它自己 → `USER_SWITCH_UNAVAILABLE`，拒绝执行，
  而不是“以 daemon 的身份跑了、回执写着别人”。

**SSH 侧（2026-12-09 实现）**：SFTP 没法切换用户，登录账号也不一定有权 `chown`。
所以 `run_as != ssh_user` 时，字节经 stdin 给以 `run_as` 运行的 `tee`，由它 `chmod`
和 `mv` 落位；执行前先探测账号与 `sudo -n`，不成立就整单 `WRITE_IDENTITY_UNAVAILABLE`
（含前面的 service 步骤，一步不跑）。sudoers 需要 `true`、`tee`、`chmod`、`mv` 四条
NOPASSWD，示例见 `docs/connector-ssh.md`。

验证：

- 后端全量 `808 passed`；Agent 全量 `160 passed, 36 skipped`。
- 真机（8.140.32.209，root 的 Agent 进程 + 真实非 root 账号 `m2check`）15/15：
  预览出 diff、写入成功且属主/权限是那个账号、字节等于批准的、无临时文件残留、
  留了备份；root 拥有的文件被拒（预览与执行都拒）且原文件字节与属主不变；
  不可写目录被拒且什么都没创建；自身身份不触发任何额外检查。
