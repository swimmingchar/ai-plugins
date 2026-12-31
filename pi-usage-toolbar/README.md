# pi-usage-toolbar

适用于 **Pi Coding Agent**（`@earendil-works/pi-coding-agent`，已在 Pi `1.12.0` 使用）的 TUI 用量展示扩展。在编辑器上方固定显示一个信息小组件，并附带详细用量查询命令。

## 显示内容与布局

启用后在编辑器上方显示（行顺序固定，非目标 provider 时不显示第一行也不发网络请求）：

1. **Provider 行**（随模型 provider 切换自动联动）：
   - **Kimi Code 套餐**（provider ID：`kimi-coding`）：`Kimi 5h [###-------] xx% XhYm   month [######----] xx% Xd · ⟳ 最近刷新时间（每隔 N 分钟）`。显示的是剩余额度比例和重置倒计时（`5h` 优先取 `usages.limit_5h.used_ratio`，`month` 取 `limit_month_total.used_ratio`），按剩余比例变色（≤20% 红、≤50% 黄、其余绿）；重置时间到点会自动重拉。
   - **DeepSeek**（provider ID：`deepseek`）：`DeepSeek balance ¥xxx.xx`（账户余额，优先取 CNY 项）。
   - 其他 provider：隐藏该行，且不发起任何网络请求。
2. **Context 行**（所有 provider 都显示）：上下文占用进度条（`█`/`░`）与 token 数/窗口百分比 + 会话累计输入/输出/缓存读写 token 数 + 会话累计费用 + 请求次数。
3. **Last request 行**（有请求后显示，暗色）：上一次请求费用、缓存命中率、当前模型 ID。

## 安装

### 方式 A：单文件复制（最简单，推荐个人使用）

只需一个文件，拷进 Pi 的全局扩展目录即可被 Pi 自动加载：

```bash
mkdir -p ~/.pi/agent/extensions
cp extensions/usage-toolbar.ts ~/.pi/agent/extensions/usage-toolbar.ts
```

重开 Pi 或执行 `/reload` 生效。

> **重要冲突提醒**：如果旧的 `context-usage.ts` 还在 `~/.pi/agent/extensions/` 里启用着，请把它禁用（改名为 `.disabled`）。多个扩展各自调用 `setWidget` 会在同一个底部插槽互相覆盖（Pi 按 Map 插入顺序渲染，后设置的覆盖先设置的）。本仓库 `legacy/context-usage.ts.disabled` 只是历史存档，**不要放进 `extensions/` 启用**。

### 方式 B：作为本地 Pi 包安装（纳入 `settings.json` 的 `packages` 管理）

将整个 `pi-usage-toolbar/` 目录克隆或复制到本机后，执行：

```bash
pi install /绝对路径/pi-usage-toolbar
```

这会以本地包形式写入 `~/.pi/agent/settings.json` 的 `packages` 数组，通过 `package.json` 里的 `"pi": { "extensions": ["./extensions/usage-toolbar.ts"] }` 清单只加载正式扩展。卸载用 `pi remove /绝对路径/pi-usage-toolbar`。

注意：安装包前请确保 `~/.pi/agent/extensions/` 下没有同时启用同一份 `usage-toolbar.ts`，避免重复加载。卸载本地包不会自动删除手动复制进 `extensions/` 的文件。

## 内置命令

| 命令 | 作用 |
| --- | --- |
| `/usage-toolbar` | 开关编辑器上方的实时用量工具栏 |
| `/usage` | 在会话流中输出详细报告（上下文占用、会话累计 token 和费用、各模型费用排行、Kimi 配额或 DeepSeek 余额） |
| `/usage toggle`（或 `on` / `off`） | 开关工具栏 |
| `/usage-detail` | 弹窗通知显示当前 provider 的配额/余额与刷新时间详情 |
| `/kimi-usage` | 同 `/usage-detail`（兼容别名） |

## 凭据解析与网络请求

- **凭据读取顺序**：Pi 的 `ctx.modelRegistry.getProviderAuth(provider)` → 环境变量（`KIMI_API_KEY` / `DEEPSEEK_API_KEY`）→ `~/.pi/agent/auth.json`。`auth.json` 里支持直接存 key、环境变量名，或以 `!命令` 形式配置动态获取（如 `!op`）。
- **只请求两个官方接口**（除此之外不外联任何服务）：
  - Kimi：`https://api.kimi.com/coding/v1/usages`（可用环境变量 `KIMI_CODE_BASE_URL` 覆盖为完整请求 URL）
  - DeepSeek：`https://api.deepseek.com/user/balance`
- **刷新节流**：每 60 秒定时拉取；会话事件（turn/message 结束、压缩等）触发的刷新节流为至少间隔 20 秒；每 30 秒本地重绘一次倒计时。请求超时 10 秒，失败时保留上次成功的数据并显示错误行。

## 开发（可选）

`node_modules/` 仅本地开发类型检查使用，**Pi 运行扩展不需要包目录里存在 `node_modules`**（宿主包通过 `peerDependencies` 由 Pi 运行时注入）。如需本地 `tsc` 类型检查，可 `npm install` 后运行 `npx tsc --noEmit`。
