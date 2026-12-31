# ai-plugins

OpenCode 相关的插件与技能集合。

## 目录内容

| 目录 | 类型 | 简介 |
| --- | --- | --- |
| `opencode-model-usage/` | OpenCode v2 插件（Server + TUI） | 按当前模型在工具栏上方显示用量信息：DeepSeek 显示本次对话人民币扣费与账户余额；Kimi Code 套餐显示 5h 当前用量进度条、月度总量进度条和下次重置时间 |
| `secret-check/` | Agent Skill（密钥与隐私检查） | 分享/提交前扫描目录（文件、嵌套压缩包、Git 历史）中的密钥泄露，并支持真实余额数字与本机路径的条件脱敏替换，全程不打印密钥原文 |

## 安装方式

### 1. 安装用量状态栏插件 `opencode-model-usage`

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
