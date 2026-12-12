# 终端客户端

此处管理命令解析、标准输入输出、退出码和后续的交互式 TUI。命令与 TUI 共用客户端，保持无桌面的 Linux 主机可以独立运行。机器可读结果写入标准输出，诊断写入标准错误。

用 `npm run cli -- chat` 进入逐行交互，`/list` 查看对话，`/open ID` 接续，`/history` 刷新历史，`/models` 和 `/model 连接ID` 为新对话选模型。生成时 Ctrl+C 可取消当前回复。`/exit` 退出。终端不带参数也会进入交互，管道环境显示帮助。

脚本使用 `npm run --silent cli -- send new "你好" --json`，返回结果中的 `chatId` 可替代 new。多个模型时在消息后加 `--model 连接ID`。其他命令包括 `status`、`pair`、`models`、`list`、`history 对话ID` 和 `cancel 对话ID`。凭据与服务共用同一用户目录。完整 TUI 设计见[运行时与接入](../../docs/modules/runtime.md)。
