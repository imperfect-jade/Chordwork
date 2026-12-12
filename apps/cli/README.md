# 终端客户端

## 模型服务

交互输入 `/services` 或执行 `npm run cli -- services` 查看 API 服务、本机 Harness 和账户状态。加 `--refresh` 明确运行本机版本及受支持的登录检查。下列示例省略 `npm run cli --`。脚本输出可在末尾追加 `--json`。

| 命令                                                | 行为                                                                                                                                     |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `services add --stdin`                              | 从管道读 JSON，必填 label、baseUrl、models（模型 ID 数组）与 apiKey。remember 默认 false。请从安全的密钥来源构造输入，不在命令行粘贴密钥 |
| `services edit 服务ID --stdin`                      | 用完整配置更新服务，同地址可省略 apiKey。与新增相同，未传的可选项使用默认值                                                              |
| `services enable 服务ID`、`services disable 服务ID` | 启用或停用指定服务                                                                                                                       |
| `services discover 服务ID`                          | 请求模型清单，不自动导入                                                                                                                 |
| `services test 服务ID 模型ID --live`                | 明确同意一次可能计费的文本调用。未通过返回非零退出码                                                                                     |
| `services remove 服务ID --yes`                      | 删除服务和保存的对应凭据，保留历史记录                                                                                                   |

服务 ID 用于管理。发送消息时使用 `models` 输出的模型连接 ID。

## 独立对话

此处管理命令解析、标准输入输出、退出码和后续的交互式 TUI。命令与 TUI 共用客户端，保持无桌面的 Linux 主机可以独立运行。机器可读结果写入标准输出，诊断写入标准错误。

用 `npm run cli -- chat` 进入逐行交互，`/list` 查看对话，`/open ID` 接续，`/history` 刷新历史，`/models` 和 `/model 连接ID` 为新对话选模型。生成时 Ctrl+C 可取消当前回复。`/exit` 退出。终端不带参数也会进入交互，管道环境显示帮助。

脚本使用 `npm run --silent cli -- send new "你好" --json`，返回结果中的 `chatId` 可替代 new。多个模型时在消息后加 `--model 连接ID`。其他命令包括 `status`、`pair`、`models`、`list`、`history 对话ID` 和 `cancel 对话ID`。凭据与服务共用同一用户目录。完整 TUI 设计见[运行时与接入](../../docs/modules/runtime.md)。
