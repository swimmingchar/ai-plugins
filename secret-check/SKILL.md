---
name: secret-check
description: Scan a project, plugin directory, or package for leaked API keys, tokens, passwords, private keys, and personal traces before sharing, packaging, or pushing to Git. Checks working files (including hidden files like .env/.npmrc), nested archives (.tgz/.zip/.tar.gz), and full git history, and compares in memory against real local credentials without ever printing raw secrets. Use for 检查密钥, 检查私密文件, 泄露检查, 脱敏检查, 安全检查, 隐私扫描, secret leak scan, privacy audit before publishing.
---

# Secret Check（密钥与隐私泄露检查）

用只读脚本对目标目录做深度安全扫描，覆盖：
1. **所有工作区文件**（含 `.env`、`.npmrc`、`.git/config`、hooks 等隐藏文件；默认跳过 `node_modules`、`.venv` 减少第三方误报）。
2. **压缩包内部**（`.tgz`、`.tar.gz`、`.tar`、`.zip`、`.whl` 等，支持最多两层嵌套，比如 `dist/*.tgz` 里的文件）。
3. **Git 全部历史提交里的所有 blob**（通过 `git cat-file` 扫描，即使密钥后来被删掉也能查到）以及提交者姓名/邮箱。
4. **本机真实凭据内存精确比对**：自动收集环境变量中的 API Key/Token/密码、OpenCode 本地凭据（`auth.json`、当前服务端生效凭据）和服务密码，在内存里做精确子串匹配，**全程不打印密钥原文**（只输出 `sk-*** (len=48)` 这种打码摘要）。
5. **真实金额数字过滤 + 条件脱敏**：默认用本机凭据只读查询一次 DeepSeek 真实余额（5 秒超时，离线自动降级），把**非零真实余额**（排除 `0.00`）加入精确边界匹配，并支持按下面「条件规则」预览/执行路径与金额的替换。

## 执行方式

脚本零第三方依赖（仅 Python 3 标准库）。从加载本 skill 时提供的 base directory 找到 `scripts/scan_secrets.py` 运行：

```bash
python3 "<本skill的base目录>/scripts/scan_secrets.py" "<要检查的目标目录绝对路径>"
```

常用参数：
- `--json`：输出结构化 JSON（包含 `summary`、`findings`、`personal_info`、`rules_config` 和 `fix_plan`）。
- `--fix`：计算**条件脱敏替换计划**（默认只预览 dry-run，**不修改任何文件**）。
- `--write`：必须配合 `--fix` 使用（`--fix --write`），把计划中 `auto=True` 的替换项写入文本文件。只改工作区文本文件，**绝不改 `.git` 历史、压缩包二进制、符号链接、`node_modules`**。
- `--plugin-path-template '<模板>'`：本机插件自身路径的替换模板，默认 `~/.config/opencode/plugins/{name}`（`{name}` 自动取 `package.json` 的 `name` 去掉 scope，读不到则取目录名）。想换成纯占位符可传 `'--plugin-path-template=<插件绝对路径>'`。
- `--other-path-target '<目标>'`：非插件自身的其他本机路径替换值，默认 `<本地路径>`。
- `--amount-target '<假数字>'`：真实余额在 Markdown 文档里的替换数字，默认 `100.00`。
- `--no-real-amounts`：关闭联网查 DeepSeek 真实余额（纯离线扫描，只做通用货币符号识别和通用密钥扫描）。
- `--include-deps`：连同 `node_modules`、`.venv` 一起扫（更慢、第三方误报多）。
- `--no-opencode-secrets`：不读取本机 OpenCode 凭据做精确比对。

退出码：
- `0`：没有发现 CRITICAL / HIGH 级泄露（可能有 MEDIUM 待确认项或 INFO 个人痕迹）。
- `1`：发现 CRITICAL / HIGH 级疑似泄露。
- `2`：目标目录不存在或参数错误。

## 条件规则（脚本内置，Agent 手工修复时也必须遵守）

### A. 真实金额数字的过滤与替换条件

| 命中类型 | 判定条件 | 报告级别 | 自动替换条件（`--fix`） | 替换结果 |
| --- | --- | --- | --- | --- |
| **真实余额精确命中**（`real-account-balance-amount`） | 与本机 DeepSeek `/user/balance` 返回的**非零余额**字符串精确相等，且前后边界不是数字或小数点（避免误伤 `1364.63`、`1.364.63` 版本号；**永不收集 `0.00`**） | `MEDIUM` | **仅在 Markdown 文档**（`.md`/`.mdc`/`.markdown`）里自动替换（`auto=True`）；在代码文件（`.py`/`.ts` 等）里可能是费率/常量，**只列人工确认（`auto=False`）绝不自动写** | 换成 `--amount-target`（默认 `100.00`，保留原前后的 `¥`/`元` 等文字） |
| 通用货币金额样式（`¥100`、`xx元`） | 正则匹配货币符号+数字 | `INFO`（`personal_info.currency_amounts`） | 不自动替换（误伤正常示例的概率高） | 仅提示，由 Agent 结合上下文判断 |

### B. 本机绝对路径的替换条件（区分「插件自身路径」与「其他本机路径」）

脚本取 `root_abs`（目标目录绝对路径）、`root_real`（`realpath` 解析符号链接后路径）与每个 `/home/...` / `/Users/...` 路径做前缀比较：

| 条件分类（`kind`） | 判定条件 | 替换目标 | 自动写入条件（`--fix --write`） |
| --- | --- | --- | --- |
| **`plugin-self`** | 该路径等于 `root_abs`/`root_real`（忽略尾部 `/`），或位于 `root/...` 子目录下 | **插件绝对路径模板** `plugin_target`（默认 `~/.config/opencode/plugins/{name}`）；若原路径带子路径（如 `<root>/src`），**保留子路径**拼到模板后（如 `~/.config/opencode/plugins/{name}/src`） | `auto=True`（所有文本文件自动替换） |
| **`other-local`** | 本机绝对路径，但**不在**当前目标插件目录下（比如作者电脑上的另一个项目路径） | `other_target`（默认 `<本地路径>`）——**禁止替换成插件路径**，否则会写错指向 | 仅文档（`.md`/`.txt`）和配置（`.json`/`.jsonc`）中 `auto=True`；代码文件中 `auto=False` 人工确认 |

> 压缩包内的命中：报告中的位置带 `!`（如 `dist/x.tar.gz!.../README.md`）或 `fix_plan.archives_need_repack` 非空时，脚本只检测不修改压缩包。**必须先把解压前的源目录（如 README.md）脱敏改好，再重新生成 `dist/` 产物**，否则压缩包里还是旧的隐私内容。

## 安全铁律（必须遵守）

1. **绝不打印完整密钥/密码**：无论是运行脚本还是手动 `grep` 复核，都不要向对话中输出完整密钥。复核时用 `cut`/`python` 打码（如只显示长度和规则名），或直接引用脚本的打码结果。
2. **只读扫描**：运行脚本不会修改目标目录。修复敏感文件前先向用户说明发现了什么、在哪，得到确认再动手清理（用户明确要求清理的除外）。
3. **测试脚本检测能力时只用假密钥**：如需构造测试样本，使用 `sk-FAKE` 这类短假值（或在脚本内临时拼接字符串测试，写进文档示例时避免连续 20 位以上符合真实密钥格式的字符串）或临时环境变量，绝不用真实密钥去写测试文件。
4. **分享前完整覆盖发布物**：不仅扫源码目录，也要确认 `dist/`、`build/`、`*.tgz`、`.git` 历史是否包含旧版本密钥或 `node_modules` 之外的遗留敏感文件。如果目录里有 `.npmrc` 或 `package.json`，顺手检查发布文件清单（`files` 字段、`.npmignore`、`.gitignore`）。

## 结果解读与处理建议

- **CRITICAL / HIGH**（退出码 1）：必须处理干净后才能分享或推送。
  - 常见泄露位置：`.env` 未加入 `.gitignore`、`.npmrc` 写了 `_authToken`、代码里硬编码了 `sk-...`、旧提交里有过密钥但工作区已删。
  - **如果密钥已提交进 Git 历史**：仅仅删除文件再提交一次是不够的（`git-history:` 扫描就是为了抓这个）。需要清除历史（如 `git filter-repo` / `git filter-branch`，或备份后新建干净仓库重新 init），并且**如果密钥曾经推送或泄露过，建议立即去对应平台吊销/轮换密钥**。
  - **如果密钥在 `dist/*.tgz` 等产物里**：清理源文件后**必须重新打包**并复扫确认。
- **MEDIUM**（`hardcoded-credential` 或 `real-account-balance-amount`）：前者逐条查看上下文确认是否误报；后者是真实余额数字痕迹，用户要求脱敏时走 `--fix` 流程。
- **INFO（个人信息 / 发布卫生）**：本机路径（报告里已给出 `[plugin-self]`/`[other-local]` 分类和 `suggested_replacement`）、货币金额样式、邮箱、Git 提交者身份、`ses_`/`msg_` 会话 ID 等。公开分享前询问用户是否需要脱敏。

### 推荐执行流程（检查 → 预览 → 确认 → 写入 → 重打包 → 复扫）

1. **先扫描**：运行普通扫描（可加 `--json`）向用户汇报结果摘要（严重/高危数、真实金额命中数、路径分类统计）。**不要在用户没要求清理时直接加 `--write` 改文件**。
2. **用户要求脱敏时**：先跑 `python3 "<base>/scripts/scan_secrets.py" "<目标>" --fix`（dry-run），把 `auto=True`（将自动改）和 `auto=False`（需人工处理）的替换项摘要展示给用户确认。如用户对路径或金额模板有其他偏好，用 `--plugin-path-template` / `--amount-target` 参数调整。
3. **确认后写入**：执行 `--fix --write` 落盘。对于报告中仍为 `auto=False` 的代码内金额或其他非自动项，逐条向用户说明原因，不强行盲改代码常量。
4. **重新打包**：如果存在 `dist/`、打包脚本或压缩包内痕迹（`archives_need_repack`），清理后重新生成压缩包（如 `npm pack` / `tar`），确保压缩包内也是脱敏后的内容。
5. **复扫验证**：最后再次运行普通扫描（不带 `--fix`），确认 `ok: true`（无 CRITICAL/HIGH）且原先要清理的路径/金额命中已消失，再向用户汇报完成。
