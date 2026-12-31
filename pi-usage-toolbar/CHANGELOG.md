# Changelog

## [1.1.0] - 2026-12-13

- 合并原 `context-usage` 组件为统一的编辑器上方状态条（固定行序：Provider 用量、Context/费用、上次请求摘要）。
- 支持 Kimi Code 5h / 月度配额进度条与重置倒计时、DeepSeek 账户余额显示。
- 新增 `/usage-toolbar`、`/usage-detail` 与 `/kimi-usage` 命令，`/usage` 支持详细报告与 `toggle` 开关。
- 增加事件刷新节流（20s）、60s 定时刷新与重置到点自动重拉。
