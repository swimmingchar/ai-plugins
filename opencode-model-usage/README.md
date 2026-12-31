# opencode-model-usage

一个适用于 **OpenCode v2**（已在 v2.7.0 实测）的双端插件，根据当前选中的模型自动在工具栏区域显示对应信息：

| 当前模型 | 显示内容 | 示例 |
| --- | --- | --- |
| **DeepSeek**（`providerID` 或模型名含 `deepseek`） | 本次对话实际扣费（人民币 CNY）、DeepSeek 账户余额（人民币 CNY），均带 `¥` | `DeepSeek  本次 ¥0.3368  余额 ¥100.00` |
| **Kimi**（`providerID` 或模型名含 `kimi` / `moonshot`） | 当前用量（5h 窗口）+ 当前进度条、总使用量（月度总量）+ 总量已用进度条、下次重置时间 | `Kimi 当前 9.0% █░░░░░░░░░ 总量 80.8% ████████░░ 重置 17:53（1小时59分后）` |
| **Free 免费模型**（模型 ID 含 `free` 关键词，如 `-free` 后缀） | 本次 $0.00、余额显示**免费额度**（绿色），不发余额请求 | `Free  本次 $0.00  余额 免费额度` |
| 其他非目标模型 | 自动隐藏，不占位置 | （无输出） |

## 默认显示位置

默认挂在 `session.composer.top` 插槽（`append`）：输入框 / 模型工具栏正上方的一整行，不会挤占原生底部状态栏的上下文百分比、费用、快捷键提示空间。

```
Kimi 当前 9.0% █░░░░░░░░░ 总量 80.8% ████████░░ 重置 17:53（…）   ← 本插件默认位置（前条=当前5h已用，后条=月度总量已用）
┌──────────────────────────────────────────────────┐
│  输入框…                                         │
│  Build · Kimi K3.2 Flash  Kimi For Coding        │  ← 原生模型工具栏
└──────────────────────────────────────────────────┘
~/Documents:master   64.7K (6%) · $0.03  ctrl+p …    ← 原生底部状态栏
```

## 数据来源与口径

- **凭据**：只在服务端通过 OpenCode 官方接口 `ctx.integration.connection.active()` + `resolve()` 获取当前生效的凭据（支持 key、env、OAuth 自动刷新），不会读取可能已过期的旧 `~/.local/share/opencode/auth.json`。API Key 不会传到 TUI，也不会出现在日志或界面上（报错文本也会做脱敏替换）。
- **DeepSeek 账户余额**：调用 `GET <baseURL 去掉 /v1>/user/balance`，取 `balance_infos` 中的 CNY 项（没有则取第一项）。
- **本次对话花费（人民币 CNY，带 `¥`）**：你的 DeepSeek 账户结算币种是 CNY（余额接口返回 `currency: "CNY"`，官方按人民币价格表直接从余额扣费）。注意 **OpenCode 原生的 `session.cost` 不是实际扣费金额**——它固定按 models.dev 的美元**空闲时段**费率估算（`deepseek-flash` 输入 $0.15/M、缓存 $0.003/M、输出 $0.6/M），忽略了 DeepSeek 的高峰时段 2 倍价格，高峰时段会少算一半。
  因此本插件不用 `session.cost`，而是（`src/deepseek-cny.ts`）直接读取当前会话及子智能体（family）每条助手消息的 token 明细（`input` 缓存未命中、`cache.read` 缓存命中、`output + reasoning` 输出）和消息发生时间戳，按 DeepSeek **官方人民币价格表**实时累加，只统计 DeepSeek provider 的消息（混合模型会话切去 Kimi 的部分不计入）：

  | 模型 | 计费项（每百万 tokens，人民币元） | 空闲时段 | 高峰时段（2倍） |
  | --- | --- | --- | --- |
  | `deepseek-flash` | 输入（缓存命中） | 0.02 元 | 0.04 元 |
  | `deepseek-flash` | 输入（缓存未命中） | 1 元 | 2 元 |
  | `deepseek-flash` | 输出（含推理 token） | 4 元 | 8 元 |
  | `deepseek-v4-pro` | 输入（缓存命中） | 0.15 元 | 0.30 元 |
  | `deepseek-v4-pro` | 输入（缓存未命中） | 4.5 元 | 9 元 |
  | `deepseek-v4-pro` | 输出（含推理 token） | 13.5 元 | 27 元 |

  高峰时段为北京时间（UTC+8）周一至周五 9:00–12:00、14:00–18:00（中国法定节假日官方按空闲价，本插件未内置节假日表，按工作日近似，差异极小）。小于 ¥1 显示 4 位小数，≥ ¥1 显示 2 位小数。
- **账户余额**：调官方 `/user/balance` 接口返回的余额，带上币种符号（CNY 账户显示 `¥100.00`），与「本次」的人民币扣费口径一致。
- **Kimi 用量**：调用 `GET https://api.kimi.com/coding/v1/usages`（从 provider `settings.baseURL` 推导，支持自定义地址）：
  - 当前用量 ← `usages.limit_5h.used_ratio`（5 小时滚动窗口已用比例；缺失时回退用 `limits` 的 `used/limit`）
  - 总使用量 ← `usages.limit_month_total.used_ratio`（月度总额度已用比例；数据里也解析了 `limit_month_code` 的 `codePercent`）
  - 下次重置时间 ← `usages.limit_5h.reset_time`（最近一个 5 小时窗口的重置点，转成本地时区 `HH:mm` 并附倒计时；跨天显示 `MM-DD HH:mm`）
- **Free 免费模型判定**：按模型 ID 是否包含关键词（默认 `free`，可用 `options.freeModelKeywords` 自定义字符串数组）判断，**不用 `cost == 0` 判断**——因为 Kimi 套餐模型（如 `k3.2-flash`）的单价也是 0，但它们属于订阅套餐，仍正常显示 Kimi 配额进度条。命中 free 关键词的模型优先走 Free 分支，不请求余额接口，因此不会再出现跨 provider 请求 `/user/balance` 导致的 `HTTP 404` 刷新失败。
- **跨 provider 防串扰**：服务端只从官方 `deepseek` provider 读取 `baseURL` 和 DeepSeek 凭据来拼余额接口（Kimi 同理只认 Kimi/Moonshot 域名下的 `/coding` 地址），即使外部调用传入了其他 provider（如 `opencode`）也不会把余额请求发到错误域名。
- **Kimi 双进度条**：原来的两个 `·` 都换成了已用量进度条（`█` 实心 + `░` 空心，默认 10 格，可用 `options.barWidth` 统一调整宽度 3–30），实心格数与紧邻的已用百分比一致：
  - 「当前」后面的条：对应 `currentPercent`（5h 窗口已用比例）。
  - 「总量」后面的条：对应 `totalPercent`（月度总量已用比例，如总量 80.8% 则 10 格填 8 格）。
- **颜色提示**：两条进度条实心部分在正常时都用主题强调色 `accent`，已用比例 ≥ 70% 时显示警告色，≥ 90% 时显示错误色；百分比文字在正常时用 `base` 文字色；空心 `░` 用 muted 灰。拉取失败时保留上次成功的数值并变黄/标 `(刷新失败)`。

## 刷新与缓存

- 切换模型立即拉取；每轮执行结束、凭据切换/更新、模型变更事件时自动拉取（走服务端缓存合并，避免并发风暴）。
- 每 60 秒自动轮询一次（`pollIntervalMs` 可调），每 15 秒刷新倒计时；5 小时窗口到重置点时自动强制重新拉取。
- **容错自动恢复**：监听 `plugin.updated`（服务端插件热重载完成时立即重新拉取）；拉取失败时保留上次成功的余额/用量数值并变黄提示 `(刷新失败)`，同时按 3s → 6s → 12s → 24s → 30s 的指数退避自动重试直到成功，无需手动重启窗口。
- 服务端默认缓存成功结果 15 秒（`cacheTtlMs`），失败结果 10 秒内不重复打接口（`errorTtlMs`），并做了 in-flight 并发去重。
- 手动强制刷新：输入 `/usage-refresh` 或在命令面板运行「刷新模型费用与用量」（成功/失败都会弹 toast 提示）。

## 安装与分享（在别的机器上或给他人安装）

**前置条件**：对方使用 **OpenCode v2**（已在 v2.7.0 实测），并在自己的 OpenCode 里连接好 **DeepSeek**（用于余额和人民币计费）和/或 **Kimi For Coding**（`kimi-code-plan-cn` 或 `kimi-code-plan-global`，用于套餐用量）。本插件运行时依赖 OpenCode 内置模块，**安装包不需要执行 `npm install` 拉依赖**。

### 方式一：Git 仓库一键安装（推荐，支持更新）

本插件托管在单仓多项目的 `swimmingchar/ai-plugins` 仓库的 `opencode-model-usage/` 子目录中，对方只需执行一条命令（`::path:` 指定子目录）：

```bash
# 跟随 main 分支（方便后续 opencode plugin update 更新）
opencode plugin add 'github:swimmingchar/ai-plugins#main::path:opencode-model-usage'

# 或者锁定到 v1.0.0 标签版本（版本固定不变）
opencode plugin add 'github:swimmingchar/ai-plugins#v1.0.0::path:opencode-model-usage'
```

- 也可以用完整 HTTPS Git 地址：`opencode plugin add 'git+https://github.com/swimmingchar/ai-plugins.git#main::path:opencode-model-usage'`。
- `plugin add` 会自动把包下载到 OpenCode 缓存目录，并把对应条目写入对方的**全局配置** `~/.config/opencode/opencode.json` 的 `plugins` 数组，无需手动改配置。
- 安装后重开 TUI 窗口（或等新进程启动），插件会在服务端启动后 1 秒左右自动加载。
- 后续更新 / 卸载：

  ```bash
  opencode plugin check
  opencode plugin update
  opencode plugin remove 'github:swimmingchar/ai-plugins#main::path:opencode-model-usage'   # 与安装时传入的地址一致
  ```

### 方式二：离线压缩包安装（无需 GitHub、无需联网装依赖）

分享 `dist/opencode-model-usage-1.0.0.tar.gz` 文件，对方在电脑上执行：

```bash
mkdir -p ~/.config/opencode/plugins
tar -xzf opencode-model-usage-1.0.0.tar.gz -C ~/.config/opencode/plugins/
```

- 解压后路径为 `~/.config/opencode/plugins/opencode-model-usage/`（内含 `package.json` 的 `exports`），OpenCode 会**自动发现该目录并加载服务端与 TUI 两端，完全不需要改 `opencode.json`**（已实测 `active`）。
- 重开 TUI 窗口即可使用。以后更新直接重新解压覆盖这个目录、卸载直接删除 `~/.config/opencode/plugins/opencode-model-usage` 目录即可。

### 方式三：发布到 npm（可选）

包名 `opencode-model-usage` 在撰写本 README 时 npm 上尚未被占用。登录 npm 后在本目录执行 `npm publish`（`package.json` 已配置 `files: ["src"]`），之后任何人都可以直接：

```bash
opencode plugin add opencode-model-usage          # 或 opencode plugin add opencode-model-usage@latest
```

### 本仓库开发者的推送命令

本插件位于 `ai-plugins` 单仓库的 `opencode-model-usage/` 子目录下，在仓库根目录执行：

```bash
cd <ai-plugins 仓库根目录>
git add opencode-model-usage
git commit -m "update opencode-model-usage"
git push origin main
# 发布新版本标签（如 v1.0.1）：
git tag v1.0.1 && git push origin v1.0.1
```

## 配置

如果解压放在全局配置目录下的 `plugins/opencode-model-usage/`（即 `~/.config/opencode/plugins/opencode-model-usage/`），OpenCode 会自动发现无需配置；如需手动指定路径，可在全局 `~/.config/opencode/opencode.jsonc` 的 `plugins` 数组中写（相对路径相对于该配置文件所在目录解析）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./plugins/opencode-model-usage"]
}
```

如需自定义选项，把字符串改成对象形式（`package` 填插件目录绝对路径）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./plugins/opencode-model-usage",
      "options": {
        // 位置：session.composer.top（默认，输入框上方）
        //       prompt.footer（底部工具栏插槽）+ placement: "after" → 显示在底部工具栏正下方
        //       prompt.footer.status + placement: "append" → 放在底部状态栏里（与路径文字同行）
        //       sidebar.footer → 右侧边栏底部
        "slot": "session.composer.top",
        "placement": "append",
        "barWidth": 10,
        "freeModelKeywords": ["free"],
        "pollIntervalMs": 60000,
        "cacheTtlMs": 15000,
        "errorTtlMs": 10000,
        "requestTimeoutMs": 8000
        // 可选覆盖：
        // "deepseekBalanceUrl": "https://api.deepseek.com/user/balance",
        // "kimiUsagesUrl": "https://api.kimi.com/coding/v1/usages",
        // "deepseekIntegrationIDs": ["deepseek"],
        // "kimiIntegrationIDs": ["kimi-code-plan-cn", "kimi-code-plan-global"]
      }
    }
  ]
}
```

自定义接口地址：`deepseekBaseUrl` 用于改 DeepSeek API 根地址（会自动去掉尾部 `/v1` 再拼 `/user/balance`）；如需完整自定义 URL，直接用 `deepseekBalanceUrl` / `kimiUsagesUrl`（完整 URL 优先于自动拼接）。

## 开发与修改

代码结构：

- `src/contract.ts`：共享 RPC 契约和类型（`Rpc.define`，JSON Schema 校验）。
- `src/server.ts`：服务端插件，凭据解析、请求 DeepSeek/Kimi 接口、缓存与并发去重、注册 `model-usage` RPC。
- `src/tui.tsx`：TUI 插件，响应式监听 `context.ui.model.current()`，渲染状态条与 `/usage-refresh` 命令。
- `src/deepseek-cny.ts`：DeepSeek 官方人民币费率、北京时间峰谷时段判断与本次会话人民币扣费计算（纯函数，可独立单测）。

关于 `node_modules`：**插件运行时完全不需要 `node_modules`**（`@opencode/plugin`、`solid-js`、`@opentui/*` 在运行时由 OpenCode 宿主直接注入，无需打包或安装依赖）。`node_modules` 里只是开发期的 TypeScript 类型定义等依赖（约 240MB），**日常运行可以直接删除，不会影响插件功能**（已实测无 `node_modules` 时服务端 RPC 与 TUI 渲染均正常）。

只有当你要修改代码并在本地跑 `npm run typecheck` 类型检查时，才需要重新安装开发依赖，用完可以再次删掉：

```bash
cd ~/.config/opencode/plugins/opencode-model-usage
npm ci            # 或 npm install（安装 devDependencies 供 tsc 使用）
npm run typecheck # 类型检查
rm -rf node_modules # 检查完可再次删除，不影响运行
opencode reload
```

注意：TUI 内的 `/reload` 只调用服务端接口 `api.location.reload()` 重载服务端配置，**不会**重新加载 TUI 进程里的界面插件代码。如果 TUI 插件热重载失败后卡在旧界面，请退出当前 TUI 窗口（`/exit` 或 `ctrl+c, ctrl+d`）后重开（例如 `opencode --continue` 或 `opencode --session <id>`）。这只是重启本地界面进程，后台服务 `opencode serve --service` 不会中断，会话历史也不会丢失。

## 卸载

- 通过本地路径配置在 `plugins` 数组里的安装方式：从 `~/.config/opencode/opencode.jsonc` 的 `plugins` 数组移除 `~/.config/opencode/plugins/opencode-model-usage` 条目，执行 `opencode reload`，然后退出并重开 TUI 窗口。
- 通过 `opencode plugin add ...` 安装的：执行 `opencode plugin remove <安装时的包/Git 地址>`，再重开 TUI 窗口。
- 解压到 `~/.config/opencode/plugins/` 安装的：删除 `~/.config/opencode/plugins/opencode-model-usage` 目录并重开 TUI 窗口。
