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

## 项目和工作流讨论

项目根目录使用执行主机上的本地绝对路径，带空格时加引号。在仓库根目录执行 `npm run cli -- projects` 查看清单，后续命令同样省略前缀。

| 命令                                                    | 行为                                                                                   |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `projects add 名称 绝对路径 [--create] [--move 对话ID]` | 默认使用已有目录。指定 `--create` 才创建末级目录。指定 `--move` 时同时转入整段独立对话 |
| `projects show 项目ID`                                  | 显示工作文件夹状态、项目内对话与工作流主会话 ID                                        |
| `projects move 对话ID 项目ID`                           | 完整转入已有项目，保留会话 ID 和消息记录                                               |
| `send new "消息" --project 项目ID [--model 连接ID]`     | 在项目内发起普通对话。不指定项目时始终新建独立对话                                     |
| `projects discuss 项目ID 名称 [--model 连接ID]`         | 创建工作流讨论。多模型时须指定主模型。此操作不发送消息或启动任务                       |
| `chat 对话ID` 或 `send 对话ID "消息"`                   | 继续项目对话或工作流主会话                                                             |

交互模式用 `/projects` 查看项目，`/project 项目ID` 列出会话并切入该项目的新对话。用 `/model 连接ID` 选择新对话模型，`/workflow 名称` 在当前项目开始工作流讨论。用 `/move 项目ID` 转入当前独立对话，`/new` 切回新独立对话。

## 项目文件

项目的默认权限由普通会话继承。新项目预选 `workspace-write`，旧项目升级后使用 `none`。可写时工具直接落盘，停止生成后已写入的文件仍然保留。开启文件工具时默认每轮最多 10 次请求。下面的脚本命令省略 `npm run cli --`。

- `projects add 名称 绝对路径 --permission read-only` 创建默认只读项目。已有项目用 `projects permission 项目ID workspace-write` 修改默认值。
- `send new "审查项目" --project 项目ID --permission read-only` 单独设置新会话权限。省略权限时跟随项目。
- `permission 对话ID none` 关闭此会话的文件访问。用 `permission 对话ID inherit` 恢复跟随。可选 `read-only` 或 `workspace-write`。
- 交互终端用 `/permission` 查看权限，通过 `/permission read-only` 或 `/project-permission workspace-write` 调整。

- `send new "找出渲染入口" --project 项目ID --explore . --requests 8` 允许在根目录及子目录中搜索和读取文件。
- `send 对话ID "将默认阴影尺寸改到 1024" --edit-dir src --requests 10` 将本轮限制在 src 下，可直接修改和新建文件。父目录须已存在。
- 交互模式可先输入 `/explore 8 .` 或 `/edit-dir 10 src`，再输入消息。`/nofiles` 清除单轮范围限制并恢复会话权限。切换项目、对话或模型也会清除单轮选择。

目录与逐文件授权互斥。选择目录意味着模型可以请求该范围内未排除的文件名和内容。模型请求可能多次计费，次数范围为 1 到 12。

交互命令 `/files [目录]`、`/read 路径`、`/find 关键词` 只在本地列目录、查看文本、检索内容，不调用模型。路径相对项目根目录，用 `/` 分隔。脚本命令如下。

| 命令                                                 | 行为                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------ |
| `files list 项目ID [目录]`、`files read 项目ID 路径` | 查看目录或文本与版本。脚本取原文请使用 `--json` 的 text 字段 |
| `files search 项目ID path 关键词`                    | 搜索路径。改用 text 可搜索内容并返回行号                     |
| `files mkdir 项目ID 路径`                            | 创建一级目录                                                 |
| `files create 项目ID 路径 --stdin`                   | 从管道读入 UTF-8 文本创建文件，同名时失败                    |
| `files save 项目ID 路径 版本 --stdin`                | 按读取时的版本保存管道传入的全文，空输入会清空文件           |
| `files review 对话ID 回合ID 路径`                    | 查看本轮在该文件上的差异                                     |
| `files undo 对话ID 回合ID 路径 --yes`                | 核对版本后撤销该文件的修改或新建                             |
| `files undo-turn 对话ID 回合ID`                      | 预览仅撤销所选回合仍生效的文件修改                           |
| `files restore 对话ID 回合ID`                        | 预览恢复该回合和本会话后续仍生效的文件修改                   |
| `files apply 对话ID 回合ID 路径 --yes`               | 仅用于旧版尚未采用的建议                                     |

对整轮撤销或历史恢复，先预览，再在同一条命令末尾加 `--confirm 预览确认码` 执行。脚本可重复使用 `--path 路径` 预览和确认指定文件。交互终端可用 `/undo-turn 回合ID` 或 `/restore 回合ID` 处理当前会话。历史消息和差异保留，可用 `/history` 查看恢复结果。

例如 `send new "调低默认音量" --project 项目ID --read README.md --edit src/volume.ts --requests 6`。可重复传入 `--read` 或 `--edit`。在会话允许的范围内指定只读或可写文件，按发送时读取的版本生效，仅限本轮。必须指定最多允许几次模型请求，可能多次计费。用 `history 对话ID` 查看操作与修改。详见[项目文件限制](../../docs/modules/files.md)。

## 独立对话

此处管理命令解析、标准输入输出、退出码和后续的交互式 TUI。命令与 TUI 共用客户端，保持无桌面的 Linux 主机可以独立运行。机器可读结果写入标准输出，诊断写入标准错误。

用 `npm run cli -- chat` 进入逐行交互，`/list` 查看对话，`/open ID` 接续，`/history` 刷新历史，`/models` 和 `/model 连接ID` 为新对话选模型。生成时 Ctrl+C 可取消当前回复。`/exit` 退出。终端不带参数也会进入交互，管道环境显示帮助。

脚本使用 `npm run --silent cli -- send new "你好" --json`，返回结果中的 `chatId` 可替代 new。多个模型时在消息后加 `--model 连接ID`。其他命令包括 `status`、`pair`、`models`、`list`、`history 对话ID` 和 `cancel 对话ID`。凭据与服务共用同一用户目录。完整 TUI 设计见[运行时与接入](../../docs/modules/runtime.md)。
