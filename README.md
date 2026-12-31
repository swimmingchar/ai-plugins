# ai-plugins

面向 AI Coding Agent（OpenCode、Pi 等）的插件与技能集合。

## 目录内容

| 目录 | 适用宿主 / 类型 | 简介 |
| --- | --- | --- |
| `opencode-model-usage/` | **OpenCode v2** 插件（Server + TUI） | 按当前模型在工具栏上方显示用量信息：DeepSeek 显示本次对话人民币扣费与账户余额；Kimi Code 套餐显示 5h 当前用量进度条、月度总量进度条和下次重置时间；Free 免费模型显示「免费额度」 |
| `pi-usage-toolbar/` | **Pi Coding Agent** 扩展（TUI 工具栏） | 编辑器上方显示 Kimi Code 配额进度条、DeepSeek 余额、上下文占用/会话费用及上次请求命中率，附带 `/usage`、`/usage-detail` 等命令 |
| `secret-check/` | 通用 Agent Skill（密钥与隐私检查） | 分享/提交前扫描目录（文件、嵌套压缩包、Git 历史）中的密钥泄露，并支持真实余额数字与本机路径的条件脱敏替换，全程不打印密钥原文 |

## 安装方式

### 1. 安装 OpenCode 用量状态栏插件 `opencode-model-usage`

需要 **OpenCode v2**（已在 v2.7.0 实测），并在自己的 OpenCode 中连接了 DeepSeek 和/或 Kimi For Coding 凭据。一条命令安装：

```bash
# 跟随 main 分支（可后续用 opencode plugin update 更新）
opencode plugin add 'github:swimmingchar/ai-plugins#main::path:opencode-model-usage'

# 或锁定 v1.0.0 标签版本
opencode plugin add 'github:swimmingchar/ai-plugins#v1.0.0::path:opencode-model-usage'
```

安装后重开 TUI 窗口生效。更多配置选项与卸载说明见 [`opencode-model-usage/README.md`](./opencode-model-usage/README.md)。

### 2. 安装密钥检查技能 `secret-check`

**方式 A：通过 `skills` CLI 安装到全局 OpenCode**：

```bash
npx skills add https://github.com/swimmingchar/ai-plugins --skill secret-check -g -a opencode -y
```

**方式 B：手动复制到 OpenCode 全局技能目录**：

```bash
git clone --depth 1 https://github.com/swimmingchar/ai-plugins.git /tmp/ai-plugins
mkdir -p ~/.config/opencode/skills
cp -r /tmp/ai-plugins/secret-check ~/.config/opencode/skills/secret-check
rm -rf /tmp/ai-plugins
```

安装后在对话中让 Agent「用 `secret-check` 检查某个目录有没有密钥或隐私泄露」即可，也可以手动直接运行它的脚本：

```bash
python3 ~/.config/opencode/skills/secret-check/scripts/scan_secrets.py /path/to/project
```

### 4. 安装 Pi 用量工具栏扩展 `pi-usage-toolbar`（适用于 Pi Coding Agent）

适用于 Pi（provider ID 为 `kimi-coding` / `deepseek`），在编辑器上方显示用量状态条。**最简单的方式是单文件复制**（先克隆本仓库）：

```bash
git clone https://github.com/swimmingchar/ai-plugins.git
mkdir -p ~/.pi/agent/extensions
cp ai-plugins/pi-usage-toolbar/extensions/usage-toolbar.ts ~/.pi/agent/extensions/
```

也可以把它作为本地 Pi 包交给 `pi install` 管理：

```bash
pi install <绝对路径>/ai-plugins/pi-usage-toolbar
```

> 注意：如果 `~/.pi/agent/extensions/` 已启用旧的 `context-usage.ts` 或同名 `usage-toolbar.ts`，请先禁用/删除旧文件再装，避免多个扩展争抢同一个 `setWidget` 位置。本仓库 `legacy/` 下的旧版仅存档，切勿启用。详情见 [`pi-usage-toolbar/README.md`](./pi-usage-toolbar/README.md)。
