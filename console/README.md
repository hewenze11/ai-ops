# 控制台前端（源码）

这是产品里 `/` 打开的那个控制台。后端**不**在运行时构建它：构建产物提交在
`ai_ops/console_web/`，`ai_ops/console.py` 直接托管。所以：

- 只改后端、不改前端时，不需要装 Node，也不需要跑这个目录里的任何命令。
- 改了这里的任何东西，都必须重新构建并把产物同步过去，否则线上还是旧页面。

## 构建

```bash
npm install            # 或 bun install（仓库里带 bun.lock）
npm run release        # 构建（static 预设）+ 同步到 ai_ops/console_web/
```

`npm run release` 做的事：用 `AI_OPS_CONSOLE_PRESET=static` 构建，检查 `_shell.html`
确实存在（预设名写错时 nitro 会**静默回退**到 Cloudflare，产物看起来正常但不对）、
清单里引用的资源都在，然后整体替换 `ai_ops/console_web/assets/` 并写 `index.html`。
旧哈希的 bundle 会一并删掉，不会越积越多。已经构建过、只想重新拷一次时用
`npm run release:copy`。

产物在 `.output/public/`：`_shell.html` + `assets/`（文件名带内容哈希）+ 少量根文件。

`AI_OPS_CONSOLE_PRESET` 的另外两个值：`node`（独立 Node 进程 + `/api` 代理，用于
单独跑控制台或调试 SSR），不设（nitro 默认云端预设，本产品不用）。

## 检查

```bash
npx tsc --noEmit
$env:NODE_ENV='test'; npx vitest run     # Windows 上必须切 NODE_ENV，否则 React.act 缺失
```

## 约定

- **不引入 `dangerouslySetInnerHTML`**：命令输出、告警 payload、文档正文都是不可信
  输入。管理员 token 存在 `sessionStorage`（关标签页即失效），安全性仍依赖这一条。
- 数据一律经 `/api/...` 同源请求，不写死主机名；单独部署时用
  `VITE_AI_OPS_API_BASE` 指向服务。
- 图表是手写 SVG，没有引入图表库。时间线按 agent 序号排，不按时间戳。
